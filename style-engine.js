const STYLE_EL_ID = 'stfm-dynamic-styles';

/**
 * 规范化 CSS 字体族值
 */
function formatFontFamily(val) {
    const v = (val || '').trim();
    if (!v) return '';
    // 如果已经包含逗号或引号或是通用族，直接返回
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
            // 对 body 和常见交互控件设置全局样式，保护图标与悬浮窗
            rules.push(`
body,
body :is(p, span, div, a, li, td, th, label, button, input, textarea, select, h1, h2, h3, h4, h5, h6):not(#stfm-panel):not(#stfm-panel *):not(#stfm-mini-btn):not(#stfm-mini-btn *):not(.fa):not(.fa-solid):not(.fa-regular):not(.fa-brands):not(.fa-light):not(.fa-thin):not(.fa-duotone):not(.fas):not(.far):not(.fab):not([class*="fa-"]) {
    ${declsWithFont}
}`);
        }
    }

    // 2. 页面 (Page / UI) —— 作用于酒馆界面 UI（侧栏、顶栏、输入框、按钮、弹窗等，不含聊天正文 .mes_text）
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
    const bodyStyle = settings.scopes?.body;
    if (bodyStyle?.enabled) {
        const bodyDecls = buildDeclarations(bodyStyle, { important: true, includeFont: true });
        if (bodyDecls) {
            rules.push(`
#chat .mes .mes_text,
#chat .mes .mes_text :is(p, li, blockquote, div):not(.stfm-wrap):not([class*="fa-"]) {
    ${bodyDecls}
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

        // 兼容 SillyTavern Markdown 渲染出的 <em> 和 <strong>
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

    styleEl.textContent = rules.join('\n');
}
