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
    // 允许用户顺手写 <status> 或 <status-bar>
    if (/^<\s*[a-zA-Z][a-zA-Z0-9_-]*\s*>$/.test(s)) {
        s = s.replace(/^<\s*|\s*>$/g, '');
    }
    // 防止注入分号或大括号破坏 CSS
    if (/[{};]/.test(s)) return '';
    return s;
}

/**
 * 生成整套动态 CSS 并注入 <head>
 * 拖动滑块、调色时仅更新此 <style> 标签，零 DOM 遍历，完全不卡顿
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

    // 1. 全局 (Global) —— 排除插件面板 & FontAwesome 图标
    const globalStyle = settings.scopes?.global;
    if (globalStyle?.enabled) {
        const declsWithFont = buildDeclarations(globalStyle, { important: true, includeFont: true });
        if (declsWithFont) {
            rules.push(`
body,
body :is(p, span, div, a, li, td, th, label, button, input, textarea, select, h1, h2, h3, h4, h5, h6):not(#stfm-panel):not(#stfm-panel *):not(#stfm-mini-btn):not(#stfm-mini-btn *):not(.fa):not(.fa-solid):not(.fa-regular):not(.fa-brands):not(.fa-light):not(.fa-thin):not(.fa-duotone):not(.fas):not(.far):not(.fab):not([class*="fa-"]) {
    ${declsWithFont}
}`);
        }
    }

    // 2. 页面 (Page / UI) —— 作用于酒馆界面 UI，不含聊天正文 .mes_text
    const pageStyle = settings.scopes?.page;
    if (pageStyle?.enabled) {
        const pageDecls = buildDeclarations(pageStyle, { important: true, includeFont: true });
        if (pageDecls) {
            rules.push(`
:is(#top-bar, #top-settings-holder, #left-nav-panel, #right-nav-panel, #sheld > #form_sheld, #send_form, #send_textarea, .drawer-content, .popup, .popup_content, .name_text, .mes_block > .ch_name, .menu_button, .list-group-item):not(#stfm-panel):not(#stfm-panel *):not(#stfm-mini-btn):not(#stfm-mini-btn *),
:is(#top-bar, #top-settings-holder, #left-nav-panel, #right-nav-panel, #send_form, .drawer-content, .popup) :is(span, div, p, label, button, input, textarea, select, a, h1, h2, h3, h4, small):not(#stfm-panel):not(#stfm-panel *):not(.fa):not(.fa-solid):not(.fa-regular):not(.fa-brands):not(.fas):not(.far):not(.fab):not([class*="fa-"]) {
    ${pageDecls}
}`);
        }
    }

    // 3. 正文 (Body / 聊天消息正文)
    // 关键：仅作用于 .mes_text 自身及其直接普通段落子元素，绝不穿透正则生成的自定义 HTML 卡片（带 class/style 的 div/span 等）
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
#chat .mes .mes_text > ul:not([class]):not([style]) > li:not([class]):not([style]),
#chat .mes .mes_text > ol:not([class]):not([style]) > li:not([class]):not([style]),
#chat .mes .mes_text > blockquote:not([class]):not([style]) {
    ${bodyDeclsStrong}
}`);
        }
    }

    // 4. 对话 (Dialogue) —— 匹配包裹的 .stfm-dialogue 以及酒馆原生的 <q> 标签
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

    // 6. 自定义标签 / 选择器包裹 (Custom Tags —— 专为状态栏/正则卡片/特定HTML标签定制)
    const customTags = settings.customTags || [];
    for (const tagRule of customTags) {
        if (!tagRule || !tagRule.enabled) continue;
        const sel = normalizeCustomTagSelector(tagRule.selector);
        if (!sel) continue;

        const tagDecls = buildDeclarations(tagRule, { important: true, includeFont: true });
        if (!tagDecls) continue;

        const selectors = [`#chat .mes .mes_text ${sel}`];
        if (tagRule.includeChildren !== false) {
            selectors.push(`#chat .mes .mes_text ${sel} :not(.fa):not(.fa-solid):not(.fa-regular):not(.fa-brands):not([class*="fa-"])`);
        }

        rules.push(`
${selectors.join(',\n')} {
    ${tagDecls}
}`);
    }

    styleEl.textContent = rules.join('\n');
}
