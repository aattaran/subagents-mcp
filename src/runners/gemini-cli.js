// Google OAuth subscription runner via official Gemini CLI (`gemini`, @google/gemini-cli).
// Strips GEMINI_API_KEY, GOOGLE_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and every *_API_KEY so
// only the cached Google OAuth login is used. Runs with `--approval-mode plan` in an empty 0700 cwd.

import { execFile } from 'node:child_process';
import { DEFAULT_TIMEOUT_MS, runSubprocess, subscriptionOnlyEnv } from '../env.js';

const PROBE_TIMEOUT_MS = 10_000;

export function discoverGeminiCliAgents({ geminiBin = 'gemini', env = process.env, log = console.warn } = {}) {
    return new Promise((resolve) => {
        execFile(
            geminiBin,
            ['--version'],
            { env: subscriptionOnlyEnv(env), timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024 },
            (err, stdout) => {
                if (err) {
                    log(`[subagents-mcp] gemini CLI unavailable (${err.code || err.message}); skipping Gemini CLI`);
                    resolve([]);
                    return;
                }
                const version = String(stdout ?? '').trim().split(/\r?\n/)[0];
                resolve([{ id: 'gemini-cli', provider: 'gemini-cli', label: `Gemini CLI (${version || 'Google OAuth'})` }]);
            },
        );
    });
}

export function parseGeminiCliStream({ stdout, stderr, exitCode, killed, aborted, overflowed, spawnError, stdinErr, timeoutMs }) {
    if (spawnError) return { ok: false, text: `failed to start gemini: ${spawnError}` };
    if (overflowed) return { ok: false, text: 'gemini output exceeded stream buffer limit' };

    let sessionId;
    const chunks = [];
    let lastError = null;

    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            continue;
        }
        const sid = ev?.sessionId || ev?.session_id;
        if (typeof sid === 'string' && sid) sessionId = sid;

        if (ev?.type === 'error' || ev?.error) {
            lastError = String(ev.error?.message || ev.message || ev.error || JSON.stringify(ev));
            continue;
        }
        if (ev?.type === 'message' && ev?.role === 'assistant' && typeof ev.content === 'string') {
            chunks.push(ev.content);
        } else if (typeof ev?.response === 'string' && ev.response) {
            chunks.push(ev.response);
        }
    }

    const errText = String(stderr ?? '').trim().slice(-800);
    const stdinNote = stdinErr ? ` (stdin: ${stdinErr})` : '';

    if (aborted) return { ok: false, text: 'Gemini CLI run aborted after client disconnected.', sessionId };
    if (killed) return { ok: false, text: `Gemini CLI run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, sessionId };
    if (exitCode !== 0 || lastError) {
        return { ok: false, text: `${String(lastError || `gemini exit ${exitCode ?? '?'}: ${errText || '(no output)'}`)}${stdinNote}`, sessionId };
    }
    const text = chunks.join('').trim();
    if (!text) return { ok: false, text: `Gemini CLI returned an empty response.${stdinNote}`, sessionId };
    return { ok: true, text, sessionId };
}

export async function runGeminiCli({ cwd, prompt, resumeId, mode = 'chat', timeoutMs = DEFAULT_TIMEOUT_MS, geminiBin = 'gemini', env = process.env, signal = null }) {
    if (mode !== 'chat' && mode !== 'write') {
        return { ok: false, text: `Unsupported Gemini CLI runner mode: "${mode}".` };
    }
    const approvalMode = mode === 'write' ? 'auto_edit' : 'plan';
    const args = [
        '--approval-mode', approvalMode,
        '--output-format', 'stream-json',
        ...(resumeId ? ['--resume', resumeId] : []),
        '--prompt', prompt,
    ];
    const run = await runSubprocess({ bin: geminiBin, args, cwd, env, timeoutMs, signal });
    return parseGeminiCliStream({ ...run, timeoutMs });
}
