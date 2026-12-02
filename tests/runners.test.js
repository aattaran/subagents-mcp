import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ensureEmptyCwd } from '../src/env.js';
import { runClaude } from '../src/runners/claude.js';
import { runCodex } from '../src/runners/codex.js';
import { AGY_SETTINGS, discoverGeminiModels, parseAgyStream, parseGeminiModels, runGemini } from '../src/runners/gemini.js';
import { runGeminiCli } from '../src/runners/gemini-cli.js';
import { runKimi } from '../src/runners/kimi.js';
import { discoverOllamaModels, runOllama } from '../src/runners/ollama.js';

let tmpDir;
let binDir;
let cwd;

function writeFakeCli(name, body) {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
    return file;
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-runners-'));
    binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    cwd = ensureEmptyCwd(tmpDir);
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Gemini (agy) runner', () => {
    it('parses only gemini-* models and strips ANSI/spinner escapes', () => {
        const raw = [
            '\r\u001b[36m⠋ Fetching...\u001b[0m\rgemini-4-neon-high  Gemini 4 Neon (High)',
            'gemini-4-carbon-high   Gemini 4 Carbon (High)',
            'gemini-4-neon-high     Duplicate Ignored',
            'claude-opus-5-5-high   Claude Ignored',
        ].join('\n');
        assert.deepEqual(parseGeminiModels(raw), [
            { id: 'gemini-4-neon-high', provider: 'gemini', label: 'Gemini 4 Neon (High)' },
            { id: 'gemini-4-carbon-high', provider: 'gemini', label: 'Gemini 4 Carbon (High)' },
        ]);
    });

    it('returns [] and logs once when agy is missing', async () => {
        const logs = [];
        const models = await discoverGeminiModels({ agyBin: path.join(binDir, 'missing-agy'), log: (m) => logs.push(m) });
        assert.deepEqual(models, []);
        assert.equal(logs.length, 1);
    });

    it('strips all *_API_KEY & ADC, pins 7 deny rules, preserves split UTF-8, and resumes conversation_id', async () => {
        const fake = writeFakeCli('fake-agy', `
            const fs = require('node:fs');
            const msg = JSON.parse(fs.readFileSync(0, 'utf8').trim());
            const leaked = Object.keys(process.env).filter((k) => /_API_KEY$/i.test(k) || k === 'GOOGLE_APPLICATION_CREDENTIALS');
            if (leaked.length) { console.error('LEAKED:' + leaked.join(',')); process.exit(1); }
            if (process.argv.includes('--dangerously-skip-permissions')) { console.error('FORBIDDEN'); process.exit(1); }
            const convIdx = process.argv.indexOf('--conversation');
            const convId = convIdx !== -1 ? process.argv[convIdx + 1] : 'agy-c-1';
            const payload = Buffer.from(
                JSON.stringify({
                    event: 'result',
                    result: {
                        conversation_id: convId,
                        status: 'SUCCESS',
                        response: JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), text: msg.message.content + ' 🚀' })
                    }
                }) + '\\n',
                'utf8'
            );
            const pos = payload.indexOf(Buffer.from('🚀', 'utf8'));
            process.stdout.write(payload.subarray(0, pos + 2));
            setTimeout(() => { process.stdout.write(payload.subarray(pos + 2)); process.exit(0); }, 15);
        `);

        const first = await runGemini({
            model: 'gemini-4-neon-high',
            cwd,
            prompt: 'hello',
            agyBin: fake,
            env: { ...process.env, GEMINI_API_KEY: 'no', GOOGLE_API_KEY: 'no', GOOGLE_APPLICATION_CREDENTIALS: '/no' },
        });
        assert.equal(first.ok, true);
        assert.equal(first.sessionId, 'agy-c-1');
        const parsed = JSON.parse(first.text);
        assert.equal(parsed.cwd, cwd);
        assert.equal(parsed.text, 'hello 🚀');
        assert.equal(parsed.argv.includes('--dangerously-skip-permissions'), false);
        const sIdx = parsed.argv.indexOf('--settings');
        assert.notEqual(sIdx, -1);
        assert.equal(parsed.argv[sIdx + 1], AGY_SETTINGS);

        const second = await runGemini({ model: 'gemini-4-neon-high', cwd, prompt: 'next', resumeId: first.sessionId, agyBin: fake });
        assert.equal(second.ok, true);
        const parsed2 = JSON.parse(second.text);
        assert.equal(parsed2.argv[parsed2.argv.indexOf('--conversation') + 1], 'agy-c-1');
    });

    it('treats denied_actions (object/string) and tool-deny step_update errors as ok=false', () => {
        const objDenied = parseAgyStream({
            stdout: JSON.stringify({
                event: 'result',
                result: { conversation_id: 'c1', status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] },
            }),
            stderr: '',
            exitCode: 0,
            killed: false,
            timeoutMs: 60_000,
        });
        assert.equal(objDenied.ok, false);
        assert.match(objDenied.text, /RunCommand/);
        assert.equal(objDenied.text.includes('[object Object]'), false);

        const stepDenied = parseAgyStream({
            stdout: [
                JSON.stringify({
                    event: 'step_update',
                    step_update: {
                        conversation_id: 'c2',
                        step_type: 'tool',
                        state: 'ERROR',
                        tool_name: 'run_command',
                        tool_info: { error: { message: 'Permission denied. Matches user-configured deny rule.' } },
                    },
                }),
                JSON.stringify({ event: 'result', result: { conversation_id: 'c2', status: 'SUCCESS', response: 'Blocked.' } }),
            ].join('\n'),
            stderr: '',
            exitCode: 0,
            killed: false,
            timeoutMs: 60_000,
        });
        assert.equal(stepDenied.ok, false);
        assert.match(stepDenied.text, /run_command/);
    });
});

describe('Codex and Claude runners', () => {
    it('runs codex in read-only sandbox, strips OPENAI_API_KEY, and resumes by thread_id', async () => {
        const fake = writeFakeCli('fake-codex', `
            const fs = require('node:fs');
            if (process.env.OPENAI_API_KEY) process.exit(9);
            const prompt = fs.readFileSync(0, 'utf8').trim();
            const isResume = process.argv[3] === 'resume';
            const tid = isResume ? process.argv[process.argv.length - 2] : 'codex-t-1';
            process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ argv: process.argv.slice(2), prompt }) } }) + '\\n');
        `);

        const r1 = await runCodex({ cwd, prompt: 'review this', codexBin: fake, env: { ...process.env, OPENAI_API_KEY: 'nope' } });
        assert.equal(r1.ok, true);
        assert.equal(r1.sessionId, 'codex-t-1');
        const p1 = JSON.parse(r1.text);
        assert.equal(p1.argv.includes('--sandbox'), true);
        assert.equal(p1.argv[p1.argv.indexOf('--sandbox') + 1], 'read-only');

        const r2 = await runCodex({ cwd, prompt: 'follow up', resumeId: r1.sessionId, codexBin: fake });
        assert.equal(r2.ok, true);
        const p2 = JSON.parse(r2.text);
        assert.equal(p2.argv[1], 'resume');
        assert.equal(p2.argv.includes('codex-t-1'), true);
    });

    it('runs claude in plan mode, strips ANTHROPIC_API_KEY, and resumes by session_id', async () => {
        const fake = writeFakeCli('fake-claude', `
            if (process.env.ANTHROPIC_API_KEY) process.exit(9);
            const pIdx = process.argv.indexOf('-p');
            const rIdx = process.argv.indexOf('--resume');
            const sid = rIdx !== -1 ? process.argv[rIdx + 1] : 'claude-s-1';
            process.stdout.write(JSON.stringify({ is_error: false, session_id: sid, result: JSON.stringify({ argv: process.argv.slice(2), prompt: process.argv[pIdx + 1] }) }));
        `);

        const r1 = await runClaude({ cwd, prompt: 'hi claude', claudeBin: fake, env: { ...process.env, ANTHROPIC_API_KEY: 'nope' } });
        assert.equal(r1.ok, true);
        assert.equal(r1.sessionId, 'claude-s-1');
        const p1 = JSON.parse(r1.text);
        assert.equal(p1.argv[p1.argv.indexOf('--permission-mode') + 1], 'plan');

        const r2 = await runClaude({ cwd, prompt: 'again', resumeId: r1.sessionId, claudeBin: fake });
        assert.equal(r2.ok, true);
        const p2 = JSON.parse(r2.text);
        assert.equal(p2.argv[p2.argv.indexOf('--resume') + 1], 'claude-s-1');
    });
});

describe('Kimi, Gemini CLI, and Ollama (DeepSeek/Qwen/GLM) runners', () => {
    it('runs kimi in plan mode, strips KIMI_API_KEY & MOONSHOT_API_KEY, and resumes by session_id', async () => {
        const fake = writeFakeCli('fake-kimi', `
            if (process.env.KIMI_API_KEY || process.env.MOONSHOT_API_KEY) process.exit(9);
            const sIdx = process.argv.indexOf('--session');
            const pIdx = process.argv.indexOf('--prompt');
            const sid = sIdx !== -1 ? process.argv[sIdx + 1] : 'kimi-s-1';
            process.stdout.write(JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), prompt: process.argv[pIdx + 1] }) }] }) + '\\n');
            process.stdout.write(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: sid }) + '\\n');
        `);

        const r1 = await runKimi({ cwd, prompt: 'hi kimi', kimiBin: fake, env: { ...process.env, KIMI_API_KEY: 'nope', MOONSHOT_API_KEY: 'nope' } });
        assert.equal(r1.ok, true);
        assert.equal(r1.sessionId, 'kimi-s-1');
        const p1 = JSON.parse(r1.text);
        assert.equal(p1.argv.includes('--plan'), true);
        assert.equal(p1.argv[p1.argv.indexOf('--output-format') + 1], 'stream-json');

        const r2 = await runKimi({ cwd, prompt: 'next', resumeId: r1.sessionId, kimiBin: fake });
        assert.equal(r2.ok, true);
        const p2 = JSON.parse(r2.text);
        assert.equal(p2.argv[p2.argv.indexOf('--session') + 1], 'kimi-s-1');
    });

    it('runs gemini CLI in plan mode, strips GEMINI_API_KEY, and resumes by sessionId', async () => {
        const fake = writeFakeCli('fake-gemini', `
            if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) process.exit(9);
            const rIdx = process.argv.indexOf('--resume');
            const pIdx = process.argv.indexOf('--prompt');
            const sid = rIdx !== -1 ? process.argv[rIdx + 1] : 'gem-s-1';
            process.stdout.write(JSON.stringify({ type: 'init', sessionId: sid }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: JSON.stringify({ argv: process.argv.slice(2), prompt: process.argv[pIdx + 1] }) }) + '\\n');
        `);

        const r1 = await runGeminiCli({ cwd, prompt: 'hi gemini cli', geminiBin: fake, env: { ...process.env, GEMINI_API_KEY: 'nope', GOOGLE_API_KEY: 'nope' } });
        assert.equal(r1.ok, true);
        assert.equal(r1.sessionId, 'gem-s-1');
        const p1 = JSON.parse(r1.text);
        assert.equal(p1.argv[p1.argv.indexOf('--approval-mode') + 1], 'plan');

        const r2 = await runGeminiCli({ cwd, prompt: 'again', resumeId: r1.sessionId, geminiBin: fake });
        assert.equal(r2.ok, true);
        const p2 = JSON.parse(r2.text);
        assert.equal(p2.argv[p2.argv.indexOf('--resume') + 1], 'gem-s-1');
    });

    it('discovers local Ollama models (DeepSeek/Qwen/GLM), blocks non-loopback hosts, and preserves multi-turn chat', async () => {
        const remote = await discoverOllamaModels({ baseUrl: 'https://evil.example.com', log: () => {} });
        assert.deepEqual(remote, []);

        const seenBodies = [];
        const fakeFetch = async (url, opts) => {
            if (url.endsWith('/api/tags')) {
                return {
                    ok: true,
                    json: async () => ({ models: [{ name: 'deepseek-r1:14b' }, { name: 'qwen3-coder:latest' }] }),
                };
            }
            const body = JSON.parse(opts.body);
            seenBodies.push(body);
            return {
                ok: true,
                json: async () => ({ message: { role: 'assistant', content: `reply:${body.model}:${body.messages.length}` } }),
            };
        };

        const models = await discoverOllamaModels({ fetchImpl: fakeFetch });
        assert.deepEqual(models.map((m) => m.id), ['ollama:deepseek-r1:14b', 'ollama:qwen3-coder:latest']);

        const t1 = await runOllama({ model: 'ollama:deepseek-r1:14b', prompt: 'turn 1', fetchImpl: fakeFetch });
        assert.equal(t1.ok, true);
        assert.equal(t1.text, 'reply:deepseek-r1:14b:1');
        assert.ok(t1.sessionId);

        const t2 = await runOllama({ model: 'ollama:deepseek-r1:14b', prompt: 'turn 2', resumeId: t1.sessionId, fetchImpl: fakeFetch });
        assert.equal(t2.ok, true);
        assert.equal(t2.text, 'reply:deepseek-r1:14b:3');
        assert.equal(seenBodies[1].messages.length, 3);
    });
});
