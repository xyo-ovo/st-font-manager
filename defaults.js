export const EXTENSION_KEY = 'st_font_manager';

export const SYSTEM_FONTS = [
    { label: '跟随默认（不修改）', value: '' },
    { label: '苹方 / 系统无衬线', value: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif' },
    { label: '思源黑体 / Noto Sans SC', value: '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", sans-serif' },
    { label: '思源宋体 / Noto Serif SC', value: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", serif' },
    { label: '楷体 (KaiTi)', value: '"Kaiti SC", "STKaiti", "KaiTi", "BiauKai", serif' },
    { label: '仿宋 (FangSong)', value: '"FangSong", "STFangsong", serif' },
    { label: '微软雅黑', value: '"Microsoft YaHei", "PingFang SC", sans-serif' },
    { label: '等宽字体 (Monospace)', value: '"JetBrains Mono", "Fira Code", Consolas, "Courier New", monospace' },
];

export const FONT_WEIGHT_OPTIONS = [
    { label: '默认', value: '' },
    { label: '极细 (200)', value: '200' },
    { label: '细体 (300)', value: '300' },
    { label: '常规 (400)', value: '400' },
    { label: '中等 (500)', value: '500' },
    { label: '半粗 (600)', value: '600' },
    { label: '粗体 (700)', value: '700' },
    { label: '特粗 (800)', value: '800' },
    { label: '极粗 (900)', value: '900' },
];

export function createEmptyStyle(overrides = {}) {
    return {
        enabled: false,
        color: '',
        fontFamily: '',
        fontSize: '',       // 如 "16px" 或 "1.05em" 或纯数字(默认px)
        fontWeight: '',     // 如 "400", "700"
        letterSpacing: '',  // 如 "0.5px" 或 "0.05em"
        ...overrides,
    };
}

export function createDefaultSettings() {
    return {
        enabled: true,
        panel: {
            opacity: 0.96,
            blur: true,
            theme: 'light', // 'light' | 'dark'
            x: null,
            y: null,
            minimized: false,
        },
        scopes: {
            global: createEmptyStyle(),
            page: createEmptyStyle(),
            body: createEmptyStyle(),
        },
        dialogue: {
            ...createEmptyStyle({ enabled: false }),
            pairs: [
                { id: 'cn_double', label: '中文双引号 “ ”', open: '“', close: '”', enabled: true },
                { id: 'en_double', label: '英文双引号 " "', open: '"', close: '"', enabled: true, matchQTag: true },
                { id: 'jp_single', label: '直角引号 「 」', open: '「', close: '」', enabled: true },
                { id: 'jp_double', label: '双直角引号 『 』', open: '『', close: '』', enabled: false },
            ],
        },
        customSymbols: [
            {
                id: 'sym_asterisk',
                name: '星号动作 / 描写',
                open: '*',
                close: '*',
                matchMarkdown: true, // 同时匹配 <em>
                ...createEmptyStyle({ enabled: false }),
            },
            {
                id: 'sym_lenticular',
                name: '方头括号【示例】',
                open: '【',
                close: '】',
                matchMarkdown: false,
                ...createEmptyStyle({ enabled: false }),
            },
            {
                id: 'sym_paren_cn',
                name: '中文括号（示例）',
                open: '（',
                close: '）',
                matchMarkdown: false,
                ...createEmptyStyle({ enabled: false }),
            },
        ],
        // 外部 CSS 链接或字体文件直链
        cssFonts: [
            // { id, name, fontFamily, url, type: 'css' | 'font', enabled: true }
        ],
        // 本地字体元信息列表（二进制存在 IndexedDB 中，这里仅存轻量元信息）
        localFontsMeta: [
            // { id, name, fontFamily, fileName, size, enabled: true }
        ],
    };
}

/**
 * 深度合并默认配置，保证版本升级不丢字段
 */
export function mergeSettings(saved) {
    const def = createDefaultSettings();
    if (!saved || typeof saved !== 'object') return def;

    const merged = {
        ...def,
        ...saved,
        panel: { ...def.panel, ...(saved.panel || {}) },
        scopes: {
            global: createEmptyStyle(saved.scopes?.global),
            page: createEmptyStyle(saved.scopes?.page),
            body: createEmptyStyle(saved.scopes?.body),
        },
        dialogue: {
            ...def.dialogue,
            ...(saved.dialogue || {}),
            pairs: Array.isArray(saved.dialogue?.pairs) && saved.dialogue.pairs.length > 0
                ? saved.dialogue.pairs
                : def.dialogue.pairs,
        },
        customSymbols: Array.isArray(saved.customSymbols)
            ? saved.customSymbols.map(item => ({
                matchMarkdown: false,
                ...createEmptyStyle(),
                ...item,
            }))
            : def.customSymbols,
        cssFonts: Array.isArray(saved.cssFonts) ? saved.cssFonts : [],
        localFontsMeta: Array.isArray(saved.localFontsMeta) ? saved.localFontsMeta : [],
    };
    return merged;
}
