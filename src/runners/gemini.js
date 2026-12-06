// Google AI subscription runner via Antigravity CLI (`agy`).
// Discovers available `gemini-*` models once at startup and executes turns in an empty 0700 cwd
// with all 7 wildcard permission actions denied in session-only `--settings`.

import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_TIMEOUT_MS, runSubprocess, subscriptionOnlyEnv } from '../env.js';
import { buildBwrapArgs, listWorktreeEnvFiles, probeBwrap } from '../worktree.js';

const DISCOVERY_TIMEOUT_MS = 15_000;
const CLI_TIMEOUT_FRACTION = 0.8;
const ANSI_RE = /[\u001b\u009b]\[[0-9;?]*[A-Za-z]/g;
const MODEL_LINE_RE = /^(gemini-[a-z0-9._-]+)\s+(.+)$/;
const TIMEOUT_STDERR_RE = /--print-timeout|print timeout|timed out/i;
const DENIED_STDERR_RE = /auto-denied|headless mode cannot prompt/i;
const TOOL_PERMISSION_ERR_RE = /permission (?:check failed|denied)/i;
const AUTH_STDERR_RE = /Waiting for authentication/i;

export const AGY_SETTINGS = JSON.stringify({
    toolPermission: 'request-review',
    permissions: {
        allow: [],
        ask: [],
        deny: [
            'command(*)',
            'write_file(*)',
            'read_file(*)',
            'mcp(*)',
            'execute_url(*)',
            'download_url(*)',
            'read_url(*)',
        ],
    },
});

export function parseGeminiModels(stdout) {
    const clean = String(stdout ?? '').replace(ANSI_RE, '');
    const seen = new Set();
    const models = [];
    for (const rawLine of clean.split(/[\r\n]+/)) {
        const match = MODEL_LINE_RE.exec(rawLine.trim());
        if (!match) continue;
        const id = match[1];
        if (id.length > 64 || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, provider: 'gemini', label: match[2].trim() });
    }
    return models;
}

export function discoverGeminiModels({ agyBin = 'agy', env = process.env, log = console.warn } = {}) {
    return new Promise((resolve) => {
        execFile(
            agyBin,
            ['models'],
            { env: subscriptionOnlyEnv(env), timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err) {
                    const detail = String(stderr || err.message || err.code || 'unknown error').trim().split('\n')[0];
                    log(`[subagents-mcp] agy models unavailable (${detail}); skipping Gemini models`);
                    resolve([]);
                    return;
                }
                resolve(parseGeminiModels(stdout));
            },
        );
    });
}

export function parseAgyStream({ stdout, stderr, exitCode, killed, aborted, overflowed, spawnError, stdinErr, timeoutMs }) {
    if (spawnError) return { ok: false, text: `failed to start agy: ${spawnError}` };
    if (overflowed) return { ok: false, text: 'agy output exceeded stream buffer limit' };

    let conversationId;
    let lastResult = null;
    let lastError = null;
    const deniedTools = [];

    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let ev;
        try {
            ev = JSON.parse(line);
        } catch {
            continue;
        }
        if (typeof ev?.conversation_id === 'string' && ev.conversation_id) conversationId = ev.conversation_id;
        if (typeof ev?.step_update?.conversation_id === 'string' && ev.step_update.conversation_id) {
            conversationId = ev.step_update.conversation_id;
        }
        if (ev?.event === 'step_update' && ev.step_update?.step_type === 'tool' && ev.step_update?.state === 'ERROR') {
            const toolErr = String(ev.step_update?.tool_info?.error?.message ?? '');
            if (TOOL_PERMISSION_ERR_RE.test(toolErr)) {
                deniedTools.push(String(ev.step_update.tool_name || ev.step_update.tool_info?.name || 'tool'));
            }
        } else if (ev?.event === 'result' && ev.result && typeof ev.result === 'object') {
            lastResult = ev.result;
            if (typeof ev.result.conversation_id === 'string' && ev.result.conversation_id) {
                conversationId = ev.result.conversation_id;
            }
        } else if (ev?.event === 'error') {
            lastError = typeof ev.error === 'string' ? ev.error : JSON.stringify(ev.error ?? ev);
        }
    }

    const errText = String(stderr ?? '').trim().slice(-800);
    const stdinNote = stdinErr ? ` (stdin: ${stdinErr})` : '';

    if (aborted) {
        return { ok: false, text: 'Gemini run aborted after client disconnected.', sessionId: conversationId };
    }
    if (killed || lastResult?.finished_reason === 'print_timeout' || TIMEOUT_STDERR_RE.test(errText)) {
        const detail = errText ? `: ${errText}` : '';
        return { ok: false, text: `Gemini run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min${detail}`, sessionId: conversationId };
    }
    if (AUTH_STDERR_RE.test(errText)) {
        return { ok: false, text: 'No cached Antigravity subscription login (run `agy` once to sign in).', sessionId: conversationId };
    }

    const denied = Array.isArray(lastResult?.denied_actions) ? lastResult.denied_actions : [];
    const labels = [...new Set([
        ...denied.map((d) => (typeof d === 'string' ? d : String(d?.display_name ?? d?.action ?? JSON.stringify(d)))),
        ...deniedTools,
    ])];
    if (labels.length > 0 || DENIED_STDERR_RE.test(errText)) {
        const what = labels.length ? ` (denied: ${labels.join(', ')})` : '';
        return { ok: false, text: `Gemini agent attempted a denied tool in headless mode${what}.`, sessionId: conversationId };
    }

    if (lastResult) {
        if (lastResult.status !== 'SUCCESS') {
            return { ok: false, text: `${String(lastResult.error || lastError || `agy status ${lastResult.status ?? 'unknown'}`)}${stdinNote}`, sessionId: conversationId };
        }
        if (exitCode !== 0) {
            return { ok: false, text: `agy exited with code ${exitCode ?? '?'}: ${errText || '(no stderr)'}${stdinNote}`, sessionId: conversationId };
        }
        const text = String(lastResult.response ?? '').trim();
        if (!text) return { ok: false, text: `Gemini agent returned an empty response.${stdinNote}`, sessionId: conversationId };
        return { ok: true, text, sessionId: conversationId };
    }

    return { ok: false, text: `${String(lastError || `agy exit ${exitCode ?? '?'}: ${errText || '(no output)'}`)}${stdinNote}`, sessionId: conversationId };
}

export function buildAgyWriteSettings(worktreeDir, { stateDir = path.join(os.homedir(), '.local', 'state', 'subagents-mcp') } = {}) {
    if (!worktreeDir) throw new Error('buildAgyWriteSettings requires worktreeDir');
    const normWt = path.resolve(worktreeDir);
    const normState = path.resolve(stateDir);
    const envFiles = listWorktreeEnvFiles(normWt);
    return JSON.stringify({
        toolPermission: 'request-review',
        permissions: {
            allow: [
                `read_file(${normWt}/*)`,
                `write_file(${normWt}/*)`,
            ],
            ask: [],
            deny: [
                `read_file(${normState}/*)`,
                ...envFiles.flatMap((f) => [`read_file(${f})`, `write_file(${f})`]),
                `write_file(${normWt}/.git)`,
                'command(*)',
                'mcp(*)',
                'execute_url(*)',
                'download_url(*)',
                'read_url(*)',
            ],
        },
    });
}

export async function runGemini({
    model,
    cwd,
    prompt,
    resumeId,
    mode = 'chat',
    repoGitDir = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    agyBin = 'agy',
    env = process.env,
    onDelta = null,
    signal = null,
}) {
    if (mode !== 'chat' && mode !== 'write') {
        return { ok: false, text: `Unsupported Gemini runner mode: "${mode}".` };
    }
    const cliTimeoutSec = Math.max(1, Math.floor((timeoutMs / 1000) * CLI_TIMEOUT_FRACTION));
    const settings = mode === 'write' ? buildAgyWriteSettings(cwd) : AGY_SETTINGS;
    const agyArgs = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--model', model,
        '--settings', settings,
        '--print-timeout', `${cliTimeoutSec}s`,
        '--disable-slash-commands',
        ...(resumeId ? ['--conversation', resumeId] : []),
    ];

    let bin = agyBin;
    let args = agyArgs;
    if (mode === 'write') {
        if (!repoGitDir) {
            return { ok: false, text: 'Gemini write mode requires an isolated git worktree (missing repoGitDir).' };
        }
        const bwrap = await probeBwrap({ env });
        if (!bwrap.ok) {
            return { ok: false, text: bwrap.error };
        }
        bin = 'bwrap';
        args = buildBwrapArgs({ bin: agyBin, args: agyArgs, worktreeDir: cwd, repoGitDir, env });
    }

    const onStdoutLine = onDelta ? (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        const delta = ev?.event === 'step_update' && ev.step_update?.step_type === 'agent_response'
            ? ev.step_update.text_delta
            : null;
        if (typeof delta === 'string' && delta.length > 0) onDelta(delta);
    } : null;

    const run = await runSubprocess({
        bin,
        args,
        cwd,
        env,
        stdinText: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
        timeoutMs,
        onStdoutLine,
        signal,
    });
    return parseAgyStream({ ...run, timeoutMs });
}
