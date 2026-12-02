// Shared subscription-only environment sanitizer, isolated empty cwd helper,
// and UTF-8-safe bounded subprocess runner.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_STREAM_BYTES = 20 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;

// Hard guarantee: strip every *_API_KEY and cloud ADC credential so spawned CLIs
// can ONLY authenticate via their cached subscription logins ($0 API billing).
const FORBIDDEN_ENV_RE = /(?:_API_KEY$|^GOOGLE_APPLICATION_CREDENTIALS$|^CLAUDECODE$|^CLAUDE_CODE_|^SUBAGENTS_)/i;

export function subscriptionOnlyEnv(env = process.env) {
    return Object.fromEntries(Object.entries(env).filter(([k]) => !FORBIDDEN_ENV_RE.test(k)));
}

export function ensureEmptyCwd(baseDir, name = 'sandbox-cwd') {
    const dir = path.join(baseDir, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    if (fs.readdirSync(dir).length > 0) {
        throw new Error(`Isolated cwd ${dir} must be empty`);
    }
    return dir;
}

export function runSubprocess({ bin, args, cwd, env = process.env, stdinText = null, timeoutMs = DEFAULT_TIMEOUT_MS, onStdoutLine = null, signal = null }) {
    if (!cwd) throw new Error('runSubprocess requires an explicit cwd');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('runSubprocess requires a positive timeoutMs');
    if (signal?.aborted) {
        return Promise.resolve({ spawnError: null, stdout: '', stderr: '', exitCode: null, killed: false, aborted: true, overflowed: false, stdinErr: null });
    }

    return new Promise((resolve) => {
        const child = spawn(bin, args, { cwd, env: subscriptionOnlyEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        let stdout = '';
        let stderr = '';
        let lineBuf = '';
        let stdinErr = null;
        let overflowed = false;
        let killed = false;
        let aborted = false;
        let settled = false;
        let killTimer = null;
        let onAbort = null;

        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            if (signal && onAbort) signal.removeEventListener('abort', onAbort);
            if (onStdoutLine && lineBuf.trim()) {
                try { onStdoutLine(lineBuf.trim()); } catch {}
            }
            resolve(result);
        };

        const terminate = () => {
            if (settled) return;
            child.kill('SIGTERM');
            killTimer = setTimeout(() => {
                if (!settled) child.kill('SIGKILL');
            }, KILL_GRACE_MS);
            killTimer.unref?.();
        };

        if (signal) {
            onAbort = () => {
                aborted = true;
                terminate();
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }

        const timer = setTimeout(() => {
            killed = true;
            terminate();
        }, timeoutMs);
        timer.unref?.();

        const append = (which, text) => {
            if (which === 'stdout') {
                if (stdout.length + text.length > MAX_STREAM_BYTES) {
                    overflowed = true;
                    terminate();
                    return;
                }
                stdout += text;
                if (onStdoutLine) {
                    lineBuf += text;
                    let nl;
                    while ((nl = lineBuf.indexOf('\n')) !== -1) {
                        const line = lineBuf.slice(0, nl).trim();
                        lineBuf = lineBuf.slice(nl + 1);
                        if (line) {
                            try { onStdoutLine(line); } catch {}
                        }
                    }
                }
            } else if (stderr.length + text.length > MAX_STREAM_BYTES) {
                stderr = (stderr + text).slice(-MAX_STREAM_BYTES);
            } else {
                stderr += text;
            }
        };

        child.stdout.on('data', (text) => append('stdout', text));
        child.stderr.on('data', (text) => append('stderr', text));
        child.stdin.on('error', (err) => { stdinErr = err.message; });
        child.on('error', (err) => finish({ spawnError: err.message, stdout, stderr, exitCode: null, killed, aborted, overflowed, stdinErr }));
        child.on('close', (exitCode) => finish({ spawnError: null, stdout, stderr, exitCode, killed, aborted, overflowed, stdinErr }));

        if (stdinText !== null) child.stdin.end(stdinText);
        else child.stdin.end();
    });
}
