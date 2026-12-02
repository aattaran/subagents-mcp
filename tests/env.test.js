import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ensureEmptyCwd, runSubprocess, subscriptionOnlyEnv } from '../src/env.js';

const tmpDirs = [];

afterEach(() => {
    while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe('env sanitization & isolated cwd', () => {
    it('strips every *_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and internal vars', () => {
        const cleaned = subscriptionOnlyEnv({
            PATH: '/usr/bin',
            HOME: '/home/example',
            GEMINI_API_KEY: 's1',
            GOOGLE_API_KEY: 's2',
            OPENAI_API_KEY: 's3',
            ANTHROPIC_API_KEY: 's4',
            OPENROUTER_API_KEY: 's5',
            CUSTOM_PROVIDER_API_KEY: 's6',
            GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
            CLAUDECODE: '1',
            CLAUDE_CODE_SESSION_ID: 'sess-1',
            SUBAGENTS_TOKEN: 'tok',
        });
        assert.deepEqual(cleaned, { PATH: '/usr/bin', HOME: '/home/example' });
    });

    it('creates an empty 0700 directory and refuses loudly if non-empty', () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-env-'));
        tmpDirs.push(base);
        const dir = ensureEmptyCwd(base);
        const st = fs.statSync(dir);
        assert.equal(st.isDirectory(), true);
        assert.equal(st.mode & 0o777, 0o700);
        assert.deepEqual(fs.readdirSync(dir), []);

        fs.writeFileSync(path.join(dir, 'stray.txt'), 'nope');
        assert.throws(() => ensureEmptyCwd(base), /must be empty/);
    });

    it('aborts an active subprocess cleanly when AbortSignal fires', async () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-abort-'));
        tmpDirs.push(base);
        const cwd = ensureEmptyCwd(base);
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);

        const res = await runSubprocess({
            bin: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            cwd,
            timeoutMs: 10_000,
            signal: ac.signal,
        });
        assert.equal(res.aborted, true);
        assert.equal(res.killed, false);
    });
});
