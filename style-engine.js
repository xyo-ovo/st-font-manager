const STYLE_EL_ID = 'stfm-dynamic-styles';

/**
 * 规范化 CSS 字体族值
 */
function formatFontFamily(val) {
    const v = (val || '').trim();
    if (!v) return '';
    if (v.includes(',') || v.includes('"') || v.includes("'") || /^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/i.test(v)) {
        return v;
    }
    return `"${v.replace(/"/g, '\\"')}"`;
}

/**
 * 规范化长度单位（纯数字默认补 px）
 */
function formatUnit(val) {
    const v = (val ?? '').toString().trim();
    if (!v) return '';
    if (/^-?\d+(\.\d+)?$/.test(v)) {
        return `${v}px`;
    }
    return v;
}

/**
 * 根据样式对象生成 CSS 声明块
 */
function buildDeclarations(styleObj, { important = true, includeFont = true } = {}) {
    if (!styleObj || !styleObj.enabled) return '';
    const imp = important ? ' !important' : '';
    const decls = [];

    if (styleObj.color && styleObj.color.trim()) {
        decls.push(`color: ${styleObj.color.trim()}${imp};`);
    }
    if (includeFont && styleObj.fontFamily && styleObj.fontFamily.trim()) {
        decls.push(`font-family: ${formatFontFamily(styleObj.fontFamily)}${imp};`);
    }
    const size = formatUnit(styleObj.fontSize);
    if (size) {
        decls.push(`font-size: ${size}${imp};`);
    }
    if (styleObj.fontWeight && styleObj.fontWeight.toString().trim()) {
        decls.push(`font-weight: ${styleObj.fontWeight.toString().trim()}${imp};`);
    }
    const spacing = formatUnit(styleObj.letterSpacing);
    if (spacing) {
        decls.push(`letter-spacing: ${spacing}${imp};`);
    }

    return decls.join('\n    ');
}

/**
 * 清理用户输入的自定义标签/选择器（支持 <status>、status、.card、#bar）
 */
function normalizeCustomTagSelector(raw) {
    let s = (raw || '').trim();
    if (!s) return '';
    if (/^<\s*[a-zA-Z][a-zA-Z0-9_-]*\s*>$/.test(s)) {
        s = s.replace(/^<\s*|\s*>$/g, '');
    }
    if (/[{};]/.test(s)) return '';
    return s;
}

/**
 * 生成极简高性能动态 CSS 并注入 <head>
 * 性能设计：彻底避免全页深层 :not(...) 通配扫描，优先利用 CSS 原生继承，大幅降低移动端 Recalculate Style 耗时
 */
export function applyDynamicStyles(settings) {
    let styleEl = document.getElementById(STYLE_EL_ID);
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = STYLE_EL_ID;
        document.head.appendChild(styleEl);
    }

    if (!settings || !settings.enabled) {
        styleEl.textContent = '';
        return;
    }

    const rules = [];

    // 1. 全局 (Global) —— 利用 body 继承 + 表单控件，零全页通配开销，天然不伤图标和 #stfm-panel
    const globalStyle = settings.scopes?.global;
    if (globalStyle?.enabled) {
        const decls = buildDeclarations(globalStyle, { important: true, includeFont: true });
        if (decls) {
            rules.push(`
body {
    ${decls}
}
body > :not(#stfm-panel):not(#stfm-mini-btn) :where(button, input, textarea, select) {
    ${decls}
}`);
        }
    }

    // 2. 页面 (Page / UI) —— 仅定位顶层 UI 容器，零深层通配扫描
    const pageStyle = settings.scopes?.page;
    if (pageStyle?.enabled) {
        const pageDecls = buildDeclarations(pageStyle, { important: true, includeFont: true });
        if (pageDecls) {
            rules.push(`
#top-bar,
#top-settings-holder,
#left-nav-panel,
#right-nav-panel,
#send_form,
#send_textarea,
.drawer-content,
.popup,
.name_text,
.menu_button,
.list-group-item {
    ${pageDecls}
}`);
        }
    }

    // 3. 正文 (Body / 聊天消息正文) —— 仅作用于 .mes_text 继承与直接普通段落，不污染正则 HTML 卡片
    const bodyStyle = settings.scopes?.body;
    if (bodyStyle?.enabled) {
        const bodyDeclsSoft = buildDeclarations(bodyStyle, { important: false, includeFont: true });
        const bodyDeclsStrong = buildDeclarations(bodyStyle, { important: true, includeFont: true });
        if (bodyDeclsSoft) {
            rules.push(`
#chat .mes .mes_text {
    ${bodyDeclsSoft}
}
#chat .mes .mes_text > p:not([class]):not([style]),
#chat .mes .mes_text > blockquote:not([class]):not([style]) {
    ${bodyDeclsStrong}
}`);
        }
    }

    // 4. 对话 (Dialogue) —— 匹配包裹的 .stfm-dialogue 以及酒馆原生 <q>
    const dlg = settings.dialogue;
    if (dlg?.enabled) {
        const dlgDecls = buildDeclarations(dlg, { important: true, includeFont: true });
        if (dlgDecls) {
            const hasEnDoubleQ = (dlg.pairs || []).some(p => p.enabled && (p.matchQTag || (p.open === '"' && p.close === '"')));
            const selectors = ['#chat .mes .mes_text .stfm-dialogue'];
            if (hasEnDoubleQ) {
                selectors.push('#chat .mes .mes_text q');
            }
            rules.push(`
${selectors.join(',\n')} {
    ${dlgDecls}
}`);
        }
    }

    // 5. 自定义符号包裹 (Custom Symbols)
    const customSymbols = settings.customSymbols || [];
    for (const sym of customSymbols) {
        if (!sym || !sym.enabled || !sym.id) continue;
        const symDecls = buildDeclarations(sym, { important: true, includeFont: true });
        if (!symDecls) continue;

        const safeId = sym.id.replace(/[^a-zA-Z0-9_-]/g, '');
        const selectors = [`#chat .mes .mes_text .stfm-sym-${safeId}`];

        if (sym.matchMarkdown) {
            if (sym.open === '*' && sym.close === '*') {
                selectors.push('#chat .mes .mes_text em');
            } else if (sym.open === '**' && sym.close === '**') {
                selectors.push('#chat .mes .mes_text strong');
            } else if (sym.open === '`' && sym.close === '`') {
                selectors.push('#chat .mes .mes_text code');
            }
        }

        rules.push(`
${selectors.join(',\n')} {
    ${symDecls}
}`);
    }

    // 6. 自定义标签 / 选择器 (Custom Tags)
    const customTags = settings.customTags || [];
    for (const tagRule of customTags) {
        if (!tagRule || !tagRule.enabled) continue;
        const sel = normalizeCustomTagSelector(tagRule.selector);
        if (!sel) continue;

        const tagDecls = buildDeclarations(tagRule, { important: true, includeFont: true });
        if (!tagDecls) continue;

        const selectors = [`#chat .mes .mes_text ${sel}`];
        if (tagRule.includeChildren !== false) {
            selectors.push(`#chat .mes .mes_text ${sel} :not([class*="fa-"])`);
        }

        rules.push(`
${selectors.join(',\n')} {
    ${tagDecls}
}`);
    }

    styleEl.textContent = rules.join('\n');
}
