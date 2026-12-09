/**
 * 独立高颜值自定义调色盘（彻底替代丑陋的系统原生 color picker）
 * 支持：2D 饱和度/明度画布 + 彩虹色相条 + 透明度条 + 精选莫兰迪阅读色卡
 * 完整支持桌面端鼠标与移动端触屏拖拽，实时回调无卡顿
 */

export const PRESET_COLORS = [
    { label: '墨炭', hex: '#2e2a27' },
    { label: '可可棕', hex: '#5c4b42' },
    { label: '暖灰', hex: '#7c746e' },
    { label: '陶土粉', hex: '#b8766e' },
    { label: '暮玫瑰', hex: '#a45d6d' },
    { label: '焦糖琥珀', hex: '#b57c4a' },
    { label: '鼠尾草绿', hex: '#5d826b' },
    { label: '松石青', hex: '#4c7c82' },
    { label: '雾霾蓝', hex: '#5b7699' },
    { label: '丁香紫', hex: '#7c6d9c' },
    { label: '奶油白', hex: '#f5f0e8' },
    { label: '月光银', hex: '#d4cfc9' },
];

export function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}

export function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    const s = max === 0 ? 0 : d / max;
    const v = max;

    if (d !== 0) {
        switch (max) {
            case r: h = ((g - b) / d + (g < b ? 6 : 0)) * 60; break;
            case g: h = ((b - r) / d + 2) * 60; break;
            case b: h = ((r - g) / d + 4) * 60; break;
        }
    }
    return { h, s, v };
}

export function hsvToRgb(h, s, v) {
    h = ((h % 360) + 360) % 360;
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r1 = 0, g1 = 0, b1 = 0;

    if (h < 60) { r1 = c; g1 = x; }
    else if (h < 120) { r1 = x; g1 = c; }
    else if (h < 180) { g1 = c; b1 = x; }
    else if (h < 240) { g1 = x; b1 = c; }
    else if (h < 300) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }

    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255),
    };
}

export function rgbToHex(r, g, b) {
    const toHex = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function formatColorOutput(h, s, v, a) {
    const { r, g, b } = hsvToRgb(h, s, v);
    const alpha = clamp(Math.round(a * 100) / 100, 0, 1);
    if (alpha >= 0.995) {
        return rgbToHex(r, g, b);
    }
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * 解析任意 hex / rgb / rgba 颜色字符串为 { h, s, v, a }
 */
export function parseColorToHsva(colorStr) {
    const fallback = { h: 7, s: 0.4, v: 0.72, a: 1 };
    const str = (colorStr || '').trim();
    if (!str) return fallback;

    // #rgb / #rrggbb / #rrggbbaa
    const hexMatch = str.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hexMatch) {
        let hex = hexMatch[1];
        if (hex.length === 3) {
            hex = hex.split('').map(c => c + c).join('');
        }
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
        return { ...rgbToHsv(r, g, b), a };
    }

    // rgb(...) / rgba(...)
    const rgbaMatch = str.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
    if (rgbaMatch) {
        const r = clamp(parseFloat(rgbaMatch[1]), 0, 255);
        const g = clamp(parseFloat(rgbaMatch[2]), 0, 255);
        const b = clamp(parseFloat(rgbaMatch[3]), 0, 255);
        const a = rgbaMatch[4] !== undefined ? clamp(parseFloat(rgbaMatch[4]), 0, 1) : 1;
        return { ...rgbToHsv(r, g, b), a };
    }

    return fallback;
}

/**
 * 生成内嵌展开式调色盘 HTML
 */
export function buildColorPickerPanelHtml(currentColor, prefix) {
    const hsva = parseColorToHsva(currentColor);
    const pureHueRgb = hsvToRgb(hsva.h, 1, 1);
    const pureHueHex = rgbToHex(pureHueRgb.r, pureHueRgb.g, pureHueRgb.b);
    const currentRgb = hsvToRgb(hsva.h, hsva.s, hsva.v);
    const currentOpaqueHex = rgbToHex(currentRgb.r, currentRgb.g, currentRgb.b);

    const svLeft = `${(hsva.s * 100).toFixed(2)}%`;
    const svTop = `${((1 - hsva.v) * 100).toFixed(2)}%`;
    const hueLeft = `${((hsva.h / 360) * 100).toFixed(2)}%`;
    const alphaLeft = `${(hsva.a * 100).toFixed(2)}%`;

    const presetsHtml = PRESET_COLORS.map(p => `
        <button type="button" class="stfm-cp-swatch" data-cp-preset="${p.hex}" title="${p.label}" style="background:${p.hex} !important;"></button>
    `).join('');

    return `
        <div class="stfm-cp-panel" data-cp-panel="${prefix}" data-h="${hsva.h}" data-s="${hsva.s}" data-v="${hsva.v}" data-a="${hsva.a}">
            <div class="stfm-cp-sv" data-cp-sv="1" style="background-color: ${pureHueHex} !important;">
                <div class="stfm-cp-sv-white"></div>
                <div class="stfm-cp-sv-black"></div>
                <div class="stfm-cp-sv-thumb" data-cp-sv-thumb="1" style="left:${svLeft};top:${svTop};background:${currentOpaqueHex} !important;"></div>
            </div>

            <div class="stfm-cp-sliders">
                <div class="stfm-cp-bar stfm-cp-hue" data-cp-hue="1">
                    <div class="stfm-cp-bar-thumb" data-cp-hue-thumb="1" style="left:${hueLeft};"></div>
                </div>
                <div class="stfm-cp-bar stfm-cp-alpha" data-cp-alpha="1">
                    <div class="stfm-cp-alpha-grad" data-cp-alpha-grad="1" style="background: linear-gradient(to right, transparent, ${currentOpaqueHex}) !important;"></div>
                    <div class="stfm-cp-bar-thumb" data-cp-alpha-thumb="1" style="left:${alphaLeft};"></div>
                </div>
            </div>

            <div class="stfm-cp-presets">
                ${presetsHtml}
            </div>
        </div>
    `;
}

/**
 * 为已渲染的调色盘绑定拖拽与预设点击事件
 */
export function bindColorPickerEvents(panelEl, onColorChange) {
    if (!panelEl) return;

    const svEl = panelEl.querySelector('[data-cp-sv]');
    const svThumb = panelEl.querySelector('[data-cp-sv-thumb]');
    const hueEl = panelEl.querySelector('[data-cp-hue]');
    const hueThumb = panelEl.querySelector('[data-cp-hue-thumb]');
    const alphaEl = panelEl.querySelector('[data-cp-alpha]');
    const alphaGrad = panelEl.querySelector('[data-cp-alpha-grad]');
    const alphaThumb = panelEl.querySelector('[data-cp-alpha-thumb]');

    let state = {
        h: parseFloat(panelEl.dataset.h) || 0,
        s: parseFloat(panelEl.dataset.s) || 0,
        v: parseFloat(panelEl.dataset.v) || 0,
        a: parseFloat(panelEl.dataset.a ?? '1'),
    };

    const syncVisualsAndEmit = () => {
        panelEl.dataset.h = String(state.h);
        panelEl.dataset.s = String(state.s);
        panelEl.dataset.v = String(state.v);
        panelEl.dataset.a = String(state.a);

        const pureHue = hsvToRgb(state.h, 1, 1);
        const pureHueHex = rgbToHex(pureHue.r, pureHue.g, pureHue.b);
        const curRgb = hsvToRgb(state.h, state.s, state.v);
        const curOpaqueHex = rgbToHex(curRgb.r, curRgb.g, curRgb.b);

        svEl.style.setProperty('background-color', pureHueHex, 'important');
        svThumb.style.left = `${(state.s * 100).toFixed(2)}%`;
        svThumb.style.top = `${((1 - state.v) * 100).toFixed(2)}%`;
        svThumb.style.setProperty('background', curOpaqueHex, 'important');

        hueThumb.style.left = `${((state.h / 360) * 100).toFixed(2)}%`;
        alphaThumb.style.left = `${(state.a * 100).toFixed(2)}%`;
        alphaGrad.style.setProperty('background', `linear-gradient(to right, transparent, ${curOpaqueHex})`, 'important');

        const formatted = formatColorOutput(state.h, state.s, state.v, state.a);
        onColorChange(formatted);
    };

    const bindDrag = (targetEl, onPoint) => {
        const getClientXY = (e) => (e.touches && e.touches[0]) ? e.touches[0] : e;

        const updateFromEvent = (e) => {
            const pt = getClientXY(e);
            const rect = targetEl.getBoundingClientRect();
            const rx = clamp((pt.clientX - rect.left) / rect.width, 0, 1);
            const ry = clamp((pt.clientY - rect.top) / rect.height, 0, 1);
            onPoint(rx, ry);
            syncVisualsAndEmit();
        };

        const onDown = (e) => {
            e.preventDefault();
            e.stopPropagation();
            updateFromEvent(e);

            const onMove = (mv) => {
                mv.preventDefault();
                updateFromEvent(mv);
            };
            const onUp = () => {
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
                window.removeEventListener('touchmove', onMove);
                window.removeEventListener('touchend', onUp);
                window.removeEventListener('touchcancel', onUp);
            };

            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
            window.addEventListener('touchmove', onMove, { passive: false });
            window.addEventListener('touchend', onUp);
            window.addEventListener('touchcancel', onUp);
        };

        targetEl.addEventListener('mousedown', onDown);
        targetEl.addEventListener('touchstart', onDown, { passive: false });
    };

    bindDrag(svEl, (rx, ry) => {
        state.s = rx;
        state.v = 1 - ry;
    });

    bindDrag(hueEl, (rx) => {
        state.h = rx * 360;
    });

    bindDrag(alphaEl, (rx) => {
        state.a = rx;
    });

    // 快捷预设色卡
    panelEl.querySelectorAll('[data-cp-preset]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const parsed = parseColorToHsva(btn.dataset.cpPreset);
            state = parsed;
            syncVisualsAndEmit();
        });
    });
}
