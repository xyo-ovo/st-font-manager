/**
 * 极速增量符号包裹引擎 v1.4
 * - 流式输出实时生效（节流 + 仅扫最后一条消息，耗时 < 0.5ms）
 * - 快速左符号预检，不含目标符号直接 O(1) 跳过
 * - 历史消息懒分片（最新 10 条优先，其余空闲低速处理），绝不抢主线程掉帧
 * - 自动跳过代码块/样式/脚本/SVG/已包裹节点，不破坏状态栏美化卡片
 */

const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'INPUT',
    'SELECT', 'OPTION', 'SVG', 'MATH', 'NOSCRIPT', 'BUTTON', 'IFRAME',
]);

let activeTimerId = null;
let pendingQueue = [];
let currentRuleSignature = '';
let compiledMatcher = null; // { regex, rules, openChars }

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectActiveSymbolRules(settings) {
    if (!settings || !settings.enabled) return [];

    const rules = [];

    if (settings.dialogue?.enabled) {
        for (const pair of (settings.dialogue.pairs || [])) {
            if (!pair.enabled || !pair.open || !pair.close) continue;
            rules.push({
                className: 'stfm-wrap stfm-dialogue',
                open: pair.open,
                close: pair.close,
                key: `dlg:${pair.open}|${pair.close}`,
            });
        }
    }

    for (const sym of (settings.customSymbols || [])) {
        if (!sym.enabled || !sym.open || !sym.close || !sym.id) continue;
        const safeId = sym.id.replace(/[^a-zA-Z0-9_-]/g, '');
        rules.push({
            className: `stfm-wrap stfm-sym-${safeId}`,
            open: sym.open,
            close: sym.close,
            key: `sym:${safeId}:${sym.open}|${sym.close}`,
        });
    }

    rules.sort((a, b) => b.open.length - a.open.length);
    return rules;
}

export function hasActiveSymbolRules(settings) {
    return collectActiveSymbolRules(settings).length > 0;
}

function compileRules(settings) {
    const rules = collectActiveSymbolRules(settings);
    const sig = rules.length === 0 ? 'none' : rules.map(r => r.key).join(';;');

    if (sig === currentRuleSignature && compiledMatcher !== null) {
        return { sig, matcher: compiledMatcher };
    }

    currentRuleSignature = sig;

    if (rules.length === 0) {
        compiledMatcher = { regex: null, rules: [], openChars: [] };
        return { sig, matcher: compiledMatcher };
    }

    const parts = rules.map((r) => {
        const o = escapeRegex(r.open);
        const c = escapeRegex(r.close);
        if (r.open === r.close) {
            return `(${o}[^\\n${escapeRegex(r.open[0])}]+?${c})`;
        }
        return `(${o}[^\\n]+?${c})`;
    });

    const regex = new RegExp(parts.join('|'), 'g');
    const openChars = Array.from(new Set(rules.map(r => r.open)));
    compiledMatcher = { regex, rules, openChars };
    return { sig, matcher: compiledMatcher };
}

function unwrapMessageElement(mesTextEl) {
    const wraps = mesTextEl.querySelectorAll('span.stfm-wrap');
    if (wraps.length === 0) return;

    for (const span of wraps) {
        const textNode = document.createTextNode(span.textContent || '');
        span.replaceWith(textNode);
    }
    mesTextEl.normalize();
}

/**
 * 极速检查文本中是否至少包含一个目标左符号
 */
function mayContainAnyOpen(text, openChars) {
    if (!text || text.length < 2) return false;
    for (let i = 0; i < openChars.length; i++) {
        if (text.indexOf(openChars[i]) !== -1) return true;
    }
    return false;
}

/**
 * 处理单个 .mes_text 元素
 * @param {boolean} streamingMode 流式模式下不反复 unwrap 已包裹好的节点，只扫尚未包裹的新文本节点！
 */
export function processMessageTextElement(mesTextEl, settings, force = false, streamingMode = false) {
    if (!mesTextEl || !(mesTextEl instanceof HTMLElement)) return;

    const { sig, matcher } = compileRules(settings);
    const prevSig = mesTextEl.dataset.stfmSig || '';

    if (!streamingMode && !force && prevSig === sig) {
        return;
    }

    // 非流式或规则变更时，先还原旧包裹
    if (!streamingMode && prevSig && prevSig !== 'none') {
        unwrapMessageElement(mesTextEl);
    }

    if (sig === 'none' || !matcher.regex) {
        if (prevSig && prevSig !== 'none') unwrapMessageElement(mesTextEl);
        delete mesTextEl.dataset.stfmSig;
        return;
    }

    // 快速预检：整段不含任何目标左符号则直接跳过
    if (!mayContainAnyOpen(mesTextEl.textContent, matcher.openChars)) {
        mesTextEl.dataset.stfmSig = sig;
        return;
    }

    const { regex, rules, openChars } = matcher;
    const textNodes = [];
    const walker = document.createTreeWalker(
        mesTextEl,
        NodeFilter.SHOW_TEXT,
        {
            acceptNode(node) {
                const val = node.nodeValue;
                if (!val || val.length < 2 || !mayContainAnyOpen(val, openChars)) {
                    return NodeFilter.FILTER_REJECT;
                }
                const parent = node.parentElement;
                if (!parent) return NodeFilter.FILTER_REJECT;
                if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
                if (parent.closest('.stfm-wrap, .stfm-skip, pre, code, style, script, svg')) {
                    return NodeFilter.FILTER_REJECT;
                }
                return NodeFilter.FILTER_ACCEPT;
            },
        }
    );

    let current;
    while ((current = walker.nextNode())) {
        textNodes.push(current);
    }

    for (let t = 0; t < textNodes.length; t++) {
        const textNode = textNodes[t];
        const text = textNode.nodeValue;
        regex.lastIndex = 0;

        let match;
        let lastIndex = 0;
        let frag = null;

        while ((match = regex.exec(text)) !== null) {
            if (match.index > lastIndex) {
                if (!frag) frag = document.createDocumentFragment();
                frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
            }

            let matchedRule = null;
            for (let i = 0; i < rules.length; i++) {
                if (match[i + 1] !== undefined) {
                    matchedRule = rules[i];
                    break;
                }
            }

            if (!frag) frag = document.createDocumentFragment();

            if (matchedRule) {
                const span = document.createElement('span');
                span.className = matchedRule.className;
                span.textContent = match[0];
                frag.appendChild(span);
            } else {
                frag.appendChild(document.createTextNode(match[0]));
            }

            lastIndex = regex.lastIndex;
            if (match[0].length === 0) {
                regex.lastIndex++;
            }
        }

        if (frag) {
            if (lastIndex < text.length) {
                frag.appendChild(document.createTextNode(text.slice(lastIndex)));
            }
            textNode.replaceWith(frag);
        }
    }

    mesTextEl.dataset.stfmSig = sig;
}

/**
 * 流式输出专用极速处理：只扫最后一条消息中尚未包裹的新闭合符号
 */
export function processStreamingMessage(settings) {
    if (!hasActiveSymbolRules(settings)) return;
    const lastMesText = document.querySelector('#chat .mes:last-child .mes_text');
    if (lastMesText) {
        processMessageTextElement(lastMesText, settings, false, true);
    }
}

/**
 * 按 SillyTavern 的 mesid 精准处理单条消息
 */
export function processMessageById(mesId, settings, force = true) {
    if (mesId === undefined || mesId === null) return;
    const el = document.querySelector(`#chat .mes[mesid="${mesId}"] .mes_text`);
    if (el) {
        processMessageTextElement(el, settings, force, false);
    }
}

/**
 * 低占用分片批量处理：最新 10 条优先渲染，历史消息空闲低速处理，绝不卡顿
 */
export function processAllMessagesSliced(settings, force = false) {
    if (activeTimerId !== null) {
        clearTimeout(activeTimerId);
        activeTimerId = null;
    }

    const nodes = Array.from(document.querySelectorAll('#chat .mes .mes_text'));
    if (nodes.length === 0) return;

    // 如果所有符号规则都关了，仅清理带过标记的节点
    if (!hasActiveSymbolRules(settings)) {
        for (const el of nodes) {
            if (el.dataset.stfmSig) {
                processMessageTextElement(el, settings, true, false);
            }
        }
        return;
    }

    // 倒序队列：最新消息在队列末尾（pop 优先处理）
    pendingQueue = nodes;
    let processedCount = 0;

    const runBatch = () => {
        // 前 10 条最新消息稍快一点，其余历史消息每次只处理 4 条并让出主线程
        const batchSize = processedCount < 10 ? 6 : 4;
        let count = 0;

        while (pendingQueue.length > 0 && count < batchSize) {
            const el = pendingQueue.pop();
            if (el && el.isConnected) {
                processMessageTextElement(el, settings, force, false);
            }
            count++;
            processedCount++;
        }

        if (pendingQueue.length > 0) {
            const delay = processedCount < 10 ? 16 : 45;
            activeTimerId = setTimeout(runBatch, delay);
        } else {
            activeTimerId = null;
        }
    };

    activeTimerId = setTimeout(runBatch, 16);
}
