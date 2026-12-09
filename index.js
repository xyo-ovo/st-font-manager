import {
    EXTENSION_KEY,
    SYSTEM_FONTS,
    FONT_WEIGHT_OPTIONS,
    createEmptyStyle,
    mergeSettings,
} from './defaults.js';
import {
    saveLocalFontToDB,
    deleteLocalFontFromDB,
    loadLocalFont,
    unloadLocalFont,
    loadCssOrRemoteFont,
    unloadCssOrRemoteFont,
    syncAllFonts,
    detectFontFamilyFromUrl,
    cleanFontNameFromFile,
    isDirectFontUrl,
    formatFileSize,
} from './font-db.js';
import { applyDynamicStyles } from './style-engine.js';
import {
    processMessageById,
    processAllMessagesSliced,
} from './symbol-parser.js';

let settings = null;
let stContext = null;

// UI 状态（不持久化）
let uiState = {
    mainTab: 'styles',       // 'styles' | 'fonts'
    scopeTab: 'body',        // 'global' | 'page' | 'body' | 'dialogue' | 'custom'
    expandedSymbolId: null,  // 当前展开编辑的自定义符号 ID
    panelOpen: false,
};

let saveTimer = null;
let styleRafId = null;

function getContextSafe() {
    if (stContext) return stContext;
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
        stContext = SillyTavern.getContext();
    }
    return stContext;
}

function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        const ctx = getContextSafe();
        if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
            ctx.saveSettingsDebounced();
        }
    }, 350);
}

/**
 * 仅更新 CSS（拖动滑块/改色时使用，rAF 合帧，零 DOM 遍历）
 */
function scheduleStyleRefresh() {
    if (styleRafId !== null) return;
    styleRafId = requestAnimationFrame(() => {
        styleRafId = null;
        applyDynamicStyles(settings);
    });
}

/**
 * 规则变更时更新 CSS + 时间切片增量重解析聊天消息
 */
function refreshStylesAndSymbols(forceSymbols = false) {
    applyDynamicStyles(settings);
    processAllMessagesSliced(settings, forceSymbols);
}

function showToast(msg) {
    const existing = document.querySelector('.stfm-toast');
    if (existing) existing.remove();
    const el = document.createElement('div');
    el.className = 'stfm-toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => {
        el.remove();
    }, 2200);
}

function genId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function escapeHtml(str) {
    return (str ?? '').toString()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function parseNumericForSlider(val, fallback) {
    const m = (val ?? '').toString().trim().match(/^-?\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : fallback;
}

/**
 * 纯自绘防污染开关 HTML（完全免疫酒馆 checkbox 样式污染）
 */
function renderToggleBtn(isOn, attrs, labelText = '') {
    const btn = `<button type="button" role="switch" aria-checked="${isOn ? 'true' : 'false'}" class="stfm-toggle ${isOn ? 'is-on' : ''}" ${attrs}></button>`;
    if (!labelText) return btn;
    return `<span class="stfm-toggle-wrap">${btn}<span>${escapeHtml(labelText)}</span></span>`;
}

/**
 * 构建字体下拉选项 HTML（包含本地字体、CSS/远程字体、系统预设）
 */
function buildFontOptionsHtml(currentVal) {
    const val = (currentVal || '').trim();
    const parts = [];

    parts.push(`<option value="" ${val === '' ? 'selected' : ''}>跟随默认（不修改）</option>`);

    const localFonts = (settings.localFontsMeta || []).filter(f => f.enabled);
    if (localFonts.length > 0) {
        parts.push('<optgroup label="本地上传字体">');
        for (const f of localFonts) {
            const sel = val === f.fontFamily ? 'selected' : '';
            parts.push(`<option value="${escapeHtml(f.fontFamily)}" ${sel}>${escapeHtml(f.name)} (本地)</option>`);
        }
        parts.push('</optgroup>');
    }

    const cssFonts = (settings.cssFonts || []).filter(f => f.enabled && f.fontFamily);
    if (cssFonts.length > 0) {
        parts.push('<optgroup label="CSS / 网络字体">');
        for (const f of cssFonts) {
            const sel = val === f.fontFamily ? 'selected' : '';
            parts.push(`<option value="${escapeHtml(f.fontFamily)}" ${sel}>${escapeHtml(f.name || f.fontFamily)} (网络)</option>`);
        }
        parts.push('</optgroup>');
    }

    parts.push('<optgroup label="系统 / 常见字体">');
    for (const f of SYSTEM_FONTS) {
        if (!f.value) continue;
        const sel = val === f.value ? 'selected' : '';
        parts.push(`<option value="${escapeHtml(f.value)}" ${sel}>${escapeHtml(f.label)}</option>`);
    }
    parts.push('</optgroup>');

    const allValues = new Set([
        '',
        ...localFonts.map(f => f.fontFamily),
        ...cssFonts.map(f => f.fontFamily),
        ...SYSTEM_FONTS.map(f => f.value),
    ]);
    if (val && !allValues.has(val)) {
        parts.push(`<option value="${escapeHtml(val)}" selected>${escapeHtml(val)} (自定义)</option>`);
    }

    return parts.join('');
}

/**
 * 构建通用 5 项样式编辑控件（颜色 / 字体 / 大小 / 粗细 / 字距）
 */
function buildStyleFieldsHtml(styleObj, prefix) {
    const colorVal = styleObj.color || '';
    const colorPickerVal = /^#[0-9a-fA-F]{6}$/.test(colorVal) ? colorVal : '#7c6ae6';
    const sizeNum = parseNumericForSlider(styleObj.fontSize, 16);
    const spacingNum = parseNumericForSlider(styleObj.letterSpacing, 0);

    const weightOpts = FONT_WEIGHT_OPTIONS.map(opt =>
        `<option value="${opt.value}" ${styleObj.fontWeight === opt.value ? 'selected' : ''}>${opt.label}</option>`
    ).join('');

    return `
        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>颜色</span>
                <button type="button" class="stfm-btn stfm-btn-xs" data-clear-field="${prefix}:color">清空</button>
            </div>
            <div class="stfm-row">
                <input type="color" class="stfm-color-picker" data-style-bind="${prefix}:color:picker" value="${colorPickerVal}">
                <input type="text" class="stfm-input" data-style-bind="${prefix}:color:text" value="${escapeHtml(colorVal)}" placeholder="如 #7c6ae6 或 rgba(...)">
            </div>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字体</span>
                <button type="button" class="stfm-btn stfm-btn-xs" data-clear-field="${prefix}:fontFamily">清空</button>
            </div>
            <select class="stfm-select" data-style-bind="${prefix}:fontFamily">
                ${buildFontOptionsHtml(styleObj.fontFamily)}
            </select>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字号大小</span>
                <button type="button" class="stfm-btn stfm-btn-xs" data-clear-field="${prefix}:fontSize">清空</button>
            </div>
            <div class="stfm-row">
                <input type="range" class="stfm-range" min="10" max="36" step="0.5" value="${Math.min(36, Math.max(10, sizeNum))}" data-style-bind="${prefix}:fontSize:range">
                <input type="text" class="stfm-input stfm-mini-input" data-style-bind="${prefix}:fontSize:text" value="${escapeHtml(styleObj.fontSize)}" placeholder="如 16px">
            </div>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字体粗细</span>
                <button type="button" class="stfm-btn stfm-btn-xs" data-clear-field="${prefix}:fontWeight">清空</button>
            </div>
            <select class="stfm-select" data-style-bind="${prefix}:fontWeight">
                ${weightOpts}
            </select>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字距</span>
                <button type="button" class="stfm-btn stfm-btn-xs" data-clear-field="${prefix}:letterSpacing">清空</button>
            </div>
            <div class="stfm-row">
                <input type="range" class="stfm-range" min="-2" max="10" step="0.2" value="${Math.min(10, Math.max(-2, spacingNum))}" data-style-bind="${prefix}:letterSpacing:range">
                <input type="text" class="stfm-input stfm-mini-input" data-style-bind="${prefix}:letterSpacing:text" value="${escapeHtml(styleObj.letterSpacing)}" placeholder="如 0.5px">
            </div>
        </div>
    `;
}

/**
 * 渲染“样式设置”标签内容
 */
function renderStylesTabHtml() {
    const scopeTabs = [
        { id: 'global', label: '全局', activeDot: settings.scopes.global.enabled },
        { id: 'page', label: '页面', activeDot: settings.scopes.page.enabled },
        { id: 'body', label: '正文', activeDot: settings.scopes.body.enabled },
        { id: 'dialogue', label: '对话', activeDot: settings.dialogue.enabled },
        { id: 'custom', label: '自定义符号', activeDot: (settings.customSymbols || []).some(s => s.enabled) },
    ];

    const tabsHtml = scopeTabs.map(t => `
        <button type="button" class="stfm-scope-tab ${uiState.scopeTab === t.id ? 'active' : ''}" data-scope-tab="${t.id}">
            ${t.label}
            ${t.activeDot ? '<span class="stfm-dot"></span>' : ''}
        </button>
    `).join('');

    let contentHtml = '';

    if (uiState.scopeTab === 'global' || uiState.scopeTab === 'page' || uiState.scopeTab === 'body') {
        const metaMap = {
            global: {
                title: '全局样式',
                hint: '作用于整个酒馆基础文字（自动保护图标与本悬浮窗，不会导致图标变方块）。',
            },
            page: {
                title: '页面 / UI 样式',
                hint: '作用于侧边栏、顶栏、输入框、按钮、弹窗和角色名等界面区域，不影响聊天正文。',
            },
            body: {
                title: '正文样式',
                hint: '专门作用于聊天消息正文区域（.mes_text），优先级高于全局与页面。',
            },
        };
        const cur = settings.scopes[uiState.scopeTab];
        const meta = metaMap[uiState.scopeTab];

        contentHtml = `
            <div class="stfm-card">
                <div class="stfm-card-header">
                    <span class="stfm-card-title">${meta.title}</span>
                    <div class="stfm-row">
                        <button type="button" class="stfm-btn stfm-btn-xs" data-reset-scope="${uiState.scopeTab}">重置</button>
                        ${renderToggleBtn(cur.enabled, `data-toggle-scope="${uiState.scopeTab}"`, '启用')}
                    </div>
                </div>
                <div class="stfm-hint">${meta.hint}</div>
                ${buildStyleFieldsHtml(cur, `scope.${uiState.scopeTab}`)}
            </div>
        `;
    } else if (uiState.scopeTab === 'dialogue') {
        const dlg = settings.dialogue;
        const pairsHtml = (dlg.pairs || []).map(p => `
            <button type="button" class="stfm-chip ${p.enabled ? 'is-on' : ''}" data-toggle-dlg-pair="${escapeHtml(p.id)}">
                <span>${escapeHtml(p.label)}</span>
                <span class="stfm-chip-check">${p.enabled ? '<i class="fa-solid fa-check"></i>' : ''}</span>
            </button>
        `).join('');

        contentHtml = `
            <div class="stfm-card">
                <div class="stfm-card-header">
                    <span class="stfm-card-title">对话样式（引号符号）</span>
                    <div class="stfm-row">
                        <button type="button" class="stfm-btn stfm-btn-xs" data-reset-scope="dialogue">重置</button>
                        ${renderToggleBtn(dlg.enabled, 'data-toggle-scope="dialogue"', '启用')}
                    </div>
                </div>
                <div class="stfm-hint">自动识别所选对话引号（同时兼容酒馆原生 &lt;q&gt; 标签），调色/改字号时零卡顿实时预览。</div>
                <div class="stfm-chip-grid">${pairsHtml}</div>
                ${buildStyleFieldsHtml(dlg, 'dialogue')}
            </div>
        `;
    } else if (uiState.scopeTab === 'custom') {
        const list = settings.customSymbols || [];
        const itemsHtml = list.length === 0
            ? '<div class="stfm-hint" style="text-align:center;padding:16px 0;">还没有自定义符号规则，点击上方按钮添加一个吧～</div>'
            : list.map(sym => {
                const isExpanded = uiState.expandedSymbolId === sym.id;
                const isMdCapable = (sym.open === '*' && sym.close === '*') ||
                    (sym.open === '**' && sym.close === '**') ||
                    (sym.open === '`' && sym.close === '`');
                const badge = `${sym.open || ''}示例${sym.close || ''}`;
                return `
                    <div class="stfm-sym-item" data-sym-id="${escapeHtml(sym.id)}">
                        <div class="stfm-sym-head" data-sym-expand="${escapeHtml(sym.id)}">
                            <div class="stfm-row" style="min-width:0;flex:1;">
                                <span class="stfm-sym-badge">${escapeHtml(badge)}</span>
                                <span class="stfm-sym-name">${escapeHtml(sym.name || '未命名规则')}</span>
                            </div>
                            <div class="stfm-row" data-stop-prop="1">
                                ${renderToggleBtn(sym.enabled, `data-sym-toggle="${escapeHtml(sym.id)}"`)}
                                <button type="button" class="stfm-icon-btn" style="width:24px !important;height:24px !important;font-size:11px !important;" data-sym-expand="${escapeHtml(sym.id)}" title="展开/收起">
                                    <i class="fa-solid ${isExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>
                                </button>
                            </div>
                        </div>
                        ${isExpanded ? `
                            <div class="stfm-sym-body">
                                <div class="stfm-field">
                                    <div class="stfm-field-label"><span>规则名称</span></div>
                                    <input type="text" class="stfm-input" data-sym-meta="${escapeHtml(sym.id)}:name" value="${escapeHtml(sym.name)}" placeholder="如：心理描写 / 系统提示">
                                </div>
                                <div class="stfm-row" style="margin-bottom:10px;">
                                    <div class="stfm-field" style="flex:1;margin-bottom:0;">
                                        <div class="stfm-field-label"><span>左符号</span></div>
                                        <input type="text" class="stfm-input" data-sym-meta="${escapeHtml(sym.id)}:open" value="${escapeHtml(sym.open)}" placeholder="如 * 或 【">
                                    </div>
                                    <div class="stfm-field" style="flex:1;margin-bottom:0;">
                                        <div class="stfm-field-label"><span>右符号</span></div>
                                        <input type="text" class="stfm-input" data-sym-meta="${escapeHtml(sym.id)}:close" value="${escapeHtml(sym.close)}" placeholder="如 * 或 】">
                                    </div>
                                </div>
                                ${isMdCapable ? `
                                    <button type="button" class="stfm-chip ${sym.matchMarkdown ? 'is-on' : ''}" data-sym-md="${escapeHtml(sym.id)}" style="width:100% !important;margin-bottom:10px !important;">
                                        <span>同时匹配酒馆 Markdown 标签（*→斜体 / **→粗体）</span>
                                        <span class="stfm-chip-check">${sym.matchMarkdown ? '<i class="fa-solid fa-check"></i>' : ''}</span>
                                    </button>
                                ` : ''}
                                ${buildStyleFieldsHtml(sym, `sym.${sym.id}`)}
                                <div class="stfm-row" style="justify-content:flex-end;margin-top:11px;">
                                    <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-sym-delete="${escapeHtml(sym.id)}">
                                        <i class="fa-solid fa-trash"></i> 删除规则
                                    </button>
                                </div>
                            </div>
                        ` : ''}
                    </div>
                `;
            }).join('');

        contentHtml = `
            <div class="stfm-row" style="justify-content:space-between;margin-bottom:9px;">
                <span class="stfm-hint" style="margin:0 !important;">自定义符号包裹（如 *示例*、【示例】）</span>
                <button type="button" class="stfm-btn stfm-btn-primary stfm-btn-xs" id="stfm-add-sym-btn">
                    <i class="fa-solid fa-plus"></i> 新增符号
                </button>
            </div>
            ${itemsHtml}
        `;
    }

    return `
        <div class="stfm-scope-tabs">${tabsHtml}</div>
        ${contentHtml}
    `;
}

/**
 * 渲染“字体库”标签内容
 */
function renderFontsTabHtml() {
    const localList = settings.localFontsMeta || [];
    const cssList = settings.cssFonts || [];

    const localHtml = localList.length === 0
        ? '<div class="stfm-hint" style="margin-bottom:0 !important;">暂未上传本地字体。本地字体存在浏览器 IndexedDB 中，不会拖慢酒馆配置保存。</div>'
        : localList.map(f => `
            <div class="stfm-font-item">
                <div class="stfm-font-top">
                    <span class="stfm-font-name">${escapeHtml(f.name)}</span>
                    <div class="stfm-row">
                        ${renderToggleBtn(f.enabled, `data-local-font-toggle="${escapeHtml(f.id)}"`)}
                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-local-font-del="${escapeHtml(f.id)}" title="删除">
                            <i class="fa-solid fa-trash"></i>
                        </button>
                    </div>
                </div>
                <div class="stfm-font-meta">文件：${escapeHtml(f.fileName)} · ${formatFileSize(f.size)} · 字体族：${escapeHtml(f.fontFamily)}</div>
                <div class="stfm-font-preview" style="font-family: '${escapeHtml(f.fontFamily)}', sans-serif !important;">
                    春风拂面，文字如诗 AaBb 12345
                </div>
            </div>
        `).join('');

    const cssHtml = cssList.length === 0
        ? '<div class="stfm-hint" style="margin-bottom:0 !important;">暂未导入 CSS / 网络字体链接。支持 Google Fonts、中文网字计划、以及 .woff2/.ttf/.otf 直链。</div>'
        : cssList.map(f => `
            <div class="stfm-font-item">
                <div class="stfm-font-top">
                    <span class="stfm-font-name">${escapeHtml(f.name || f.fontFamily)}</span>
                    <div class="stfm-row">
                        ${renderToggleBtn(f.enabled, `data-css-font-toggle="${escapeHtml(f.id)}"`)}
                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-css-font-del="${escapeHtml(f.id)}" title="删除">
                            <i class="fa-solid fa-trash"></i>
                        </button>
                    </div>
                </div>
                <div class="stfm-font-meta">${f.type === 'font' ? '字体直链' : 'CSS 链接'} · 字体族：${escapeHtml(f.fontFamily)}</div>
                <div class="stfm-font-meta">${escapeHtml(f.url)}</div>
                <div class="stfm-font-preview" style="font-family: '${escapeHtml(f.fontFamily)}', sans-serif !important;">
                    春风拂面，文字如诗 AaBb 12345
                </div>
            </div>
        `).join('');

    return `
        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-file-arrow-up"></i> 上传本地字体</span>
            </div>
            <div class="stfm-upload-box" id="stfm-upload-box">
                <i class="fa-solid fa-cloud-arrow-up" style="font-size:20px;margin-bottom:6px;display:block;color:var(--stfm-accent);"></i>
                <div>点击选择或拖拽字体文件到此处</div>
                <div class="stfm-hint" style="margin:4px 0 0 0 !important;">支持 .ttf / .otf / .woff / .woff2（IndexedDB 离线存储，零卡顿）</div>
                <input type="file" id="stfm-file-input" accept=".ttf,.otf,.woff,.woff2" multiple style="display:none !important;">
            </div>
        </div>

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-link"></i> 导入 CSS / 字体链接</span>
            </div>
            <div class="stfm-field">
                <div class="stfm-field-label"><span>CSS 链接或字体文件直链</span></div>
                <div class="stfm-row">
                    <input type="text" class="stfm-input" id="stfm-css-url" placeholder="https://fonts.googleapis.com/css2?... 或 .woff2">
                    <button type="button" class="stfm-btn stfm-btn-xs" id="stfm-detect-family-btn" title="尝试自动识别 font-family">识别</button>
                </div>
            </div>
            <div class="stfm-field">
                <div class="stfm-field-label"><span>字体族名称 (font-family)</span></div>
                <input type="text" class="stfm-input" id="stfm-css-family" placeholder="如：Noto Serif SC / LXGW WenKai">
            </div>
            <button type="button" class="stfm-btn stfm-btn-primary" id="stfm-add-css-btn" style="width:100% !important;">
                <i class="fa-solid fa-plus"></i> 添加网络字体
            </button>
        </div>

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title">本地字体 (${localList.length})</span>
            </div>
            ${localHtml}
        </div>

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title">CSS / 网络字体 (${cssList.length})</span>
            </div>
            ${cssHtml}
        </div>
    `;
}

/**
 * 根据绑定前缀获取对应的样式对象引用
 */
function resolveStyleTarget(prefix) {
    if (prefix.startsWith('scope.')) {
        const key = prefix.slice('scope.'.length);
        return settings.scopes[key] || null;
    }
    if (prefix === 'dialogue') {
        return settings.dialogue;
    }
    if (prefix.startsWith('sym.')) {
        const id = prefix.slice('sym.'.length);
        return (settings.customSymbols || []).find(s => s.id === id) || null;
    }
    return null;
}

/**
 * 渲染悬浮窗内容区
 */
function renderPanelBody() {
    const bodyEl = document.getElementById('stfm-panel-body');
    if (!bodyEl) return;

    const prevScroll = bodyEl.scrollTop;

    document.querySelectorAll('#stfm-panel .stfm-main-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mainTab === uiState.mainTab);
    });

    if (uiState.mainTab === 'styles') {
        bodyEl.innerHTML = renderStylesTabHtml();
    } else {
        bodyEl.innerHTML = renderFontsTabHtml();
    }

    bodyEl.scrollTop = prevScroll;
    bindPanelBodyEvents(bodyEl);
}

/**
 * 绑定内容区交互事件
 */
function bindPanelBodyEvents(bodyEl) {
    // 阻止冒泡容器
    bodyEl.querySelectorAll('[data-stop-prop]').forEach(el => {
        el.addEventListener('click', (e) => e.stopPropagation());
    });

    // 子标签切换
    bodyEl.querySelectorAll('[data-scope-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.scopeTab = btn.dataset.scopeTab;
            renderPanelBody();
        });
    });

    // 全局/页面/正文/对话 启用开关（自定义 switch）
    bodyEl.querySelectorAll('[data-toggle-scope]').forEach(btn => {
        btn.addEventListener('click', () => {
            const key = btn.dataset.toggleScope;
            if (key === 'dialogue') {
                settings.dialogue.enabled = !settings.dialogue.enabled;
                refreshStylesAndSymbols(false);
            } else if (settings.scopes[key]) {
                settings.scopes[key].enabled = !settings.scopes[key].enabled;
                scheduleStyleRefresh();
            }
            scheduleSave();
            renderPanelBody();
        });
    });

    // 重置作用域样式
    bodyEl.querySelectorAll('[data-reset-scope]').forEach(btn => {
        btn.addEventListener('click', () => {
            const key = btn.dataset.resetScope;
            if (key === 'dialogue') {
                Object.assign(settings.dialogue, createEmptyStyle({ enabled: settings.dialogue.enabled }));
            } else if (settings.scopes[key]) {
                Object.assign(settings.scopes[key], createEmptyStyle({ enabled: settings.scopes[key].enabled }));
            }
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
            showToast('已重置该项样式');
        });
    });

    // 对话引号对药丸切换
    bodyEl.querySelectorAll('[data-toggle-dlg-pair]').forEach(btn => {
        btn.addEventListener('click', () => {
            const pairId = btn.dataset.toggleDlgPair;
            const pair = (settings.dialogue.pairs || []).find(p => p.id === pairId);
            if (pair) {
                pair.enabled = !pair.enabled;
                refreshStylesAndSymbols(false);
                scheduleSave();
                renderPanelBody();
            }
        });
    });

    // 5项样式字段绑定（实时零卡顿更新 CSS）
    bodyEl.querySelectorAll('[data-style-bind]').forEach(input => {
        const [prefix, field, subType] = input.dataset.styleBind.split(':');
        const target = resolveStyleTarget(prefix);
        if (!target) return;

        const handleUpdate = (newVal) => {
            target[field] = newVal;
            if (newVal && !target.enabled) {
                target.enabled = true;
                if (prefix === 'dialogue' || prefix.startsWith('sym.')) {
                    refreshStylesAndSymbols(false);
                } else {
                    scheduleStyleRefresh();
                }
            } else {
                scheduleStyleRefresh();
            }
            scheduleSave();
        };

        if (field === 'color' && subType === 'picker') {
            input.addEventListener('input', () => {
                const textEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:color:text"]`);
                if (textEl) textEl.value = input.value;
                handleUpdate(input.value);
            });
        } else if (field === 'color' && subType === 'text') {
            input.addEventListener('input', () => {
                const val = input.value.trim();
                const pickerEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:color:picker"]`);
                if (pickerEl && /^#[0-9a-fA-F]{6}$/.test(val)) {
                    pickerEl.value = val;
                }
                handleUpdate(val);
            });
        } else if ((field === 'fontSize' || field === 'letterSpacing') && subType === 'range') {
            input.addEventListener('input', () => {
                const formatted = `${input.value}px`;
                const textEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:text"]`);
                if (textEl) textEl.value = formatted;
                handleUpdate(formatted);
            });
        } else if ((field === 'fontSize' || field === 'letterSpacing') && subType === 'text') {
            input.addEventListener('input', () => {
                const val = input.value.trim();
                const rangeEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:range"]`);
                const num = parseNumericForSlider(val, null);
                if (rangeEl && num !== null) {
                    rangeEl.value = num;
                }
                handleUpdate(val);
            });
        } else {
            input.addEventListener('change', () => {
                handleUpdate(input.value);
            });
        }
    });

    // 清空单个字段
    bodyEl.querySelectorAll('[data-clear-field]').forEach(btn => {
        btn.addEventListener('click', () => {
            const [prefix, field] = btn.dataset.clearField.split(':');
            const target = resolveStyleTarget(prefix);
            if (!target) return;
            target[field] = '';
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
        });
    });

    // 新增自定义符号
    const addSymBtn = bodyEl.querySelector('#stfm-add-sym-btn');
    if (addSymBtn) {
        addSymBtn.addEventListener('click', () => {
            const newSym = {
                id: genId('sym'),
                name: '新符号规则',
                open: '《',
                close: '》',
                matchMarkdown: false,
                ...createEmptyStyle({ enabled: true }),
            };
            settings.customSymbols.push(newSym);
            uiState.expandedSymbolId = newSym.id;
            refreshStylesAndSymbols(false);
            scheduleSave();
            renderPanelBody();
        });
    }

    // 展开/收起自定义符号
    bodyEl.querySelectorAll('[data-sym-expand]').forEach(el => {
        el.addEventListener('click', () => {
            const id = el.dataset.symExpand;
            uiState.expandedSymbolId = uiState.expandedSymbolId === id ? null : id;
            renderPanelBody();
        });
    });

    // 开关自定义符号
    bodyEl.querySelectorAll('[data-sym-toggle]').forEach(btn => {
        btn.addEventListener('click', () => {
            const sym = (settings.customSymbols || []).find(s => s.id === btn.dataset.symToggle);
            if (sym) {
                sym.enabled = !sym.enabled;
                refreshStylesAndSymbols(false);
                scheduleSave();
                renderPanelBody();
            }
        });
    });

    // 修改自定义符号元信息（名称/左符号/右符号）
    bodyEl.querySelectorAll('[data-sym-meta]').forEach(input => {
        const [id, key] = input.dataset.symMeta.split(':');
        const sym = (settings.customSymbols || []).find(s => s.id === id);
        if (!sym) return;
        input.addEventListener('change', () => {
            sym[key] = input.value;
            if (key === 'open' || key === 'close') {
                refreshStylesAndSymbols(true);
            }
            scheduleSave();
            renderPanelBody();
        });
    });

    // Markdown 兼容开关
    bodyEl.querySelectorAll('[data-sym-md]').forEach(btn => {
        btn.addEventListener('click', () => {
            const sym = (settings.customSymbols || []).find(s => s.id === btn.dataset.symMd);
            if (sym) {
                sym.matchMarkdown = !sym.matchMarkdown;
                scheduleStyleRefresh();
                scheduleSave();
                renderPanelBody();
            }
        });
    });

    // 删除自定义符号
    bodyEl.querySelectorAll('[data-sym-delete]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.symDelete;
            settings.customSymbols = (settings.customSymbols || []).filter(s => s.id !== id);
            if (uiState.expandedSymbolId === id) uiState.expandedSymbolId = null;
            refreshStylesAndSymbols(true);
            scheduleSave();
            renderPanelBody();
            showToast('已删除符号规则');
        });
    });

    // 本地字体上传（点击 + 拖拽）
    const uploadBox = bodyEl.querySelector('#stfm-upload-box');
    const fileInput = bodyEl.querySelector('#stfm-file-input');
    if (uploadBox && fileInput) {
        const handleFiles = async (files) => {
            if (!files || files.length === 0) return;
            let successCount = 0;
            for (const file of files) {
                if (!/\.(ttf|otf|woff|woff2)$/i.test(file.name)) {
                    showToast(`不支持的格式：${file.name}`);
                    continue;
                }
                const id = genId('localfont');
                const cleanName = cleanFontNameFromFile(file.name);
                const fontFamily = `STFM_${cleanName.replace(/\s+/g, '_')}_${id.slice(-4)}`;
                try {
                    await saveLocalFontToDB(id, file);
                    const meta = {
                        id,
                        name: cleanName,
                        fontFamily,
                        fileName: file.name,
                        size: file.size,
                        enabled: true,
                    };
                    settings.localFontsMeta.push(meta);
                    await loadLocalFont(meta);
                    successCount++;
                } catch (err) {
                    console.error('[ST-FontManager] 保存本地字体失败:', err);
                    showToast(`导入失败：${file.name}`);
                }
            }
            if (successCount > 0) {
                scheduleSave();
                renderPanelBody();
                showToast(`成功导入 ${successCount} 个本地字体`);
            }
        };

        uploadBox.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            handleFiles(fileInput.files);
            fileInput.value = '';
        });
        uploadBox.addEventListener('dragover', (e) => {
            e.preventDefault();
            uploadBox.classList.add('dragover');
        });
        uploadBox.addEventListener('dragleave', () => {
            uploadBox.classList.remove('dragover');
        });
        uploadBox.addEventListener('drop', (e) => {
            e.preventDefault();
            uploadBox.classList.remove('dragover');
            handleFiles(e.dataTransfer?.files);
        });
    }

    // 本地字体开关 & 删除
    bodyEl.querySelectorAll('[data-local-font-toggle]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const meta = (settings.localFontsMeta || []).find(f => f.id === btn.dataset.localFontToggle);
            if (!meta) return;
            meta.enabled = !meta.enabled;
            if (meta.enabled) {
                await loadLocalFont(meta);
            } else {
                unloadLocalFont(meta.id);
            }
            scheduleSave();
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-local-font-del]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const id = btn.dataset.localFontDel;
            await deleteLocalFontFromDB(id);
            settings.localFontsMeta = (settings.localFontsMeta || []).filter(f => f.id !== id);
            scheduleSave();
            renderPanelBody();
            showToast('已删除本地字体');
        });
    });

    // CSS / 字体链接自动识别
    const detectBtn = bodyEl.querySelector('#stfm-detect-family-btn');
    const urlInput = bodyEl.querySelector('#stfm-css-url');
    const familyInput = bodyEl.querySelector('#stfm-css-family');
    if (detectBtn && urlInput && familyInput) {
        detectBtn.addEventListener('click', async () => {
            const url = urlInput.value.trim();
            if (!url) {
                showToast('请先输入链接');
                return;
            }
            detectBtn.textContent = '...';
            const detected = await detectFontFamilyFromUrl(url);
            detectBtn.textContent = '识别';
            if (detected) {
                familyInput.value = detected;
                showToast(`识别到字体：${detected}`);
            } else {
                showToast('未能自动识别，请手动填写 font-family');
            }
        });
    }

    // 添加 CSS / 网络字体
    const addCssBtn = bodyEl.querySelector('#stfm-add-css-btn');
    if (addCssBtn && urlInput && familyInput) {
        addCssBtn.addEventListener('click', async () => {
            const url = urlInput.value.trim();
            if (!url || !/^https?:\/\//i.test(url)) {
                showToast('请输入有效的 http(s) 链接');
                return;
            }
            let family = familyInput.value.trim();
            if (!family) {
                family = await detectFontFamilyFromUrl(url);
            }
            if (!family) {
                showToast('请填写字体族名称 (font-family)');
                return;
            }
            const item = {
                id: genId('cssfont'),
                name: family,
                fontFamily: family,
                url,
                type: isDirectFontUrl(url) ? 'font' : 'css',
                enabled: true,
            };
            settings.cssFonts.push(item);
            await loadCssOrRemoteFont(item);
            scheduleSave();
            renderPanelBody();
            showToast(`已导入网络字体：${family}`);
        });
    }

    // CSS 字体开关 & 删除
    bodyEl.querySelectorAll('[data-css-font-toggle]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const item = (settings.cssFonts || []).find(f => f.id === btn.dataset.cssFontToggle);
            if (!item) return;
            item.enabled = !item.enabled;
            if (item.enabled) {
                await loadCssOrRemoteFont(item);
            } else {
                unloadCssOrRemoteFont(item.id);
            }
            scheduleSave();
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-css-font-del]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.cssFontDel;
            unloadCssOrRemoteFont(id);
            settings.cssFonts = (settings.cssFonts || []).filter(f => f.id !== id);
            scheduleSave();
            renderPanelBody();
            showToast('已移除网络字体');
        });
    });
}

function applyPanelTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    const panel = document.getElementById('stfm-panel');
    const mini = document.getElementById('stfm-mini-btn');
    const themeBtn = document.getElementById('stfm-theme-btn');
    if (panel) panel.setAttribute('data-stfm-theme', t);
    if (mini) mini.setAttribute('data-stfm-theme', t);
    if (themeBtn) {
        themeBtn.innerHTML = t === 'dark'
            ? '<i class="fa-solid fa-sun"></i>'
            : '<i class="fa-solid fa-moon"></i>';
        themeBtn.title = t === 'dark' ? '切换浅色奶油面板' : '切换深色丝绒面板';
    }
}

/**
 * 创建悬浮窗和最小化小胶囊
 */
function createFloatingPanel() {
    if (document.getElementById('stfm-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'stfm-panel';
    panel.className = 'stfm-hidden';
    const initTheme = settings.panel.theme === 'dark' ? 'dark' : 'light';
    panel.setAttribute('data-stfm-theme', initTheme);
    panel.style.setProperty('--stfm-opacity', String(settings.panel.opacity ?? 0.96));

    // 仅桌面端还原精确位置；移动端默认左右居中避免跑偏
    if (window.innerWidth > 520 && typeof settings.panel.x === 'number' && typeof settings.panel.y === 'number') {
        const clampedX = Math.max(8, Math.min(window.innerWidth - 160, settings.panel.x));
        const clampedY = Math.max(8, Math.min(window.innerHeight - 80, settings.panel.y));
        panel.style.left = `${clampedX}px`;
        panel.style.top = `${clampedY}px`;
        panel.style.right = 'auto';
    }

    const opacityPct = Math.round((settings.panel.opacity ?? 0.96) * 100);

    panel.innerHTML = `
        <div class="stfm-header" id="stfm-drag-handle">
            <div class="stfm-title-wrap">
                <span class="stfm-title-badge"><i class="fa-solid fa-font"></i></span>
                <span>字体管理</span>
            </div>
            <div class="stfm-header-actions" id="stfm-header-actions">
                ${renderToggleBtn(settings.enabled, 'id="stfm-master-toggle" title="总开关（一键对比效果）"')}
                <button type="button" class="stfm-icon-btn" id="stfm-theme-btn" title="切换面板明暗主题">
                    <i class="fa-solid ${initTheme === 'dark' ? 'fa-sun' : 'fa-moon'}"></i>
                </button>
                <button type="button" class="stfm-icon-btn" id="stfm-min-btn" title="收起为悬浮胶囊">
                    <i class="fa-solid fa-minus"></i>
                </button>
                <button type="button" class="stfm-icon-btn" id="stfm-close-btn" title="关闭悬浮窗">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
        </div>

        <div class="stfm-opacity-bar">
            <span class="stfm-opacity-label"><i class="fa-solid fa-eye"></i> 透明度</span>
            <input type="range" class="stfm-range" id="stfm-opacity-slider" min="15" max="100" step="1" value="${opacityPct}">
            <span class="stfm-opacity-val" id="stfm-opacity-val">${opacityPct}%</span>
            <button type="button" class="stfm-peek-btn" id="stfm-peek-btn" title="按住瞬间透明看后面效果">按住透视</button>
        </div>

        <div class="stfm-main-tabs">
            <button type="button" class="stfm-main-tab active" data-main-tab="styles">
                <i class="fa-solid fa-sliders"></i> 样式设置
            </button>
            <button type="button" class="stfm-main-tab" data-main-tab="fonts">
                <i class="fa-solid fa-book-bookmark"></i> 字体库
            </button>
        </div>

        <div class="stfm-body" id="stfm-panel-body"></div>
    `;

    document.body.appendChild(panel);

    // 最小化小胶囊
    const miniBtn = document.createElement('button');
    miniBtn.id = 'stfm-mini-btn';
    miniBtn.type = 'button';
    miniBtn.className = 'stfm-hidden';
    miniBtn.setAttribute('data-stfm-theme', initTheme);
    miniBtn.innerHTML = '<i class="fa-solid fa-font"></i><span>字体</span>';
    document.body.appendChild(miniBtn);

    panel.querySelector('#stfm-header-actions')?.addEventListener('click', (e) => e.stopPropagation());

    // 主标签切换
    panel.querySelectorAll('.stfm-main-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.mainTab = btn.dataset.mainTab;
            renderPanelBody();
        });
    });

    // 总开关
    const masterToggle = panel.querySelector('#stfm-master-toggle');
    masterToggle.addEventListener('click', () => {
        settings.enabled = !settings.enabled;
        masterToggle.classList.toggle('is-on', settings.enabled);
        masterToggle.setAttribute('aria-checked', settings.enabled ? 'true' : 'false');
        refreshStylesAndSymbols(false);
        scheduleSave();
        syncDrawerToggle();
    });

    // 面板明暗主题切换（浅色奶油 / 深色丝绒）
    const themeBtn = panel.querySelector('#stfm-theme-btn');
    themeBtn.addEventListener('click', () => {
        settings.panel.theme = settings.panel.theme === 'dark' ? 'light' : 'dark';
        applyPanelTheme(settings.panel.theme);
        scheduleSave();
    });

    // 透明度滑块（实时透视看效果）
    const opacitySlider = panel.querySelector('#stfm-opacity-slider');
    const opacityValEl = panel.querySelector('#stfm-opacity-val');
    opacitySlider.addEventListener('input', () => {
        const val = parseInt(opacitySlider.value, 10) / 100;
        settings.panel.opacity = val;
        panel.style.setProperty('--stfm-opacity', String(val));
        opacityValEl.textContent = `${opacitySlider.value}%`;
        scheduleSave();
    });

    // 按住透视按钮（支持鼠标 & 触屏）
    const peekBtn = panel.querySelector('#stfm-peek-btn');
    const startPeek = () => panel.classList.add('stfm-peek');
    const endPeek = () => panel.classList.remove('stfm-peek');
    peekBtn.addEventListener('mousedown', startPeek);
    peekBtn.addEventListener('touchstart', startPeek, { passive: true });
    window.addEventListener('mouseup', endPeek);
    window.addEventListener('touchend', endPeek);
    window.addEventListener('touchcancel', endPeek);

    // 收起 & 关闭
    panel.querySelector('#stfm-min-btn').addEventListener('click', () => {
        panel.classList.add('stfm-hidden');
        miniBtn.classList.remove('stfm-hidden');
        uiState.panelOpen = false;
    });

    panel.querySelector('#stfm-close-btn').addEventListener('click', () => {
        panel.classList.add('stfm-hidden');
        miniBtn.classList.add('stfm-hidden');
        uiState.panelOpen = false;
    });

    miniBtn.addEventListener('click', () => {
        miniBtn.classList.add('stfm-hidden');
        openFloatingPanel();
    });

    // 拖拽支持（桌面 + 移动端，保持固定宽度不抖动）
    makeDraggable(panel, panel.querySelector('#stfm-drag-handle'), (x, y) => {
        settings.panel.x = x;
        settings.panel.y = y;
        scheduleSave();
    });

    renderPanelBody();
}

function makeDraggable(targetEl, handleEl, onEnd) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    const getPoint = (e) => (e.touches && e.touches[0]) ? e.touches[0] : e;

    const onStart = (e) => {
        if (e.target.closest('button, input, label')) return;
        const pt = getPoint(e);
        const rect = targetEl.getBoundingClientRect();
        dragging = true;
        startX = pt.clientX;
        startY = pt.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        targetEl.style.right = 'auto';
        targetEl.style.left = `${origLeft}px`;
        targetEl.style.top = `${origTop}px`;
    };

    const onMove = (e) => {
        if (!dragging) return;
        const pt = getPoint(e);
        const dx = pt.clientX - startX;
        const dy = pt.clientY - startY;
        const maxLeft = window.innerWidth - 80;
        const maxTop = window.innerHeight - 60;
        const nextLeft = Math.max(-targetEl.offsetWidth + 80, Math.min(maxLeft, origLeft + dx));
        const nextTop = Math.max(4, Math.min(maxTop, origTop + dy));
        targetEl.style.left = `${nextLeft}px`;
        targetEl.style.top = `${nextTop}px`;
    };

    const onUp = () => {
        if (!dragging) return;
        dragging = false;
        const rect = targetEl.getBoundingClientRect();
        if (typeof onEnd === 'function') onEnd(Math.round(rect.left), Math.round(rect.top));
    };

    handleEl.addEventListener('mousedown', onStart);
    handleEl.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchend', onUp);
}

function openFloatingPanel() {
    createFloatingPanel();
    const panel = document.getElementById('stfm-panel');
    const miniBtn = document.getElementById('stfm-mini-btn');
    if (miniBtn) miniBtn.classList.add('stfm-hidden');
    if (panel) {
        panel.classList.remove('stfm-hidden');
        uiState.panelOpen = true;
        renderPanelBody();
    }
}

function toggleFloatingPanel() {
    const panel = document.getElementById('stfm-panel');
    if (!panel || panel.classList.contains('stfm-hidden')) {
        openFloatingPanel();
    } else {
        panel.classList.add('stfm-hidden');
        uiState.panelOpen = false;
    }
}

/**
 * 注入魔法棒菜单 (#extensionsMenu) 入口
 */
function mountMagicWandMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('stfm-menu-item')) return;

    const item = document.createElement('div');
    item.id = 'stfm-menu-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.title = '打开字体管理悬浮窗';
    item.innerHTML = `
        <i class="fa-solid fa-font"></i>
        <span>字体管理</span>
    `;
    item.addEventListener('click', () => {
        if (typeof jQuery !== 'undefined') {
            jQuery('#extensionsMenu').hide();
        } else {
            menu.style.display = 'none';
        }
        toggleFloatingPanel();
    });
    menu.appendChild(item);
}

/**
 * 在扩展设置抽屉 (#extensions_settings2) 添加轻量快捷入口
 */
function mountExtensionDrawer() {
    const container = document.getElementById('extensions_settings2');
    if (!container || document.getElementById('stfm-drawer-settings')) return;

    const wrapper = document.createElement('div');
    wrapper.id = 'stfm-drawer-settings';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>字体管理 (Font Manager)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" id="stfm-drawer-enable" ${settings.enabled ? 'checked' : ''}>
                    <span>启用字体管理</span>
                </label>
                <button type="button" class="menu_button" id="stfm-drawer-open-btn" style="width:auto;">
                    <i class="fa-solid fa-font"></i> 打开悬浮窗
                </button>
            </div>
            <small style="opacity:0.75;">提示：也可点击输入框左侧「魔法棒」→「字体管理」随时呼出悬浮窗。</small>
        </div>
    `;
    container.appendChild(wrapper);

    wrapper.querySelector('#stfm-drawer-enable')?.addEventListener('change', (e) => {
        settings.enabled = e.target.checked;
        const master = document.getElementById('stfm-master-toggle');
        if (master) {
            master.classList.toggle('is-on', settings.enabled);
            master.setAttribute('aria-checked', settings.enabled ? 'true' : 'false');
        }
        refreshStylesAndSymbols(false);
        scheduleSave();
    });

    wrapper.querySelector('#stfm-drawer-open-btn')?.addEventListener('click', () => {
        openFloatingPanel();
    });
}

function syncDrawerToggle() {
    const el = document.getElementById('stfm-drawer-enable');
    if (el) el.checked = settings.enabled;
}

/**
 * 绑定 SillyTavern 核心事件（增量处理，零卡顿）
 */
function bindSTEvents() {
    const ctx = getContextSafe();
    if (!ctx || !ctx.eventSource || !ctx.eventTypes) return;

    const { eventSource, eventTypes } = ctx;

    const onSingleMsg = (mesId) => {
        if (!settings.enabled) return;
        requestAnimationFrame(() => processMessageById(mesId, settings, true));
    };

    if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
        eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onSingleMsg);
    }
    if (eventTypes.USER_MESSAGE_RENDERED) {
        eventSource.on(eventTypes.USER_MESSAGE_RENDERED, onSingleMsg);
    }
    if (eventTypes.MESSAGE_EDITED) {
        eventSource.on(eventTypes.MESSAGE_EDITED, onSingleMsg);
    }
    if (eventTypes.MESSAGE_SWIPED) {
        eventSource.on(eventTypes.MESSAGE_SWIPED, onSingleMsg);
    }
    if (eventTypes.CHAT_CHANGED) {
        eventSource.on(eventTypes.CHAT_CHANGED, () => {
            requestAnimationFrame(() => processAllMessagesSliced(settings, false));
        });
    }
    if (eventTypes.MORE_MESSAGES_LOADED) {
        eventSource.on(eventTypes.MORE_MESSAGES_LOADED, () => {
            requestAnimationFrame(() => processAllMessagesSliced(settings, false));
        });
    }
    if (eventTypes.APP_READY) {
        eventSource.on(eventTypes.APP_READY, () => {
            mountMagicWandMenuItem();
            mountExtensionDrawer();
            processAllMessagesSliced(settings, false);
        });
    }
}

/**
 * 插件初始化入口
 */
async function init() {
    const ctx = getContextSafe();
    if (!ctx) {
        console.error('[ST-FontManager] 无法获取 SillyTavern 上下文');
        return;
    }

    if (!ctx.extensionSettings) {
        ctx.extensionSettings = {};
    }

    settings = mergeSettings(ctx.extensionSettings[EXTENSION_KEY]);
    ctx.extensionSettings[EXTENSION_KEY] = settings;

    mountMagicWandMenuItem();
    mountExtensionDrawer();

    applyDynamicStyles(settings);
    syncAllFonts(settings);

    bindSTEvents();
    processAllMessagesSliced(settings, false);

    console.log('[ST-FontManager] 字体管理插件已加载');
}

if (typeof jQuery !== 'undefined') {
    jQuery(() => {
        init();
    });
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
