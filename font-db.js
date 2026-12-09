const DB_NAME = 'STFontManagerDB';
const DB_VERSION = 1;
const STORE_NAME = 'fonts';

const loadedBlobUrls = new Map();     // id -> blobUrl
const loadedFontFaces = new Map();    // id -> FontFace
const loadedLinkEls = new Map();      // id -> HTMLLinkElement
const loadedRemoteFaces = new Map();  // id -> FontFace

let dbPromise = null;

function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    return dbPromise;
}

/**
 * 将本地字体文件（Blob / File）存入 IndexedDB
 */
export async function saveLocalFontToDB(id, file) {
    const db = await openDB();
    const buffer = await file.arrayBuffer();
    const record = {
        id,
        fileName: file.name,
        mimeType: file.type || guessMimeType(file.name),
        size: file.size,
        data: buffer,
        updatedAt: Date.now(),
    };
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve(record);
        tx.onerror = () => reject(tx.error);
    });
}

/**
 * 从 IndexedDB 读取本地字体记录
 */
export async function getLocalFontFromDB(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
    });
}

/**
 * 从 IndexedDB 删除本地字体
 */
export async function deleteLocalFontFromDB(id) {
    unloadLocalFont(id);
    const db = await openDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

/**
 * 卸载已加载的本地字体并释放 Blob URL 内存
 */
export function unloadLocalFont(id) {
    const face = loadedFontFaces.get(id);
    if (face) {
        try {
            document.fonts.delete(face);
        } catch (_) {}
        loadedFontFaces.delete(id);
    }
    const blobUrl = loadedBlobUrls.get(id);
    if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        loadedBlobUrls.delete(id);
    }
}

/**
 * 异步加载本地字体到 document.fonts（不阻塞主线程）
 */
export async function loadLocalFont(meta) {
    if (!meta || !meta.id || !meta.enabled) {
        if (meta?.id) unloadLocalFont(meta.id);
        return false;
    }
    if (loadedFontFaces.has(meta.id)) {
        return true;
    }
    try {
        const record = await getLocalFontFromDB(meta.id);
        if (!record || !record.data) return false;

        const blob = new Blob([record.data], { type: record.mimeType || 'font/ttf' });
        const blobUrl = URL.createObjectURL(blob);
        loadedBlobUrls.set(meta.id, blobUrl);

        const face = new FontFace(meta.fontFamily, `url("${blobUrl}")`, {
            display: 'swap',
        });
        await face.load();
        document.fonts.add(face);
        loadedFontFaces.set(meta.id, face);
        return true;
    } catch (err) {
        console.warn(`[ST-FontManager] 加载本地字体失败 (${meta.name}):`, err);
        unloadLocalFont(meta.id);
        return false;
    }
}

/**
 * 判断链接是否为直接字体文件（而非 CSS）
 */
export function isDirectFontUrl(url) {
    return /\.(woff2?|ttf|otf|eot)(\?.*)?(#.*)?$/i.test((url || '').trim());
}

/**
 * 加载外部 CSS 链接或字体文件直链
 */
export async function loadCssOrRemoteFont(item) {
    if (!item || !item.id) return false;
    if (!item.enabled) {
        unloadCssOrRemoteFont(item.id);
        return false;
    }

    const url = (item.url || '').trim();
    if (!url) return false;

    const isFontFile = item.type === 'font' || isDirectFontUrl(url);

    if (isFontFile) {
        if (loadedRemoteFaces.has(item.id)) return true;
        try {
            const face = new FontFace(item.fontFamily, `url("${url}")`, {
                display: 'swap',
            });
            await face.load();
            document.fonts.add(face);
            loadedRemoteFaces.set(item.id, face);
            return true;
        } catch (err) {
            console.warn(`[ST-FontManager] 加载远程字体文件失败 (${item.name}):`, err);
            return false;
        }
    } else {
        if (loadedLinkEls.has(item.id)) return true;
        const existing = document.querySelector(`link[data-stfm-css-id="${CSS.escape(item.id)}"]`);
        if (existing) {
            loadedLinkEls.set(item.id, existing);
            return true;
        }
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = url;
        link.setAttribute('data-stfm-css-id', item.id);
        document.head.appendChild(link);
        loadedLinkEls.set(item.id, link);
        return true;
    }
}

/**
 * 卸载外部 CSS 或远程字体
 */
export function unloadCssOrRemoteFont(id) {
    const link = loadedLinkEls.get(id);
    if (link && link.parentNode) {
        link.parentNode.removeChild(link);
    }
    loadedLinkEls.delete(id);

    const face = loadedRemoteFaces.get(id);
    if (face) {
        try {
            document.fonts.delete(face);
        } catch (_) {}
        loadedRemoteFaces.delete(id);
    }
}

/**
 * 收集当前所有已启用样式中实际使用到的 fontFamily 集合
 */
export function collectUsedFontFamilies(settings) {
    const used = new Set();
    if (!settings || !settings.enabled) return used;

    const addIf = (obj) => {
        if (obj?.enabled && obj.fontFamily) used.add(obj.fontFamily.trim());
    };

    addIf(settings.scopes?.global);
    addIf(settings.scopes?.page);
    addIf(settings.scopes?.body);
    addIf(settings.dialogue);
    for (const s of (settings.customSymbols || [])) addIf(s);
    for (const t of (settings.customTags || [])) addIf(t);
    return used;
}

/**
 * 仅加载当前样式正在使用的本地字体 + 外部 CSS 字体（按需加载，大字体不拖慢启动）
 */
export async function syncUsedFontsOnly(settings) {
    const usedFamilies = collectUsedFontFamilies(settings);
    const tasks = [];

    for (const meta of (settings.localFontsMeta || [])) {
        if (meta.enabled !== false && usedFamilies.has(meta.fontFamily)) {
            tasks.push(loadLocalFont(meta));
        }
    }

    for (const item of (settings.cssFonts || [])) {
        if (item.enabled !== false) {
            tasks.push(loadCssOrRemoteFont(item));
        } else {
            unloadCssOrRemoteFont(item.id);
        }
    }

    await Promise.allSettled(tasks);
}

/**
 * 加载所有本地字体（在用户打开字体库或字体下拉预览时按需触发）
 */
export async function loadAllLocalFonts(settings) {
    const tasks = [];
    for (const meta of (settings.localFontsMeta || [])) {
        if (meta.enabled !== false && !loadedFontFaces.has(meta.id)) {
            tasks.push(loadLocalFont(meta));
        }
    }
    if (tasks.length > 0) {
        await Promise.allSettled(tasks);
    }
}

/**
 * 同步加载配置中所有已启用的字体（并发异步，零阻塞）
 */
export async function syncAllFonts(settings) {
    await syncUsedFontsOnly(settings);
    await loadAllLocalFonts(settings);
}

/**
 * 智能解析用户粘贴的 CSS 代码块或纯 URL
 * 支持：
 * 1. @import url("https://fontsapi.zeoseven.com/285/main/result.css"); body { font-family: "Noto Serif CJK"; }
 * 2. 纯 CSS 链接或 .woff2/.ttf/.otf 直链
 */
export function parseCssFontInput(rawInput) {
    const text = (rawInput || '').trim();
    if (!text) return { url: '', fontFamily: '' };

    let url = '';
    let fontFamily = '';

    // 1. 提取 @import url("...") 或 @import "..."
    const importUrlMatch = text.match(/@import\s+(?:url\s*\(\s*)?(['"]?)(https?:\/\/[^'")\s]+)\1\s*\)?/i);
    if (importUrlMatch && importUrlMatch[2]) {
        url = importUrlMatch[2].trim();
    }

    // 2. 提取普通 url("https://...")
    if (!url) {
        const urlFuncMatch = text.match(/url\s*\(\s*(['"]?)(https?:\/\/[^'")\s]+)\1\s*\)/i);
        if (urlFuncMatch && urlFuncMatch[2]) {
            url = urlFuncMatch[2].trim();
        }
    }

    // 3. 提取直接的 http(s):// 链接
    if (!url) {
        const plainUrlMatch = text.match(/https?:\/\/[^\s'"<>)]+/i);
        if (plainUrlMatch) {
            url = plainUrlMatch[0].replace(/[;,]+$/, '').trim();
        }
    }

    // 4. 从粘贴的代码块中提取 font-family
    const ffMatch = text.match(/font-family\s*:\s*([^;}\n]+)/i);
    if (ffMatch && ffMatch[1]) {
        // 取第一个字体族名，去掉外层引号
        const firstFam = ffMatch[1].split(',')[0].trim();
        fontFamily = firstFam.replace(/^['"]|['"]$/g, '').trim();
    }

    return { url, fontFamily };
}

/**
 * 尝试从粘贴文本 / CSS URL / CSS 内容中自动猜测 URL 和 font-family 名称
 */
export async function detectFontFamilyFromUrl(rawInput) {
    const parsed = parseCssFontInput(rawInput);
    if (parsed.fontFamily) {
        return { url: parsed.url, fontFamily: parsed.fontFamily };
    }

    const trimmed = parsed.url || (rawInput || '').trim();
    if (!trimmed) return { url: '', fontFamily: '' };

    // 1. 尝试解析 Google Fonts URL 参数: ?family=Noto+Serif+SC:wght@400;700
    try {
        const u = new URL(trimmed);
        const fam = u.searchParams.get('family');
        if (fam) {
            return { url: trimmed, fontFamily: fam.split(':')[0].replace(/\+/g, ' ').trim() };
        }
    } catch (_) {}

    // 2. 如果是字体直链，直接用文件名
    if (isDirectFontUrl(trimmed)) {
        try {
            const u = new URL(trimmed);
            const seg = decodeURIComponent(u.pathname.split('/').pop() || '');
            return {
                url: trimmed,
                fontFamily: seg.replace(/\.(woff2?|ttf|otf|eot)$/i, '').replace(/[_-]+/g, ' ').trim(),
            };
        } catch (_) {}
    }

    // 3. 尝试 fetch CSS 文本解析 @font-face { font-family: "..." }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(trimmed, { signal: controller.signal });
        clearTimeout(timer);
        if (resp.ok) {
            const cssText = await resp.text();
            const match = cssText.match(/font-family\s*:\s*(['"]?)([^'";}\n]+)\1/i);
            if (match && match[2]) {
                return { url: trimmed, fontFamily: match[2].trim() };
            }
        }
    } catch (_) {
        // 跨域或超时则静默忽略
    }

    return { url: trimmed, fontFamily: '' };
}

/**
 * 从文件名生成干净的字体名
 */
export function cleanFontNameFromFile(fileName) {
    return (fileName || 'CustomFont')
        .replace(/\.(woff2?|ttf|otf|eot)$/i, '')
        .replace(/[^\w\u4e00-\u9fa5\s-]/g, '')
        .trim() || 'CustomFont';
}

function guessMimeType(fileName) {
    const lower = (fileName || '').toLowerCase();
    if (lower.endsWith('.woff2')) return 'font/woff2';
    if (lower.endsWith('.woff')) return 'font/woff';
    if (lower.endsWith('.otf')) return 'font/otf';
    return 'font/ttf';
}

export function formatFileSize(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
