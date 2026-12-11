import {
    EXTENSION_KEY,
    SYSTEM_FONTS,
    FONT_WEIGHT_OPTIONS,
    createEmptyStyle,
    extractStyleSnapshot,
    applyStyleSnapshot,
    mergeSettings,
} from './defaults.js';
import {
    saveLocalFontToDB,
    deleteLocalFontFromDB,
    loadLocalFont,
    unloadLocalFont,
    loadCssOrRemoteFont,
    unloadCssOrRemoteFont,
    syncUsedFontsOnly,
    loadAllLocalFonts,
    parseCssFontInput,
    detectFontFamilyFromUrl,
    cleanFontNameFromFile,
    isDirectFontUrl,
    formatFileSize,
} from './font-db.js';
import { applyDynamicStyles } from './style-engine.js';
import {
    processMessageById,
    processStreamingMessage,
    processAllMessagesSliced,
    hasActiveSymbolRules,
} from './symbol-parser.js';
import {
    buildColorPickerPanelHtml,
    bindColorPickerEvents,
} from './color-picker.js';

let settings = null;
let stContext = null;

// UI 状态（不持久化）
let uiState = {
    mainTab: 'styles',          // 'styles' | 'fonts' | 'presets'
    scopeTab: 'body',           // 'global' | 'page' | 'body' | 'dialogue' | 'custom'
    customSubTab: 'symbols',    // 'symbols' | 'tags'
    expandedSymbolId: null,
    expandedTagId: null,
    openColorPrefix: null,      // 当前展开的自定义调色盘前缀
    fontAddDrawer: null,        // null | 'local' | 'css'（字体库顶部折叠导入区）
    confirmDeleteFontId: null,  // 待二次确认删除的字体 ID（防手滑）
    renamingFontId: null,       // 正在重命名的字体 ID
    confirmDeletePresetId: null,// 待二次确认删除的方案 ID
    renamingPresetId: null,     // 正在重命名的方案 ID
    panelOpen: false,
};

let lastDetectedSTTheme = '';
let themeCheckTimer = null;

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
 * 仅更新 CSS（拖动滑块/点加减/改色时使用，rAF 合帧，零 DOM 遍历）
 */
function scheduleStyleRefresh() {
    if (styleRafId !== null) return;
    styleRafId = requestAnimationFrame(() => {
        styleRafId = null;
        applyDynamicStyles(settings);
    });
}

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
    }, 2300);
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

function parseNumericWithUnit(val, defaultNum, defaultUnit = 'px') {
    const str = (val ?? '').toString().trim();
    if (!str) return { num: defaultNum, unit: defaultUnit, isEmpty: true };
    const m = str.match(/^(-?\d+(?:\.\d+)?)\s*([a-z%]*)$/i);
    if (!m) return { num: defaultNum, unit: defaultUnit, isEmpty: false };
    return {
        num: parseFloat(m[1]),
        unit: m[2] || defaultUnit,
        isEmpty: false,
    };
}

function formatStepNumber(n) {
    const rounded = Math.round(n * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '');
}

/**
 * 纯自绘防污染开关
 */
function renderToggleBtn(isOn, attrs, labelText = '') {
    const btn = `<button type="button" role="switch" aria-checked="${isOn ? 'true' : 'false'}" class="stfm-toggle ${isOn ? 'is-on' : ''}" ${attrs}></button>`;
    if (!labelText) return btn;
    return `<span class="stfm-toggle-wrap">${btn}<span>${escapeHtml(labelText)}</span></span>`;
}

/**
 * 获取当前字体值的可读标签
 */
function getFontDisplayLabel(val) {
    const v = (val || '').trim();
    if (!v) return '跟随默认（不修改）';
    const localHit = (settings.localFontsMeta || []).find(f => f.fontFamily === v);
    if (localHit) return `${localHit.name}（本地）`;
    const cssHit = (settings.cssFonts || []).find(f => f.fontFamily === v);
    if (cssHit) return `${cssHit.name || cssHit.fontFamily}（网络）`;
    const sysHit = SYSTEM_FONTS.find(f => f.value === v);
    if (sysHit) return sysHit.label;
    return v;
}

/**
 * 构建自绘美化字体下拉框 HTML（每个选项直接按该字体渲染预览！）
 */
function buildFontDropdownHtml(currentVal, prefix) {
    const val = (currentVal || '').trim();
    const currentLabel = getFontDisplayLabel(val);
    const localFonts = (settings.localFontsMeta || []).filter(f => f.enabled);
    const cssFonts = (settings.cssFonts || []).filter(f => f.enabled && f.fontFamily);

    const optRow = (value, label, previewFont = '') => {
        const selected = val === value;
        const styleAttr = previewFont ? `style="font-family: ${escapeHtml(previewFont)} !important;"` : '';
        return `
            <button type="button" class="stfm-dd-opt ${selected ? 'is-selected' : ''}" data-dd-select="${escapeHtml(prefix)}:fontFamily" data-dd-value="${escapeHtml(value)}">
                <span ${styleAttr}>${escapeHtml(label)}</span>
                ${selected ? '<i class="fa-solid fa-check"></i>' : ''}
            </button>
        `;
    };

    const groups = [];
    groups.push(optRow('', '跟随默认（不修改）'));

    if (localFonts.length > 0) {
        groups.push('<div class="stfm-dd-group">本地上传字体</div>');
        for (const f of localFonts) {
            groups.push(optRow(f.fontFamily, f.name, `'${f.fontFamily}', sans-serif`));
        }
    }

    if (cssFonts.length > 0) {
        groups.push('<div class="stfm-dd-group">CSS / 网络字体</div>');
        for (const f of cssFonts) {
            groups.push(optRow(f.fontFamily, f.name || f.fontFamily, `'${f.fontFamily}', sans-serif`));
        }
    }

    groups.push('<div class="stfm-dd-group">系统 / 常见字体</div>');
    for (const f of SYSTEM_FONTS) {
        if (!f.value) continue;
        groups.push(optRow(f.value, f.label, f.value));
    }

    const triggerFontStyle = val
        ? `style="font-family: ${escapeHtml(val.includes(',') || val.includes('"') ? val : `'${val}', sans-serif`)} !important;"`
        : '';

    return `
        <div class="stfm-dd" data-dd-root="1">
            <button type="button" class="stfm-dd-trigger" data-dd-trigger="1">
                <span class="stfm-dd-label" ${triggerFontStyle}>${escapeHtml(currentLabel)}</span>
                <i class="fa-solid fa-chevron-down stfm-dd-arrow"></i>
            </button>
            <div class="stfm-dd-menu">
                ${groups.join('')}
            </div>
        </div>
    `;
}

/**
 * 构建自绘美化粗细下拉框 HTML
 */
function buildWeightDropdownHtml(currentVal, prefix) {
    const val = (currentVal || '').toString().trim();
    const curOpt = FONT_WEIGHT_OPTIONS.find(o => o.value === val) || FONT_WEIGHT_OPTIONS[0];

    const optsHtml = FONT_WEIGHT_OPTIONS.map(o => {
        const selected = val === o.value;
        const wStyle = o.value ? `style="font-weight: ${o.value} !important;"` : '';
        return `
            <button type="button" class="stfm-dd-opt ${selected ? 'is-selected' : ''}" data-dd-select="${escapeHtml(prefix)}:fontWeight" data-dd-value="${escapeHtml(o.value)}">
                <span ${wStyle}>${escapeHtml(o.label)}</span>
                ${selected ? '<i class="fa-solid fa-check"></i>' : ''}
            </button>
        `;
    }).join('');

    return `
        <div class="stfm-dd" data-dd-root="1">
            <button type="button" class="stfm-dd-trigger" data-dd-trigger="1">
                <span class="stfm-dd-label">${escapeHtml(curOpt.label)}</span>
                <i class="fa-solid fa-chevron-down stfm-dd-arrow"></i>
            </button>
            <div class="stfm-dd-menu">
                ${optsHtml}
            </div>
        </div>
    `;
}

/**
 * 构建通用 5 项样式编辑控件（自定义高颜值调色盘 + 字体/粗细两列紧凑排版 + +/- 0.5 微调滑块）
 */
function buildStyleFieldsHtml(styleObj, prefix) {
    const colorVal = styleObj.color || '';
    const isCpOpen = uiState.openColorPrefix === prefix;
    const sizeParsed = parseNumericWithUnit(styleObj.fontSize, 16, 'px');
    const spacingParsed = parseNumericWithUnit(styleObj.letterSpacing, 0, 'px');

    return `
        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>文字颜色</span>
                <button type="button" class="stfm-btn stfm-btn-ghost" data-clear-field="${prefix}:color">清空</button>
            </div>
            <div class="stfm-row">
                <button type="button" class="stfm-cp-trigger ${isCpOpen ? 'is-open' : ''}" data-cp-toggle="${escapeHtml(prefix)}" title="打开自定义调色盘">
                    <span class="stfm-cp-dot">
                        <span class="stfm-cp-dot-fill" data-cp-preview="${escapeHtml(prefix)}" style="background:${escapeHtml(colorVal || 'transparent')} !important;"></span>
                    </span>
                </button>
                <input type="text" class="stfm-input" data-style-bind="${prefix}:color:text" value="${escapeHtml(colorVal)}" placeholder="点左侧色块调色，或输入 #5c524c">
            </div>
            ${isCpOpen ? buildColorPickerPanelHtml(colorVal, prefix) : ''}
        </div>

        <div class="stfm-grid-font">
            <div class="stfm-field">
                <div class="stfm-field-label">
                    <span>字体</span>
                    <button type="button" class="stfm-btn stfm-btn-ghost" data-clear-field="${prefix}:fontFamily">清空</button>
                </div>
                ${buildFontDropdownHtml(styleObj.fontFamily, prefix)}
            </div>

            <div class="stfm-field">
                <div class="stfm-field-label">
                    <span>粗细</span>
                    <button type="button" class="stfm-btn stfm-btn-ghost" data-clear-field="${prefix}:fontWeight">清空</button>
                </div>
                ${buildWeightDropdownHtml(styleObj.fontWeight, prefix)}
            </div>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字号大小</span>
                <button type="button" class="stfm-btn stfm-btn-ghost" data-clear-field="${prefix}:fontSize">清空</button>
            </div>
            <div class="stfm-row">
                <button type="button" class="stfm-step-btn" data-step-bind="${prefix}:fontSize:-0.5" title="减少 0.5">−</button>
                <input type="range" class="stfm-range" min="10" max="36" step="0.5" value="${Math.min(36, Math.max(10, sizeParsed.num))}" data-style-bind="${prefix}:fontSize:range">
                <button type="button" class="stfm-step-btn" data-step-bind="${prefix}:fontSize:0.5" title="增加 0.5">+</button>
                <input type="text" class="stfm-input stfm-mini-input" data-style-bind="${prefix}:fontSize:text" value="${escapeHtml(styleObj.fontSize)}" placeholder="16px">
            </div>
        </div>

        <div class="stfm-field">
            <div class="stfm-field-label">
                <span>字距</span>
                <button type="button" class="stfm-btn stfm-btn-ghost" data-clear-field="${prefix}:letterSpacing">清空</button>
            </div>
            <div class="stfm-row">
                <button type="button" class="stfm-step-btn" data-step-bind="${prefix}:letterSpacing:-0.5" title="减少 0.5">−</button>
                <input type="range" class="stfm-range" min="-2" max="10" step="0.5" value="${Math.min(10, Math.max(-2, spacingParsed.num))}" data-style-bind="${prefix}:letterSpacing:range">
                <button type="button" class="stfm-step-btn" data-step-bind="${prefix}:letterSpacing:0.5" title="增加 0.5">+</button>
                <input type="text" class="stfm-input stfm-mini-input" data-style-bind="${prefix}:letterSpacing:text" value="${escapeHtml(styleObj.letterSpacing)}" placeholder="0.5px">
            </div>
        </div>
    `;
}

/**
 * 渲染“样式设置”标签内容
 */
function renderStylesTabHtml() {
    const hasCustomActive = (settings.customSymbols || []).some(s => s.enabled) ||
        (settings.customTags || []).some(t => t.enabled);

    const scopeTabs = [
        { id: 'global', label: '全局', activeDot: settings.scopes.global.enabled },
        { id: 'page', label: '页面', activeDot: settings.scopes.page.enabled },
        { id: 'body', label: '正文', activeDot: settings.scopes.body.enabled },
        { id: 'dialogue', label: '对话', activeDot: settings.dialogue.enabled },
        { id: 'custom', label: '自定义', activeDot: hasCustomActive },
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
                hint: '仅作用于聊天消息普通正文段落，已隔离正则 HTML 美化卡片（微信/状态栏等），不会污染卡片颜色。',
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
        const subSegHtml = `
            <div class="stfm-subseg">
                <button type="button" class="stfm-subseg-btn ${uiState.customSubTab === 'symbols' ? 'active' : ''}" data-custom-subtab="symbols">
                    符号包裹 (${(settings.customSymbols || []).length})
                </button>
                <button type="button" class="stfm-subseg-btn ${uiState.customSubTab === 'tags' ? 'active' : ''}" data-custom-subtab="tags">
                    标签 / 状态栏 (${(settings.customTags || []).length})
                </button>
            </div>
        `;

        if (uiState.customSubTab === 'symbols') {
            const list = settings.customSymbols || [];
            const itemsHtml = list.length === 0
                ? '<div class="stfm-hint" style="text-align:center;padding:16px 0;">还没有自定义符号规则，点击右上角新增一个吧～</div>'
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
                                    <button type="button" class="stfm-icon-btn" style="width:24px !important;height:24px !important;font-size:10px !important;" data-sym-expand="${escapeHtml(sym.id)}">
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
                ${subSegHtml}
                <div class="stfm-row" style="justify-content:space-between;margin-bottom:9px;">
                    <span class="stfm-hint" style="margin:0 !important;">自定义符号包裹（如 *示例*、【示例】）</span>
                    <button type="button" class="stfm-btn stfm-btn-primary stfm-btn-xs" id="stfm-add-sym-btn">
                        <i class="fa-solid fa-plus"></i> 新增符号
                    </button>
                </div>
                ${itemsHtml}
            `;
        } else {
            // 自定义标签 / 状态栏选择器
            const tagList = settings.customTags || [];
            const tagItemsHtml = tagList.length === 0
                ? '<div class="stfm-hint" style="text-align:center;padding:16px 0;">还没有自定义标签规则，可以添加状态栏/正则卡片的标签或类名来单独换字体～</div>'
                : tagList.map(tag => {
                    const isExpanded = uiState.expandedTagId === tag.id;
                    const badgeText = tag.selector || '未设置';
                    return `
                        <div class="stfm-sym-item" data-tag-id="${escapeHtml(tag.id)}">
                            <div class="stfm-sym-head" data-tag-expand="${escapeHtml(tag.id)}">
                                <div class="stfm-row" style="min-width:0;flex:1;">
                                    <span class="stfm-sym-badge">${escapeHtml(badgeText)}</span>
                                    <span class="stfm-sym-name">${escapeHtml(tag.name || '未命名标签')}</span>
                                </div>
                                <div class="stfm-row" data-stop-prop="1">
                                    ${renderToggleBtn(tag.enabled, `data-tag-toggle="${escapeHtml(tag.id)}"`)}
                                    <button type="button" class="stfm-icon-btn" style="width:24px !important;height:24px !important;font-size:10px !important;" data-tag-expand="${escapeHtml(tag.id)}">
                                        <i class="fa-solid ${isExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>
                                    </button>
                                </div>
                            </div>
                            ${isExpanded ? `
                                <div class="stfm-sym-body">
                                    <div class="stfm-field">
                                        <div class="stfm-field-label"><span>规则名称</span></div>
                                        <input type="text" class="stfm-input" data-tag-meta="${escapeHtml(tag.id)}:name" value="${escapeHtml(tag.name)}" placeholder="如：状态栏字体 / 微信卡片">
                                    </div>
                                    <div class="stfm-field">
                                        <div class="stfm-field-label"><span>HTML 标签或 CSS 选择器</span></div>
                                        <input type="text" class="stfm-input" data-tag-meta="${escapeHtml(tag.id)}:selector" value="${escapeHtml(tag.selector)}" placeholder="如 status、details、.status-card、#bar">
                                    </div>
                                    <button type="button" class="stfm-chip ${tag.includeChildren !== false ? 'is-on' : ''}" data-tag-children="${escapeHtml(tag.id)}" style="width:100% !important;margin-bottom:10px !important;">
                                        <span>同时作用于该标签内部的所有子元素文字</span>
                                        <span class="stfm-chip-check">${tag.includeChildren !== false ? '<i class="fa-solid fa-check"></i>' : ''}</span>
                                    </button>
                                    ${buildStyleFieldsHtml(tag, `tag.${tag.id}`)}
                                    <div class="stfm-row" style="justify-content:flex-end;margin-top:11px;">
                                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-tag-delete="${escapeHtml(tag.id)}">
                                            <i class="fa-solid fa-trash"></i> 删除规则
                                        </button>
                                    </div>
                                </div>
                            ` : ''}
                        </div>
                    `;
                }).join('');

            contentHtml = `
                ${subSegHtml}
                <div class="stfm-row" style="justify-content:space-between;margin-bottom:9px;">
                    <span class="stfm-hint" style="margin:0 !important;">给指定标签/状态栏/正则卡片单独换字体或调样式</span>
                    <button type="button" class="stfm-btn stfm-btn-primary stfm-btn-xs" id="stfm-add-tag-btn">
                        <i class="fa-solid fa-plus"></i> 新增标签
                    </button>
                </div>
                ${tagItemsHtml}
            `;
        }
    }

    return `
        <div class="stfm-scope-tabs">${tabsHtml}</div>
        ${contentHtml}
    `;
}

/**
 * 渲染单个字体卡片（去掉多余开关，保留重命名 + 防手滑删除确认）
 */
function renderFontCardHtml(f, kind) {
    const isRenaming = uiState.renamingFontId === f.id;
    const isConfirmingDel = uiState.confirmDeleteFontId === f.id;
    const badgeLabel = kind === 'local' ? '本地' : (f.type === 'font' ? '直链' : 'CSS');
    const metaLine = kind === 'local'
        ? `${escapeHtml(f.fileName)} · ${formatFileSize(f.size)}`
        : `font-family: ${escapeHtml(f.fontFamily)}`;

    return `
        <div class="stfm-font-item">
            <div class="stfm-font-top">
                <div class="stfm-row" style="min-width:0;flex:1;">
                    <span class="stfm-font-badge">${badgeLabel}</span>
                    <span class="stfm-font-name">${escapeHtml(f.name || f.fontFamily)}</span>
                </div>
                <div class="stfm-row">
                    <button type="button" class="stfm-icon-btn" style="width:26px !important;height:26px !important;" data-font-rename-open="${escapeHtml(f.id)}" title="修改字体名字">
                        <i class="fa-solid fa-pen"></i>
                    </button>
                    <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-font-del-ask="${escapeHtml(f.id)}" title="删除字体">
                        <i class="fa-solid fa-trash"></i>
                    </button>
                </div>
            </div>

            ${isRenaming ? `
                <div class="stfm-rename-box">
                    <div class="stfm-field" style="margin-bottom:0;">
                        <div class="stfm-field-label"><span>显示名称</span></div>
                        <input type="text" class="stfm-input" data-rename-name="${escapeHtml(f.id)}" value="${escapeHtml(f.name || f.fontFamily)}" placeholder="输入自定义好记的名字">
                    </div>
                    ${kind === 'css' ? `
                        <div class="stfm-field" style="margin-bottom:0;">
                            <div class="stfm-field-label"><span>font-family（CSS 字体族名）</span></div>
                            <input type="text" class="stfm-input" data-rename-family="${escapeHtml(f.id)}" value="${escapeHtml(f.fontFamily)}" placeholder="如 Noto Serif CJK">
                        </div>
                    ` : ''}
                    <div class="stfm-row" style="justify-content:flex-end;">
                        <button type="button" class="stfm-btn stfm-btn-xs" data-font-rename-cancel="1">取消</button>
                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-primary" data-font-rename-save="${kind}:${escapeHtml(f.id)}">保存名称</button>
                    </div>
                </div>
            ` : ''}

            ${isConfirmingDel ? `
                <div class="stfm-confirm-bar">
                    <span>确定删除「${escapeHtml(f.name || f.fontFamily)}」吗？</span>
                    <div class="stfm-row">
                        <button type="button" class="stfm-btn stfm-btn-xs" data-font-del-cancel="1">取消</button>
                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-font-del-confirm="${kind}:${escapeHtml(f.id)}">确认删除</button>
                    </div>
                </div>
            ` : ''}

            <div class="stfm-font-meta">${metaLine}</div>
            <div class="stfm-font-preview" style="font-family: '${escapeHtml(f.fontFamily)}', sans-serif !important;">
                春风拂面，文字如诗 AaBb 12345
            </div>
        </div>
    `;
}

/**
 * 渲染“字体库”标签内容（顶部双快捷操作 + 折叠导入区 + 置顶已导入字体列表）
 */
function renderFontsTabHtml() {
    const localList = settings.localFontsMeta || [];
    const cssList = settings.cssFonts || [];
    const totalCount = localList.length + cssList.length;

    const allCardsHtml = [
        ...localList.map(f => renderFontCardHtml(f, 'local')),
        ...cssList.map(f => renderFontCardHtml(f, 'css')),
    ].join('');

    const importLocalDrawer = uiState.fontAddDrawer === 'local' ? `
        <div class="stfm-card">
            <div class="stfm-upload-box" id="stfm-upload-box">
                <i class="fa-solid fa-cloud-arrow-up" style="font-size:20px;margin-bottom:6px;display:block;color:var(--stfm-accent);"></i>
                <div>点击选择或拖拽字体文件到此处</div>
                <div class="stfm-hint" style="margin:4px 0 0 0 !important;">支持 .ttf / .otf / .woff / .woff2（IndexedDB 离线存储，零卡顿）</div>
            </div>
        </div>
    ` : '';

    const importCssDrawer = uiState.fontAddDrawer === 'css' ? `
        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-link"></i> 导入 CSS 代码 / 链接</span>
                <button type="button" class="stfm-btn stfm-btn-xs" id="stfm-detect-family-btn">智能识别</button>
            </div>
            <div class="stfm-field">
                <textarea class="stfm-textarea" id="stfm-css-url" placeholder='直接粘贴整段 @import CSS 代码或链接，例如：
@import url("https://fontsapi.zeoseven.com/285/main/result.css");
body { font-family: "Noto Serif CJK"; }'></textarea>
            </div>
            <div class="stfm-row" style="margin-bottom:10px;">
                <div class="stfm-field" style="flex:1;margin-bottom:0;">
                    <div class="stfm-field-label"><span>显示名称（可选）</span></div>
                    <input type="text" class="stfm-input" id="stfm-css-name" placeholder="留空则用字体族名">
                </div>
                <div class="stfm-field" style="flex:1;margin-bottom:0;">
                    <div class="stfm-field-label"><span>font-family</span></div>
                    <input type="text" class="stfm-input" id="stfm-css-family" placeholder="自动识别或手动填">
                </div>
            </div>
            <button type="button" class="stfm-btn stfm-btn-primary" id="stfm-add-css-btn" style="width:100% !important;">
                <i class="fa-solid fa-plus"></i> 确认导入
            </button>
        </div>
    ` : '';

    return `
        <div class="stfm-font-actions">
            <button type="button" class="stfm-font-action-btn ${uiState.fontAddDrawer === 'local' ? 'is-active' : ''}" id="stfm-toggle-local-drawer">
                <i class="fa-solid fa-file-arrow-up"></i> 上传本地字体
            </button>
            <button type="button" class="stfm-font-action-btn ${uiState.fontAddDrawer === 'css' ? 'is-active' : ''}" id="stfm-toggle-css-drawer">
                <i class="fa-solid fa-link"></i> 导入 CSS / 链接
            </button>
            <input type="file" id="stfm-file-input" accept=".ttf,.otf,.woff,.woff2" multiple style="display:none !important;">
        </div>

        ${importLocalDrawer}
        ${importCssDrawer}

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-bookmark"></i> 我的字体 (${totalCount})</span>
            </div>
            ${totalCount === 0
                ? '<div class="stfm-hint" style="margin-bottom:0 !important;">还没有导入字体，点击上方按钮上传本地字体或粘贴 CSS 代码即可使用～</div>'
                : allCardsHtml}
        </div>
    `;
}

/**
 * 根据绑定前缀获取对应的样式对象引用
 */
function resolveStyleTarget(prefix) {
    if (prefix.startsWith('scope.')) {
        return settings.scopes[prefix.slice('scope.'.length)] || null;
    }
    if (prefix === 'dialogue') {
        return settings.dialogue;
    }
    if (prefix.startsWith('sym.')) {
        const id = prefix.slice('sym.'.length);
        return (settings.customSymbols || []).find(s => s.id === id) || null;
    }
    if (prefix.startsWith('tag.')) {
        const id = prefix.slice('tag.'.length);
        return (settings.customTags || []).find(t => t.id === id) || null;
    }
    return null;
}

function closeAllDropdowns(exceptEl = null) {
    document.querySelectorAll('#stfm-panel .stfm-dd.is-open').forEach(dd => {
        if (dd !== exceptEl) dd.classList.remove('is-open');
    });
}

/**
 * 获取当前酒馆正在使用的 UI 主题名（优先读上下文，其次读 #themes 选择框）
 */
function getCurrentSTThemeName() {
    const ctx = getContextSafe();
    const fromCtx = ctx?.powerUserSettings?.theme;
    if (typeof fromCtx === 'string' && fromCtx.trim()) {
        return fromCtx.trim();
    }
    const sel = document.getElementById('themes');
    if (sel && sel.value) {
        return String(sel.value).trim();
    }
    return '默认主题';
}

/**
 * 获取绑定到某个预设的所有酒馆主题名列表
 */
function getThemesBoundToPreset(presetId) {
    const bindings = settings.themeBindings || {};
    return Object.entries(bindings)
        .filter(([, pid]) => pid === presetId)
        .map(([themeName]) => themeName);
}

/**
 * 应用某个预设方案（零卡顿切换 + 按需加载该方案用到的本地字体）
 */
async function applyPresetById(presetId, { silent = false } = {}) {
    const preset = (settings.presets || []).find(p => p.id === presetId);
    if (!preset || !preset.data) return false;

    applyStyleSnapshot(settings, preset.data);
    settings.activePresetId = preset.id;
    await syncUsedFontsOnly(settings);
    refreshStylesAndSymbols(false);
    scheduleSave();

    if (uiState.panelOpen) {
        renderPanelBody();
    }
    if (!silent) {
        showToast(`已切换方案：${preset.name}`);
    }
    return true;
}

/**
 * 检查酒馆主题是否切换；若已绑定方案则自动切换
 */
async function handleSTThemeChanged(forceApply = false) {
    const curTheme = getCurrentSTThemeName();
    if (!forceApply && curTheme === lastDetectedSTTheme) return;
    lastDetectedSTTheme = curTheme;

    if (!settings.autoSwitchByTheme) {
        if (uiState.panelOpen && uiState.mainTab === 'presets') renderPanelBody();
        return;
    }

    const boundPresetId = settings.themeBindings?.[curTheme];
    if (boundPresetId) {
        const applied = await applyPresetById(boundPresetId, { silent: forceApply });
        if (applied && !forceApply) {
            const p = (settings.presets || []).find(item => item.id === boundPresetId);
            showToast(`已随主题「${curTheme}」切换方案：${p?.name || ''}`);
        }
    } else if (uiState.panelOpen && uiState.mainTab === 'presets') {
        renderPanelBody();
    }
}

function scheduleThemeCheck() {
    if (themeCheckTimer) clearTimeout(themeCheckTimer);
    themeCheckTimer = setTimeout(() => {
        themeCheckTimer = null;
        handleSTThemeChanged(false);
    }, 180);
}

/**
 * 渲染“主题方案”标签内容
 */
function renderPresetsTabHtml() {
    const curTheme = getCurrentSTThemeName();
    const boundPresetId = settings.themeBindings?.[curTheme] || null;
    const boundPreset = (settings.presets || []).find(p => p.id === boundPresetId) || null;
    const presets = settings.presets || [];

    const presetsHtml = presets.length === 0
        ? '<div class="stfm-hint" style="margin-bottom:0 !important;">还没有保存方案。调好当前颜色和字体后，点上方「一键保存并绑定当前主题」，以后换酒馆主题会自动跟着切换～</div>'
        : presets.map(p => {
            const isActive = settings.activePresetId === p.id;
            const boundThemes = getThemesBoundToPreset(p.id);
            const isBoundToCurrent = boundPresetId === p.id;
            const isRenaming = uiState.renamingPresetId === p.id;
            const isConfirmDel = uiState.confirmDeletePresetId === p.id;

            const tagsHtml = boundThemes.length > 0
                ? `<div class="stfm-preset-tags">${boundThemes.map(t => `<span class="stfm-bind-pill"><i class="fa-solid fa-thumbtack"></i> ${escapeHtml(t)}</span>`).join('')}</div>`
                : '';

            return `
                <div class="stfm-preset-item ${isActive ? 'is-active' : ''}">
                    <div class="stfm-font-top">
                        <div class="stfm-row" style="min-width:0;flex:1;">
                            <span class="stfm-font-name">${escapeHtml(p.name)}</span>
                            ${isActive ? '<span class="stfm-font-badge">使用中</span>' : ''}
                        </div>
                        <div class="stfm-row">
                            <button type="button" class="stfm-icon-btn" style="width:26px !important;height:26px !important;" data-preset-rename-open="${escapeHtml(p.id)}" title="重命名方案">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                            <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-preset-del-ask="${escapeHtml(p.id)}" title="删除方案">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>

                    ${tagsHtml}

                    ${isRenaming ? `
                        <div class="stfm-rename-box">
                            <input type="text" class="stfm-input" data-preset-rename-input="${escapeHtml(p.id)}" value="${escapeHtml(p.name)}" placeholder="输入新方案名称">
                            <div class="stfm-row" style="justify-content:flex-end;">
                                <button type="button" class="stfm-btn stfm-btn-xs" data-preset-rename-cancel="1">取消</button>
                                <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-primary" data-preset-rename-save="${escapeHtml(p.id)}">保存</button>
                            </div>
                        </div>
                    ` : ''}

                    ${isConfirmDel ? `
                        <div class="stfm-confirm-bar">
                            <span>确定删除方案「${escapeHtml(p.name)}」吗？</span>
                            <div class="stfm-row">
                                <button type="button" class="stfm-btn stfm-btn-xs" data-preset-del-cancel="1">取消</button>
                                <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-danger" data-preset-del-confirm="${escapeHtml(p.id)}">确认删除</button>
                            </div>
                        </div>
                    ` : ''}

                    <div class="stfm-preset-actions">
                        <button type="button" class="stfm-btn stfm-btn-xs stfm-btn-primary" data-preset-apply="${escapeHtml(p.id)}">
                            <i class="fa-solid fa-check"></i> 应用
                        </button>
                        <button type="button" class="stfm-btn stfm-btn-xs" data-preset-overwrite="${escapeHtml(p.id)}" title="把当前正在用的样式覆盖保存到该方案">
                            <i class="fa-solid fa-floppy-disk"></i> 更新保存
                        </button>
                        <button type="button" class="stfm-btn stfm-btn-xs" data-preset-bind-theme="${escapeHtml(p.id)}">
                            <i class="fa-solid fa-thumbtack"></i> ${isBoundToCurrent ? '解绑当前主题' : '绑定当前主题'}
                        </button>
                    </div>
                </div>
            `;
        }).join('');

    return `
        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-palette"></i> 酒馆主题自动联动</span>
                ${renderToggleBtn(settings.autoSwitchByTheme, 'id="stfm-auto-theme-toggle"', '自动切换')}
            </div>
            <div class="stfm-theme-banner">
                <div style="min-width:0;flex:1;">
                    <div class="stfm-font-meta">当前酒馆主题</div>
                    <div class="stfm-theme-name">${escapeHtml(curTheme)}</div>
                </div>
                <div style="text-align:right;">
                    <div class="stfm-font-meta">已绑定方案</div>
                    <div style="font-size:12px;font-weight:600;color:var(--stfm-text);">${boundPreset ? escapeHtml(boundPreset.name) : '未绑定'}</div>
                </div>
            </div>
            <button type="button" class="stfm-btn stfm-btn-primary" id="stfm-quick-save-bind-btn" style="width:100% !important;">
                <i class="fa-solid fa-thumbtack"></i> 一键保存当前样式并绑定到「${escapeHtml(curTheme)}」
            </button>
        </div>

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-folder-plus"></i> 另存为新方案</span>
            </div>
            <div class="stfm-row">
                <input type="text" class="stfm-input" id="stfm-new-preset-name" placeholder="如：浅色纸感配色 / 夜间阅读">
                <button type="button" class="stfm-btn stfm-btn-primary" id="stfm-save-new-preset-btn" style="flex-shrink:0 !important;">保存</button>
            </div>
        </div>

        <div class="stfm-card">
            <div class="stfm-card-header">
                <span class="stfm-card-title"><i class="fa-solid fa-layer-group"></i> 我的预设方案 (${presets.length})</span>
            </div>
            ${presetsHtml}
        </div>
    `;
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
    } else if (uiState.mainTab === 'fonts') {
        // 打开字体库时再按需加载所有本地字体用于预览
        loadAllLocalFonts(settings);
        bodyEl.innerHTML = renderFontsTabHtml();
    } else {
        bodyEl.innerHTML = renderPresetsTabHtml();
    }

    bodyEl.scrollTop = prevScroll;
    bindPanelBodyEvents(bodyEl);
}

/**
 * 统一更新某项样式属性
 */
function applyFieldUpdate(prefix, field, newVal) {
    const target = resolveStyleTarget(prefix);
    if (!target) return;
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
}

/**
 * 绑定内容区交互事件
 */
function bindPanelBodyEvents(bodyEl) {
    bodyEl.querySelectorAll('[data-stop-prop]').forEach(el => {
        el.addEventListener('click', (e) => e.stopPropagation());
    });

    // 自绘美化下拉框展开/收起
    bodyEl.querySelectorAll('[data-dd-trigger]').forEach(trigger => {
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            const dd = trigger.closest('[data-dd-root]');
            if (!dd) return;
            const willOpen = !dd.classList.contains('is-open');
            closeAllDropdowns(dd);
            dd.classList.toggle('is-open', willOpen);
            if (willOpen) {
                loadAllLocalFonts(settings);
            }
        });
    });

    // 自绘美化下拉框选中项
    bodyEl.querySelectorAll('[data-dd-select]').forEach(opt => {
        opt.addEventListener('click', (e) => {
            e.stopPropagation();
            const [prefix, field] = opt.dataset.ddSelect.split(':');
            const val = opt.dataset.ddValue ?? '';
            applyFieldUpdate(prefix, field, val);
            closeAllDropdowns();
            renderPanelBody();
        });
    });

    // 滑块 +/- 0.5 精准微调按钮
    bodyEl.querySelectorAll('[data-step-bind]').forEach(btn => {
        btn.addEventListener('click', () => {
            const [prefix, field, deltaStr] = btn.dataset.stepBind.split(':');
            const delta = parseFloat(deltaStr);
            const target = resolveStyleTarget(prefix);
            if (!target) return;

            const isSize = field === 'fontSize';
            const parsed = parseNumericWithUnit(target[field], isSize ? 16 : 0, 'px');
            const minVal = isSize ? 8 : -4;
            const maxVal = isSize ? 48 : 16;
            const nextNum = Math.min(maxVal, Math.max(minVal, parsed.num + delta));
            const formatted = `${formatStepNumber(nextNum)}${parsed.unit}`;

            applyFieldUpdate(prefix, field, formatted);

            // 同步滑块与输入框显示（不整页重绘，手感丝滑）
            const textEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:text"]`);
            const rangeEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:range"]`);
            if (textEl) textEl.value = formatted;
            if (rangeEl) rangeEl.value = String(nextNum);
        });
    });

    // 子标签切换
    bodyEl.querySelectorAll('[data-scope-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.scopeTab = btn.dataset.scopeTab;
            renderPanelBody();
        });
    });

    // 自定义子切换（符号包裹 / 标签状态栏）
    bodyEl.querySelectorAll('[data-custom-subtab]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.customSubTab = btn.dataset.customSubtab;
            renderPanelBody();
        });
    });

    // 全局/页面/正文/对话 启用开关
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

    // 颜色文本输入 / 字号 / 字距 输入与滑块绑定
    bodyEl.querySelectorAll('[data-cp-toggle]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const prefix = btn.dataset.cpToggle;
            uiState.openColorPrefix = uiState.openColorPrefix === prefix ? null : prefix;
            renderPanelBody();
        });
    });

    // 绑定已展开的自定义调色盘拖拽事件
    bodyEl.querySelectorAll('[data-cp-panel]').forEach(cpEl => {
        const prefix = cpEl.dataset.cpPanel;
        bindColorPickerEvents(cpEl, (formattedColor) => {
            const textEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:color:text"]`);
            const previewEl = bodyEl.querySelector(`[data-cp-preview="${CSS.escape(prefix)}"]`);
            if (textEl) textEl.value = formattedColor;
            if (previewEl) previewEl.style.setProperty('background', formattedColor, 'important');
            applyFieldUpdate(prefix, 'color', formattedColor);
        });
    });

    bodyEl.querySelectorAll('[data-style-bind]').forEach(input => {
        const [prefix, field, subType] = input.dataset.styleBind.split(':');

        if (field === 'color' && subType === 'text') {
            input.addEventListener('input', () => {
                const val = input.value.trim();
                const previewEl = bodyEl.querySelector(`[data-cp-preview="${CSS.escape(prefix)}"]`);
                if (previewEl) previewEl.style.setProperty('background', val || 'transparent', 'important');
                applyFieldUpdate(prefix, field, val);
            });
        } else if ((field === 'fontSize' || field === 'letterSpacing') && subType === 'range') {
            input.addEventListener('input', () => {
                const formatted = `${input.value}px`;
                const textEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:text"]`);
                if (textEl) textEl.value = formatted;
                applyFieldUpdate(prefix, field, formatted);
            });
        } else if ((field === 'fontSize' || field === 'letterSpacing') && subType === 'text') {
            input.addEventListener('input', () => {
                const val = input.value.trim();
                const rangeEl = bodyEl.querySelector(`[data-style-bind="${CSS.escape(prefix)}:${field}:range"]`);
                const parsed = parseNumericWithUnit(val, null, 'px');
                if (rangeEl && parsed.num !== null) {
                    rangeEl.value = String(parsed.num);
                }
                applyFieldUpdate(prefix, field, val);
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

    // ================= 自定义符号 =================
    bodyEl.querySelector('#stfm-add-sym-btn')?.addEventListener('click', () => {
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

    bodyEl.querySelectorAll('[data-sym-expand]').forEach(el => {
        el.addEventListener('click', () => {
            const id = el.dataset.symExpand;
            uiState.expandedSymbolId = uiState.expandedSymbolId === id ? null : id;
            renderPanelBody();
        });
    });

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

    // ================= 自定义标签 / 状态栏 =================
    bodyEl.querySelector('#stfm-add-tag-btn')?.addEventListener('click', () => {
        const newTag = {
            id: genId('tag'),
            name: '状态栏 / 自定义标签',
            selector: 'status',
            includeChildren: true,
            ...createEmptyStyle({ enabled: true }),
        };
        settings.customTags.push(newTag);
        uiState.expandedTagId = newTag.id;
        scheduleStyleRefresh();
        scheduleSave();
        renderPanelBody();
    });

    bodyEl.querySelectorAll('[data-tag-expand]').forEach(el => {
        el.addEventListener('click', () => {
            const id = el.dataset.tagExpand;
            uiState.expandedTagId = uiState.expandedTagId === id ? null : id;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-tag-toggle]').forEach(btn => {
        btn.addEventListener('click', () => {
            const tag = (settings.customTags || []).find(t => t.id === btn.dataset.tagToggle);
            if (tag) {
                tag.enabled = !tag.enabled;
                scheduleStyleRefresh();
                scheduleSave();
                renderPanelBody();
            }
        });
    });

    bodyEl.querySelectorAll('[data-tag-meta]').forEach(input => {
        const [id, key] = input.dataset.tagMeta.split(':');
        const tag = (settings.customTags || []).find(t => t.id === id);
        if (!tag) return;
        input.addEventListener('change', () => {
            tag[key] = input.value;
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-tag-children]').forEach(btn => {
        btn.addEventListener('click', () => {
            const tag = (settings.customTags || []).find(t => t.id === btn.dataset.tagChildren);
            if (tag) {
                tag.includeChildren = tag.includeChildren === false;
                scheduleStyleRefresh();
                scheduleSave();
                renderPanelBody();
            }
        });
    });

    bodyEl.querySelectorAll('[data-tag-delete]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.tagDelete;
            settings.customTags = (settings.customTags || []).filter(t => t.id !== id);
            if (uiState.expandedTagId === id) uiState.expandedTagId = null;
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
            showToast('已删除标签规则');
        });
    });

    // ================= 字体库：顶部双快捷入口 & 上传本地字体 =================
    const fileInput = bodyEl.querySelector('#stfm-file-input');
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
            uiState.fontAddDrawer = null;
            scheduleSave();
            renderPanelBody();
            showToast(`成功导入 ${successCount} 个本地字体`);
        }
    };

    bodyEl.querySelector('#stfm-toggle-local-drawer')?.addEventListener('click', () => {
        // 移动端直接调起文件选择，桌面端也可展开拖拽区
        if (window.innerWidth <= 520 && fileInput) {
            fileInput.click();
            return;
        }
        uiState.fontAddDrawer = uiState.fontAddDrawer === 'local' ? null : 'local';
        renderPanelBody();
    });

    bodyEl.querySelector('#stfm-toggle-css-drawer')?.addEventListener('click', () => {
        uiState.fontAddDrawer = uiState.fontAddDrawer === 'css' ? null : 'css';
        renderPanelBody();
    });

    if (fileInput) {
        fileInput.addEventListener('change', () => {
            handleFiles(fileInput.files);
            fileInput.value = '';
        });
    }

    const uploadBox = bodyEl.querySelector('#stfm-upload-box');
    if (uploadBox && fileInput) {
        uploadBox.addEventListener('click', () => fileInput.click());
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

    // ================= 字体库：智能解析 CSS 代码块或链接 =================
    const detectBtn = bodyEl.querySelector('#stfm-detect-family-btn');
    const urlInput = bodyEl.querySelector('#stfm-css-url');
    const nameInput = bodyEl.querySelector('#stfm-css-name');
    const familyInput = bodyEl.querySelector('#stfm-css-family');

    // 粘贴完整 CSS 时自动实时预填 font-family，免手动点识别
    if (urlInput && familyInput) {
        urlInput.addEventListener('input', () => {
            const parsed = parseCssFontInput(urlInput.value);
            if (parsed.fontFamily && !familyInput.value.trim()) {
                familyInput.value = parsed.fontFamily;
            }
        });
    }

    if (detectBtn && urlInput && familyInput) {
        detectBtn.addEventListener('click', async () => {
            const raw = urlInput.value.trim();
            if (!raw) {
                showToast('请先粘贴 CSS 代码或链接');
                return;
            }
            detectBtn.textContent = '识别中...';
            const res = await detectFontFamilyFromUrl(raw);
            detectBtn.textContent = '智能识别';
            if (res.fontFamily) {
                familyInput.value = res.fontFamily;
                showToast(`识别成功：${res.fontFamily}`);
            } else if (res.url) {
                showToast('已提取链接，请手动填写 font-family');
            } else {
                showToast('未识别到有效链接，请检查输入');
            }
        });
    }

    const addCssBtn = bodyEl.querySelector('#stfm-add-css-btn');
    if (addCssBtn && urlInput && familyInput) {
        addCssBtn.addEventListener('click', async () => {
            const raw = urlInput.value.trim();
            if (!raw) {
                showToast('请粘贴 CSS 代码或字体链接');
                return;
            }
            const parsed = parseCssFontInput(raw);
            let finalUrl = parsed.url;
            let family = familyInput.value.trim() || parsed.fontFamily;

            if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
                showToast('未找到有效的 http(s) 链接');
                return;
            }
            if (!family) {
                const detected = await detectFontFamilyFromUrl(raw);
                family = detected.fontFamily;
            }
            if (!family) {
                showToast('请填写 font-family 字体族名称');
                return;
            }

            const displayName = (nameInput?.value || '').trim() || family;
            const item = {
                id: genId('cssfont'),
                name: displayName,
                fontFamily: family,
                url: finalUrl,
                type: isDirectFontUrl(finalUrl) ? 'font' : 'css',
                enabled: true,
            };
            settings.cssFonts.push(item);
            await loadCssOrRemoteFont(item);
            uiState.fontAddDrawer = null;
            scheduleSave();
            renderPanelBody();
            showToast(`已导入网络字体：${displayName}`);
        });
    }

    // 本地 & CSS 字体开关
    bodyEl.querySelectorAll('[data-local-font-toggle]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const meta = (settings.localFontsMeta || []).find(f => f.id === btn.dataset.localFontToggle);
            if (!meta) return;
            meta.enabled = !meta.enabled;
            if (meta.enabled) await loadLocalFont(meta);
            else unloadLocalFont(meta.id);
            scheduleSave();
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-css-font-toggle]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const item = (settings.cssFonts || []).find(f => f.id === btn.dataset.cssFontToggle);
            if (!item) return;
            item.enabled = !item.enabled;
            if (item.enabled) await loadCssOrRemoteFont(item);
            else unloadCssOrRemoteFont(item.id);
            scheduleSave();
            renderPanelBody();
        });
    });

    // ================= 字体重命名 =================
    bodyEl.querySelectorAll('[data-font-rename-open]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.fontRenameOpen;
            uiState.renamingFontId = uiState.renamingFontId === id ? null : id;
            uiState.confirmDeleteFontId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-font-rename-cancel]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.renamingFontId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-font-rename-save]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const [kind, id] = btn.dataset.fontRenameSave.split(':');
            const newName = (bodyEl.querySelector(`[data-rename-name="${CSS.escape(id)}"]`)?.value || '').trim();
            if (!newName) {
                showToast('字体名字不能为空');
                return;
            }
            if (kind === 'local') {
                const meta = (settings.localFontsMeta || []).find(f => f.id === id);
                if (meta) meta.name = newName;
            } else {
                const item = (settings.cssFonts || []).find(f => f.id === id);
                if (item) {
                    const newFamily = (bodyEl.querySelector(`[data-rename-family="${CSS.escape(id)}"]`)?.value || '').trim();
                    item.name = newName;
                    if (newFamily && newFamily !== item.fontFamily) {
                        unloadCssOrRemoteFont(item.id);
                        item.fontFamily = newFamily;
                        if (item.enabled) await loadCssOrRemoteFont(item);
                    }
                }
            }
            uiState.renamingFontId = null;
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
            showToast('字体名称已更新');
        });
    });

    // ================= 删除字体二次确认（防手滑） =================
    bodyEl.querySelectorAll('[data-font-del-ask]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.fontDelAsk;
            uiState.confirmDeleteFontId = uiState.confirmDeleteFontId === id ? null : id;
            uiState.renamingFontId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-font-del-cancel]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.confirmDeleteFontId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-font-del-confirm]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const [kind, id] = btn.dataset.fontDelConfirm.split(':');
            if (kind === 'local') {
                await deleteLocalFontFromDB(id);
                settings.localFontsMeta = (settings.localFontsMeta || []).filter(f => f.id !== id);
            } else {
                unloadCssOrRemoteFont(id);
                settings.cssFonts = (settings.cssFonts || []).filter(f => f.id !== id);
            }
            uiState.confirmDeleteFontId = null;
            scheduleStyleRefresh();
            scheduleSave();
            renderPanelBody();
            showToast('已删除该字体');
        });
    });

    // ================= 主题方案与绑定 =================
    bodyEl.querySelector('#stfm-auto-theme-toggle')?.addEventListener('click', () => {
        settings.autoSwitchByTheme = !settings.autoSwitchByTheme;
        scheduleSave();
        renderPanelBody();
    });

    // 一键保存当前样式并绑定到当前酒馆主题
    bodyEl.querySelector('#stfm-quick-save-bind-btn')?.addEventListener('click', () => {
        const curTheme = getCurrentSTThemeName();
        const snapshot = extractStyleSnapshot(settings);
        const existingId = settings.themeBindings?.[curTheme];
        const existing = (settings.presets || []).find(p => p.id === existingId);

        if (existing) {
            existing.data = snapshot;
            existing.updatedAt = Date.now();
            settings.activePresetId = existing.id;
            showToast(`已更新并保持绑定「${curTheme}」`);
        } else {
            const newPreset = {
                id: genId('preset'),
                name: `${curTheme} 方案`,
                updatedAt: Date.now(),
                data: snapshot,
            };
            settings.presets.push(newPreset);
            settings.themeBindings[curTheme] = newPreset.id;
            settings.activePresetId = newPreset.id;
            showToast(`已保存并绑定到主题「${curTheme}」`);
        }
        scheduleSave();
        renderPanelBody();
    });

    // 另存为新方案
    bodyEl.querySelector('#stfm-save-new-preset-btn')?.addEventListener('click', () => {
        const input = bodyEl.querySelector('#stfm-new-preset-name');
        const name = (input?.value || '').trim();
        if (!name) {
            showToast('请先输入方案名称');
            return;
        }
        const newPreset = {
            id: genId('preset'),
            name,
            updatedAt: Date.now(),
            data: extractStyleSnapshot(settings),
        };
        settings.presets.push(newPreset);
        settings.activePresetId = newPreset.id;
        scheduleSave();
        renderPanelBody();
        showToast(`已保存新方案：${name}`);
    });

    // 应用方案
    bodyEl.querySelectorAll('[data-preset-apply]').forEach(btn => {
        btn.addEventListener('click', () => {
            applyPresetById(btn.dataset.presetApply, { silent: false });
        });
    });

    // 更新覆盖方案
    bodyEl.querySelectorAll('[data-preset-overwrite]').forEach(btn => {
        btn.addEventListener('click', () => {
            const p = (settings.presets || []).find(item => item.id === btn.dataset.presetOverwrite);
            if (!p) return;
            p.data = extractStyleSnapshot(settings);
            p.updatedAt = Date.now();
            settings.activePresetId = p.id;
            scheduleSave();
            renderPanelBody();
            showToast(`已将当前样式更新到「${p.name}」`);
        });
    });

    // 绑定/解绑当前酒馆主题
    bodyEl.querySelectorAll('[data-preset-bind-theme]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.presetBindTheme;
            const curTheme = getCurrentSTThemeName();
            if (settings.themeBindings[curTheme] === id) {
                delete settings.themeBindings[curTheme];
                showToast(`已解绑主题「${curTheme}」`);
            } else {
                settings.themeBindings[curTheme] = id;
                showToast(`已绑定到主题「${curTheme}」`);
            }
            scheduleSave();
            renderPanelBody();
        });
    });

    // 重命名方案
    bodyEl.querySelectorAll('[data-preset-rename-open]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.presetRenameOpen;
            uiState.renamingPresetId = uiState.renamingPresetId === id ? null : id;
            uiState.confirmDeletePresetId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-preset-rename-cancel]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.renamingPresetId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-preset-rename-save]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.presetRenameSave;
            const newName = (bodyEl.querySelector(`[data-preset-rename-input="${CSS.escape(id)}"]`)?.value || '').trim();
            if (!newName) {
                showToast('方案名称不能为空');
                return;
            }
            const p = (settings.presets || []).find(item => item.id === id);
            if (p) p.name = newName;
            uiState.renamingPresetId = null;
            scheduleSave();
            renderPanelBody();
            showToast('方案名称已修改');
        });
    });

    // 删除方案二次确认
    bodyEl.querySelectorAll('[data-preset-del-ask]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.presetDelAsk;
            uiState.confirmDeletePresetId = uiState.confirmDeletePresetId === id ? null : id;
            uiState.renamingPresetId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-preset-del-cancel]').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.confirmDeletePresetId = null;
            renderPanelBody();
        });
    });

    bodyEl.querySelectorAll('[data-preset-del-confirm]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.presetDelConfirm;
            settings.presets = (settings.presets || []).filter(p => p.id !== id);
            for (const [themeName, pid] of Object.entries(settings.themeBindings || {})) {
                if (pid === id) delete settings.themeBindings[themeName];
            }
            if (settings.activePresetId === id) settings.activePresetId = null;
            uiState.confirmDeletePresetId = null;
            scheduleSave();
            renderPanelBody();
            showToast('已删除方案');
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
        themeBtn.title = t === 'dark' ? '切换浅色奶油面板' : '切换深色暖炭面板';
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
                <i class="fa-solid fa-sliders"></i> 样式
            </button>
            <button type="button" class="stfm-main-tab" data-main-tab="fonts">
                <i class="fa-solid fa-book-bookmark"></i> 字体库
            </button>
            <button type="button" class="stfm-main-tab" data-main-tab="presets">
                <i class="fa-solid fa-palette"></i> 主题方案
            </button>
        </div>

        <div class="stfm-body" id="stfm-panel-body"></div>
    `;

    document.body.appendChild(panel);

    // 点击面板空白处自动关闭已打开的美化下拉菜单
    panel.addEventListener('click', () => closeAllDropdowns());

    // 最小化小胶囊
    const miniBtn = document.createElement('button');
    miniBtn.id = 'stfm-mini-btn';
    miniBtn.type = 'button';
    miniBtn.className = 'stfm-hidden';
    miniBtn.setAttribute('data-stfm-theme', initTheme);
    miniBtn.innerHTML = '<i class="fa-solid fa-font"></i><span>字体</span>';
    document.body.appendChild(miniBtn);

    panel.querySelector('#stfm-header-actions')?.addEventListener('click', (e) => e.stopPropagation());

    panel.querySelectorAll('.stfm-main-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            uiState.mainTab = btn.dataset.mainTab;
            renderPanelBody();
        });
    });

    const masterToggle = panel.querySelector('#stfm-master-toggle');
    masterToggle.addEventListener('click', () => {
        settings.enabled = !settings.enabled;
        masterToggle.classList.toggle('is-on', settings.enabled);
        masterToggle.setAttribute('aria-checked', settings.enabled ? 'true' : 'false');
        refreshStylesAndSymbols(false);
        scheduleSave();
        syncDrawerToggle();
    });

    const themeBtn = panel.querySelector('#stfm-theme-btn');
    themeBtn.addEventListener('click', () => {
        settings.panel.theme = settings.panel.theme === 'dark' ? 'light' : 'dark';
        applyPanelTheme(settings.panel.theme);
        scheduleSave();
    });

    const opacitySlider = panel.querySelector('#stfm-opacity-slider');
    const opacityValEl = panel.querySelector('#stfm-opacity-val');
    opacitySlider.addEventListener('input', () => {
        const val = parseInt(opacitySlider.value, 10) / 100;
        settings.panel.opacity = val;
        panel.style.setProperty('--stfm-opacity', String(val));
        opacityValEl.textContent = `${opacitySlider.value}%`;
        scheduleSave();
    });

    const peekBtn = panel.querySelector('#stfm-peek-btn');
    const startPeek = () => panel.classList.add('stfm-peek');
    const endPeek = () => panel.classList.remove('stfm-peek');
    peekBtn.addEventListener('mousedown', startPeek);
    peekBtn.addEventListener('touchstart', startPeek, { passive: true });
    window.addEventListener('mouseup', endPeek);
    window.addEventListener('touchend', endPeek);
    window.addEventListener('touchcancel', endPeek);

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

let streamThrottleTimer = null;
let streamLastRunAt = 0;

function scheduleStreamSymbolPass() {
    if (!settings || !settings.enabled || !hasActiveSymbolRules(settings)) return;

    const now = performance.now();
    const INTERVAL = 280; // 每 280ms 最多扫描一次最新流式消息，既实时又不卡顿
    const elapsed = now - streamLastRunAt;

    if (elapsed >= INTERVAL) {
        streamLastRunAt = now;
        requestAnimationFrame(() => processStreamingMessage(settings));
    } else if (!streamThrottleTimer) {
        streamThrottleTimer = setTimeout(() => {
            streamThrottleTimer = null;
            streamLastRunAt = performance.now();
            requestAnimationFrame(() => processStreamingMessage(settings));
        }, INTERVAL - elapsed);
    }
}

function bindSTEvents() {
    const ctx = getContextSafe();
    if (!ctx || !ctx.eventSource || !ctx.eventTypes) return;

    const { eventSource, eventTypes } = ctx;

    const onSingleMsg = (mesId) => {
        if (!settings.enabled || !hasActiveSymbolRules(settings)) return;
        requestAnimationFrame(() => processMessageById(mesId, settings, true));
    };

    // 流式输出实时生效（节流 280ms，仅处理最后一条消息，耗时 < 0.5ms）
    if (eventTypes.STREAM_TOKEN_RECEIVED) {
        eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, scheduleStreamSymbolPass);
    }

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
            bindThemeSwitchWatcher();
            handleSTThemeChanged(true);
            processAllMessagesSliced(settings, false);
        });
    }
    if (eventTypes.SETTINGS_UPDATED) {
        eventSource.on(eventTypes.SETTINGS_UPDATED, scheduleThemeCheck);
    }
}

let themeWatcherBound = false;
function bindThemeSwitchWatcher() {
    if (themeWatcherBound) return;
    const themesSelect = document.getElementById('themes');
    if (themesSelect) {
        themesSelect.addEventListener('change', scheduleThemeCheck);
        themeWatcherBound = true;
    }
}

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
    // 字体库已移除冗余开关，确保所有已导入字体始终可用
    for (const f of (settings.localFontsMeta || [])) f.enabled = true;
    for (const f of (settings.cssFonts || [])) f.enabled = true;
    ctx.extensionSettings[EXTENSION_KEY] = settings;

    mountMagicWandMenuItem();
    mountExtensionDrawer();
    bindThemeSwitchWatcher();

    // 启动时检测当前酒馆主题是否有绑定方案
    const curTheme = getCurrentSTThemeName();
    lastDetectedSTTheme = curTheme;
    if (settings.autoSwitchByTheme && settings.themeBindings?.[curTheme]) {
        const bound = (settings.presets || []).find(p => p.id === settings.themeBindings[curTheme]);
        if (bound?.data) {
            applyStyleSnapshot(settings, bound.data);
            settings.activePresetId = bound.id;
        }
    }

    applyDynamicStyles(settings);
    // 启动时仅按需加载正在使用的本地字体，大幅降低启动内存与卡顿
    syncUsedFontsOnly(settings);

    bindSTEvents();
    processAllMessagesSliced(settings, false);

    console.log('[ST-FontManager] 字体管理插件已加载 v1.5.0');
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
