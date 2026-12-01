// ==UserScript==
// @name         subagents-mcp: Relabel claude.ai Model Slots (Gemini / Codex)
// @namespace    https://github.com/aattaran/subagents-mcp
// @version      0.1.0
// @description  Visually relabels mapped legacy Claude model slots inside claude.ai's model picker to match your local `subagents-mcp --proxy` subscription routes (Desktop Chrome/Firefox via Tampermonkey, or iPhone Safari via Userscripts).
// @match        https://claude.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // Keep these keys aligned with src/proxy.js DEFAULT_MODEL_ROUTES.
    const LABEL_MAP = {
        'Opus 5': 'Gemini 4 Neon',
        'Opus 4.7': 'Gemini 4 Neon',
        'Sonnet 5': 'Gemini 4 Carbon',
        'Haiku 4.5': 'Codex',
    };

    const SKIP_TAGS = new Set(['TEXTAREA', 'INPUT', 'CODE', 'PRE', 'SCRIPT', 'STYLE']);

    function shouldSkip(node) {
        let el = node.parentElement;
        while (el) {
            if (SKIP_TAGS.has(el.tagName) || el.isContentEditable) return true;
            el = el.parentElement;
        }
        return false;
    }

    function relabelTree(root) {
        if (!root) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const trimmed = node.nodeValue ? node.nodeValue.trim() : '';
            const replacement = LABEL_MAP[trimmed];
            if (!replacement || shouldSkip(node)) continue;
            node.nodeValue = node.nodeValue.replace(trimmed, replacement);
        }
    }

    relabelTree(document.body);

    const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
            for (const added of m.addedNodes) {
                if (added.nodeType === Node.TEXT_NODE) {
                    const trimmed = added.nodeValue ? added.nodeValue.trim() : '';
                    const replacement = LABEL_MAP[trimmed];
                    if (replacement && !shouldSkip(added)) {
                        added.nodeValue = added.nodeValue.replace(trimmed, replacement);
                    }
                } else if (added.nodeType === Node.ELEMENT_NODE) {
                    relabelTree(added);
                }
            }
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });
})();
