// Moonshot AI subscription runner via Kimi Code CLI (`kimi`).
// Strips KIMI_API_KEY, MOONSHOT_API_KEY, and every *_API_KEY so only the cached Kimi subscription
// OAuth login (`kimi login`) is used. Runs with `--plan` inside an isolated empty 0700 cwd.

import { execFile } from 'node:child_process';
import { DEFAULT_TIMEOUT_MS, runSubprocess, subscriptionOnlyEnv } from '../env.js';

const PROBE_TIMEOUT_MS = 10_000;

export function discoverKimiAgents({ kimiBin = 'kimi', env = process.env, log = console.warn } = {}) {
    return new Promise((resolve) => {
        execFile(
            kimiBin,
            ['--version'],
            { env: subscriptionOnlyEnv(env), timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024 },
            (err, stdout) => {
                if (err) {
                    log(`[subagents-mcp] kimi CLI unavailable (${err.code || err.message}); skipping Kimi`);
                    resolve([]);
                    return;
                }
                const version = String(stdout ?? '').trim().split(/\r?\n/)[0];
                resolve([{ id: 'kimi', provider: 'kimi', label: `Kimi Code (${version || 'Moonshot subscription'})` }]);
            },
        );
    });
}

function extractKimiContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
            .filter(Boolean)
            .join('');
    }
    return '';
}

export function parseKimiStream({ stdout, stderr, exitCode, killed, aborted, overflowed, spawnError, stdinErr, timeoutMs }) {
    if (spawnError) return { ok: false, text: `failed to start kimi: ${spawnError}` };
    if (overflowed) return { ok: false, text: 'kimi output exceeded stream buffer limit' };

    let sessionId;
    const chunks = [];
    let lastError = null;
    const plainFallback = [];

    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            plainFallback.push(line);
            continue;
        }
        if (typeof ev?.session_id === 'string' && ev.session_id) sessionId = ev.session_id;
        if (ev?.type === 'error' || ev?.error) {
            lastError = String(ev.error?.message || ev.message || ev.error || JSON.stringify(ev));
            continue;
        }
        if (ev?.role === 'assistant') {
            const text = extractKimiContent(ev.content);
            if (text) chunks.push(text);
        } else if (ev?.type === 'text' && typeof ev.text === 'string') {
            chunks.push(ev.text);
        } else if (typeof ev?.result === 'string' && ev.result) {
            chunks.push(ev.result);
        }
    }

    const errText = String(stderr ?? '').trim().slice(-800);
    const stdinNote = stdinErr ? ` (stdin: ${stdinErr})` : '';

    if (aborted) return { ok: false, text: 'Kimi run aborted after client disconnected.', sessionId };
    if (killed) return { ok: false, text: `Kimi run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, sessionId };
    if (exitCode !== 0 || lastError) {
        return { ok: false, text: `${String(lastError || `kimi exit ${exitCode ?? '?'}: ${errText || '(no output)'}`)}${stdinNote}`, sessionId };
    }
    const text = (chunks.join('\n').trim() || plainFallback.join('\n').trim());
    if (!text) return { ok: false, text: `Kimi returned an empty response.${stdinNote}`, sessionId };
    return { ok: true, text, sessionId };
}

export async function runKimi({ cwd, prompt, resumeId, timeoutMs = DEFAULT_TIMEOUT_MS, kimiBin = 'kimi', env = process.env, signal = null }) {
    const args = [
        '--plan',
        '--output-format', 'stream-json',
        ...(resumeId ? ['--session', resumeId] : []),
        '--prompt', prompt,
    ];
    const run = await runSubprocess({ bin: kimiBin, args, cwd, env, timeoutMs, signal });
    return parseKimiStream({ ...run, timeoutMs });
}
