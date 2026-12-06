// Claude subscription runner via Claude Code CLI (`claude -p`).
// Strips ANTHROPIC_API_KEY and every *_API_KEY so only the cached Claude subscription login is used.
// Runs in read-only `plan` permission mode inside an isolated empty 0700 cwd.

import { execFile } from 'node:child_process';
import { DEFAULT_TIMEOUT_MS, runSubprocess, subscriptionOnlyEnv } from '../env.js';

const PROBE_TIMEOUT_MS = 10_000;

export function discoverClaudeAgents({ claudeBin = 'claude', env = process.env, log = console.warn } = {}) {
    return new Promise((resolve) => {
        execFile(
            claudeBin,
            ['--version'],
            { env: subscriptionOnlyEnv(env), timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024 },
            (err, stdout) => {
                if (err) {
                    log(`[subagents-mcp] claude CLI unavailable (${err.code || err.message}); skipping Claude`);
                    resolve([]);
                    return;
                }
                const version = String(stdout ?? '').trim();
                resolve([{ id: 'claude', provider: 'claude', label: `Claude Code (${version || 'Claude subscription'})` }]);
            },
        );
    });
}

export function parseClaudeOutput({ stdout, stderr, exitCode, killed, aborted, overflowed, spawnError, stdinErr, timeoutMs }) {
    if (spawnError) return { ok: false, text: `failed to start claude: ${spawnError}` };
    if (overflowed) return { ok: false, text: 'claude output exceeded stream buffer limit' };
    if (aborted) return { ok: false, text: 'Claude run aborted after client disconnected.' };
    if (killed) return { ok: false, text: `Claude run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min` };

    const errText = String(stderr ?? '').trim().slice(-800);
    const stdinNote = stdinErr ? ` (stdin: ${stdinErr})` : '';

    let data;
    try {
        data = JSON.parse(String(stdout ?? ''));
    } catch {
        return { ok: false, text: `claude exit ${exitCode ?? '?'}: ${errText || '(no output)'}${stdinNote}` };
    }
    const sessionId = typeof data?.session_id === 'string' ? data.session_id : undefined;
    if (data?.is_error || exitCode !== 0) {
        return { ok: false, text: `${String(data?.result || errText || `claude exit ${exitCode ?? '?'}`)}${stdinNote}`, sessionId };
    }
    const text = String(data?.result ?? '').trim();
    if (!text) return { ok: false, text: `Claude returned an empty response.${stdinNote}`, sessionId };
    return { ok: true, text, sessionId };
}

export async function runClaude({ cwd, prompt, resumeId, mode = 'chat', timeoutMs = DEFAULT_TIMEOUT_MS, claudeBin = 'claude', env = process.env, signal = null }) {
    if (mode !== 'chat' && mode !== 'write') {
        return { ok: false, text: `Unsupported Claude runner mode: "${mode}".` };
    }
    const permissionArgs = mode === 'write'
        ? ['--permission-mode', 'acceptEdits', '--disallowedTools', 'Bash,WebFetch,WebSearch']
        : ['--permission-mode', 'plan'];
    const args = [
        '-p', prompt,
        '--output-format', 'json',
        '--setting-sources', 'project,local',
        ...permissionArgs,
        ...(resumeId ? ['--resume', resumeId] : []),
    ];
    const run = await runSubprocess({ bin: claudeBin, args, cwd, env, timeoutMs, signal });
    return parseClaudeOutput({ ...run, timeoutMs });
}
