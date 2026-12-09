/**
 * 高性能增量符号包裹引擎
 * - 零全局 MutationObserver 暴走
 * - 单次合并正则扫描，O(N) 线性时间
 * - 自动跳过代码块/样式/脚本/SVG/已包裹节点，不破坏状态栏美化卡片
 * - 批量处理使用 requestAnimationFrame 时间切片，倒序优先处理最新消息
 */

const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'INPUT',
    'SELECT', 'OPTION', 'SVG', 'MATH', 'NOSCRIPT', 'BUTTON', 'IFRAME',
]);

let activeRafId = null;
let pendingQueue = [];
let currentRuleSignature = '';
let compiledMatcher = null; // { regex, rulesByIndex }

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 收集当前需要文本级匹配的所有符号对（对话 + 自定义符号）
 */
function collectActiveSymbolRules(settings) {
    if (!settings || !settings.enabled) return [];

    const rules = [];

    // 1. 对话符号对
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

    // 2. 自定义符号对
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

    // 左符号越长越优先匹配（例如 ** 优先于 *）
    rules.sort((a, b) => b.open.length - a.open.length);
    return rules;
}

/**
 * 计算规则签名，用于判断是否需要重新解析 DOM
 */
export function computeRuleSignature(settings) {
    const rules = collectActiveSymbolRules(settings);
    if (rules.length === 0) return 'none';
    return rules.map(r => r.key).join(';;');
}

/**
 * 编译合并正则
 */
function compileRules(settings) {
    const rules = collectActiveSymbolRules(settings);
    const sig = rules.length === 0 ? 'none' : rules.map(r => r.key).join(';;');

    if (sig === currentRuleSignature && compiledMatcher !== null) {
        return { sig, matcher: compiledMatcher };
    }

    currentRuleSignature = sig;

    if (rules.length === 0) {
        compiledMatcher = { regex: null, rules: [] };
        return { sig, matcher: compiledMatcher };
    }

    // 为每条规则构建非贪婪匹配分组，且不跨换行（避免漏闭合引号把整段吞掉）
    const parts = rules.map((r) => {
        const o = escapeRegex(r.open);
        const c = escapeRegex(r.close);
        if (r.open === r.close) {
            // 同符号（如 *...* 或 "..."）：中间不能包含换行和自身符号
            return `(${o}[^\\n${escapeRegex(r.open[0])}]+?${c})`;
        }
        // 成对不同符号（如 “...” 【...】 「...」）：中间不跨换行、不嵌套自身闭合符
        return `(${o}[^\\n]+?${c})`;
    });

    const regex = new RegExp(parts.join('|'), 'g');
    compiledMatcher = { regex, rules };
    return { sig, matcher: compiledMatcher };
}

/**
 * 还原某条消息中之前包裹的 span 为原始纯文本
 */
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
 * 处理单个 .mes_text 元素
 */
export function processMessageTextElement(mesTextEl, settings, force = false) {
    if (!mesTextEl || !(mesTextEl instanceof HTMLElement)) return;

    const { sig, matcher } = compileRules(settings);
    const prevSig = mesTextEl.dataset.stfmSig || '';

    if (!force && prevSig === sig) {
        return; // 规则未变，O(1) 跳过
    }

    // 如果之前包裹过，先干净还原
    if (prevSig && prevSig !== 'none') {
        unwrapMessageElement(mesTextEl);
    }

    if (sig === 'none' || !matcher.regex) {
        delete mesTextEl.dataset.stfmSig;
        return;
    }

    const { regex, rules } = matcher;

    // 收集需要处理的文本节点（先收集再替换，避免 TreeWalker 迭代中修改 DOM 导致漏节点）
    const textNodes = [];
    const walker = document.createTreeWalker(
        mesTextEl,
        NodeFilter.SHOW_TEXT,
        {
            acceptNode(node) {
                if (!node.nodeValue || node.nodeValue.length < 2) {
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

    for (const textNode of textNodes) {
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

            // 找到命中的分组索引（1-based）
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
 * 按 SillyTavern 的 mesid 精准处理单条消息
 */
export function processMessageById(mesId, settings, force = true) {
    if (mesId === undefined || mesId === null) return;
    const el = document.querySelector(`#chat .mes[mesid="${mesId}"] .mes_text`);
    if (el) {
        processMessageTextElement(el, settings, force);
    }
}

/**
 * 使用时间切片 (rAF) 批量处理当前聊天中的所有消息，绝不阻塞主线程
 */
export function processAllMessagesSliced(settings, force = false) {
    if (activeRafId !== null) {
        cancelAnimationFrame(activeRafId);
        activeRafId = null;
    }

    const nodes = Array.from(document.querySelectorAll('#chat .mes .mes_text'));
    if (nodes.length === 0) return;

    // 倒序处理：优先渲染底部用户正在看的最新消息
    pendingQueue = nodes.reverse();

    const BATCH_SIZE = 12;

    const runBatch = () => {
        let count = 0;
        while (pendingQueue.length > 0 && count < BATCH_SIZE) {
            const el = pendingQueue.pop();
            if (el && el.isConnected) {
                processMessageTextElement(el, settings, force);
            }
            count++;
        }

        if (pendingQueue.length > 0) {
            activeRafId = requestAnimationFrame(runBatch);
        } else {
            activeRafId = null;
        }
    };

    activeRafId = requestAnimationFrame(runBatch);
}
