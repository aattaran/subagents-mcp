// ChatGPT subscription runner via OpenAI Codex CLI (`codex exec`).
// Strips OPENAI_API_KEY and every *_API_KEY so only the cached ChatGPT subscription login is used.
// Runs in read-only sandbox mode inside an isolated empty 0700 cwd.

import { execFile } from 'node:child_process';
import { DEFAULT_TIMEOUT_MS, runSubprocess, subscriptionOnlyEnv } from '../env.js';

const PROBE_TIMEOUT_MS = 10_000;

export function discoverCodexAgents({ codexBin = 'codex', env = process.env, log = console.warn } = {}) {
    return new Promise((resolve) => {
        execFile(
            codexBin,
            ['--version'],
            { env: subscriptionOnlyEnv(env), timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024 },
            (err, stdout) => {
                if (err) {
                    log(`[subagents-mcp] codex CLI unavailable (${err.code || err.message}); skipping Codex`);
                    resolve([]);
                    return;
                }
                const version = String(stdout ?? '').trim();
                resolve([{ id: 'codex', provider: 'codex', label: `Codex (${version || 'ChatGPT subscription'})` }]);
            },
        );
    });
}

export function parseCodexStream({ stdout, stderr, exitCode, killed, aborted, overflowed, spawnError, stdinErr, timeoutMs }) {
    if (spawnError) return { ok: false, text: `failed to start codex: ${spawnError}` };
    if (overflowed) return { ok: false, text: 'codex output exceeded stream buffer limit' };

    let threadId;
    let lastMessage = '';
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
        if (ev?.type === 'thread.started' && typeof ev.thread_id === 'string') {
            threadId = ev.thread_id;
        } else if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
            lastMessage = ev.item.text;
        } else if (ev?.type === 'error' || ev?.type === 'turn.failed') {
            lastError = String(ev.message || ev.error?.message || JSON.stringify(ev));
        }
    }

    const errText = String(stderr ?? '').trim().slice(-800);
    const stdinNote = stdinErr ? ` (stdin: ${stdinErr})` : '';

    if (aborted) {
        return { ok: false, text: 'Codex run aborted after client disconnected.', sessionId: threadId };
    }
    if (killed) {
        return { ok: false, text: `Codex run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, sessionId: threadId };
    }
    if (exitCode !== 0 || lastError) {
        return { ok: false, text: `${String(lastError || `codex exit ${exitCode ?? '?'}: ${errText || '(no output)'}`)}${stdinNote}`, sessionId: threadId };
    }
    const text = lastMessage.trim();
    if (!text) return { ok: false, text: `Codex returned an empty response.${stdinNote}`, sessionId: threadId };
    return { ok: true, text, sessionId: threadId };
}

export async function runCodex({ cwd, prompt, resumeId, mode = 'chat', timeoutMs = DEFAULT_TIMEOUT_MS, codexBin = 'codex', env = process.env, signal = null }) {
    if (mode !== 'chat' && mode !== 'write') {
        return { ok: false, text: `Unsupported Codex runner mode: "${mode}".` };
    }
    const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
    const args = resumeId
        ? ['exec', 'resume', '--skip-git-repo-check', '--json', '-c', `sandbox_mode="${sandbox}"`, resumeId, '-']
        : ['exec', '--sandbox', sandbox, '--skip-git-repo-check', '--json', '-'];

    const run = await runSubprocess({
        bin: codexBin,
        args,
        cwd,
        env,
        stdinText: `${prompt}\n`,
        timeoutMs,
        signal,
    });
    return parseCodexStream({ ...run, timeoutMs });
}
