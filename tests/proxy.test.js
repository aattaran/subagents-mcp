import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ensureEmptyCwd } from '../src/env.js';
import { formatMessagesPrompt, resolveModelRoute, startProxyServer } from '../src/proxy.js';
import { runCodex } from '../src/runners/codex.js';
import { AGY_SETTINGS, runGemini } from '../src/runners/gemini.js';

const cleanups = [];

afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
});

function writeFakeCli(dir, name, body) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
    return file;
}

describe('subscription-CLI /v1/messages proxy', () => {
    it('routes legacy slots to Gemini/Codex and passes 5.5 models through to Anthropic', () => {
        assert.equal(resolveModelRoute('claude-opus-5')?.model, 'gemini-4-neon-high');
        assert.equal(resolveModelRoute('claude-opus-5-20260101')?.model, 'gemini-4-neon-high');
        assert.equal(resolveModelRoute('claude-opus-4-7')?.model, 'gemini-4-neon-high');
        assert.equal(resolveModelRoute('claude-sonnet-5')?.model, 'gemini-4-carbon-high');
        assert.equal(resolveModelRoute('claude-haiku-4-5-20251001')?.provider, 'codex');

        // 5.5 models stay unmapped so they pass straight through to Anthropic.
        assert.equal(resolveModelRoute('claude-opus-5-5'), null);
        assert.equal(resolveModelRoute('claude-opus-5-5-20260501'), null);
        assert.equal(resolveModelRoute('claude-sonnet-5-5'), null);
        assert.equal(resolveModelRoute('claude-haiku-5-5'), null);
    });

    it('formats Anthropic messages cleanly and strips <system-reminder> tags', () => {
        const single = formatMessagesPrompt([
            { role: 'user', content: [{ type: 'text', text: '<system-reminder>internal</system-reminder>Say hi' }] },
        ]);
        assert.equal(single, 'Say hi');

        const multi = formatMessagesPrompt([
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
            { role: 'user', content: 'Follow up' },
        ]);
        assert.equal(multi, 'User:\nFirst question\n\nAssistant:\nFirst answer\n\nUser:\nFollow up');
    });

    it('streams Anthropic SSE from fake agy, serves JSON for stream=false, routes Codex, and forwards unmapped models to upstream', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-proxy-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const binDir = path.join(tmp, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const cwd = ensureEmptyCwd(tmp);

        const fakeAgy = writeFakeCli(binDir, 'fake-agy', `
            const fs = require('node:fs');
            const leaked = Object.keys(process.env).filter((k) => /_API_KEY$/i.test(k) || k === 'GOOGLE_APPLICATION_CREDENTIALS');
            if (leaked.length) process.exit(9);
            const sIdx = process.argv.indexOf('--settings');
            if (sIdx === -1 || process.argv[sIdx + 1] !== ${JSON.stringify(AGY_SETTINGS)}) process.exit(8);
            const msg = JSON.parse(fs.readFileSync(0, 'utf8').trim());
            process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello ' } }) + '\\n');
            process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'from Gemini: ' + msg.message.content } }) + '\\n');
            process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'Hello from Gemini: ' + msg.message.content } }) + '\\n');
        `);

        const fakeCodex = writeFakeCli(binDir, 'fake-codex', `
            const fs = require('node:fs');
            if (process.env.OPENAI_API_KEY) process.exit(9);
            const prompt = fs.readFileSync(0, 'utf8').trim();
            process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex says: ' + prompt } }) + '\\n');
        `);

        // Mock upstream Anthropic server to verify pass-through.
        const upstreamSeen = [];
        const upstream = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                upstreamSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ upstream: true, path: req.url }));
            });
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => upstream.close(r)));
        const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

        const proxy = await startProxyServer({
            cwd,
            host: '127.0.0.1',
            port: 0,
            upstreamUrl,
            runners: {
                gemini: (opts) => runGemini({ ...opts, agyBin: fakeAgy, env: { ...process.env, GEMINI_API_KEY: 'nope' } }),
                codex: (opts) => runCodex({ ...opts, codexBin: fakeCodex, env: { ...process.env, OPENAI_API_KEY: 'nope' } }),
            },
            log: () => {},
        });
        cleanups.push(() => proxy.close());

        // 1. /_proxy/routes inspection.
        const routesRes = await fetch(`${proxy.url}/_proxy/routes`);
        assert.equal(routesRes.status, 200);
        const routesBody = await routesRes.json();
        assert.equal(routesBody.mode, 'subscription-only');
        assert.equal(routesBody.routes.length, 3);

        // 2. Streaming mapped Opus 5 -> Gemini 4 Neon via SSE.
        const sseRes = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-opus-5', stream: true, messages: [{ role: 'user', content: 'ping' }] }),
        });
        assert.equal(sseRes.status, 200);
        assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
        const sseText = await sseRes.text();
        assert.match(sseText, /event: message_start/);
        assert.match(sseText, /"text":"Hello "/);
        assert.match(sseText, /"text":"from Gemini: ping"/);
        assert.match(sseText, /event: message_stop/);

        // 3. Non-streaming mapped Haiku 4.5 -> Codex JSON response.
        const jsonRes = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', stream: false, messages: [{ role: 'user', content: 'check' }] }),
        });
        assert.equal(jsonRes.status, 200);
        const jsonBody = await jsonRes.json();
        assert.equal(jsonBody.type, 'message');
        assert.equal(jsonBody.content[0].text, 'Codex says: check');

        // 4. Unmapped Opus 5.5 passes straight through to upstream Anthropic.
        const passRes = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer oauth-user-tok' },
            body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'real claude' }] }),
        });
        assert.equal(passRes.status, 200);
        assert.deepEqual(await passRes.json(), { upstream: true, path: '/v1/messages' });
        assert.equal(upstreamSeen[0].auth, 'Bearer oauth-user-tok');

        // 5. Non-/v1/messages paths pass straight through too.
        const modelsRes = await fetch(`${proxy.url}/v1/models`);
        assert.equal(modelsRes.status, 200);
        assert.deepEqual(await modelsRes.json(), { upstream: true, path: '/v1/models' });

        // 6. Malformed JSON and empty prompt are refused cleanly with 400.
        const badJson = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{not-json',
        });
        assert.equal(badJson.status, 400);

        const emptyMsg = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-opus-5', messages: [] }),
        });
        assert.equal(emptyMsg.status, 400);
    });

    it('surfaces subscription CLI errors cleanly in both SSE and JSON modes', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-proxy-err-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const cwd = ensureEmptyCwd(tmp);

        const proxy = await startProxyServer({
            cwd,
            host: '127.0.0.1',
            port: 0,
            runners: {
                gemini: async () => ({ ok: false, text: 'No cached Antigravity subscription login.' }),
                codex: async () => ({ ok: false, text: 'codex failed' }),
            },
            log: () => {},
        });
        cleanups.push(() => proxy.close());

        const sseErr = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-opus-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(sseErr.status, 200);
        const sseBody = await sseErr.text();
        assert.match(sseBody, /Gemini 4 Neon error/);
        assert.match(sseBody, /No cached Antigravity subscription login/);

        const jsonErr = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-opus-5', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(jsonErr.status, 502);
        const errPayload = await jsonErr.json();
        assert.match(errPayload.error.message, /No cached Antigravity subscription login/);
    });

    it('preserves Anthropic top-level system instructions (string and blocks) and aborts runner on client disconnect', async () => {
        assert.equal(
            formatMessagesPrompt([{ role: 'user', content: 'hi' }], '<system-reminder>skip</system-reminder>Be concise'),
            'System:\nBe concise\n\nUser:\nhi',
        );
        assert.equal(
            formatMessagesPrompt(
                [{ role: 'user', content: 'hi' }],
                [{ type: 'text', text: '<system-reminder>meta</system-reminder>First rule' }, { type: 'text', text: 'Second rule' }],
            ),
            'System:\nFirst rule\n\nSecond rule\n\nUser:\nhi',
        );
        assert.equal(formatMessagesPrompt([], 'System without messages'), '');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-proxy-sys-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const cwd = ensureEmptyCwd(tmp);

        const seen = [];
        let abortedObserved = false;
        let runnerStartedResolve;
        const runnerStarted = new Promise((r) => { runnerStartedResolve = r; });

        const proxy = await startProxyServer({
            cwd,
            host: '127.0.0.1',
            port: 0,
            runners: {
                gemini: async ({ prompt, signal }) => {
                    seen.push(prompt);
                    if (prompt.includes('wait-for-abort')) {
                        runnerStartedResolve();
                        return await new Promise((resolve) => {
                            if (signal?.aborted) {
                                abortedObserved = true;
                                resolve({ ok: false, text: 'aborted' });
                                return;
                            }
                            signal?.addEventListener('abort', () => {
                                abortedObserved = true;
                                resolve({ ok: false, text: 'aborted' });
                            }, { once: true });
                        });
                    }
                    return { ok: true, text: `got:${prompt}` };
                },
                codex: async ({ prompt }) => ({ ok: true, text: prompt }),
            },
            log: () => {},
        });
        cleanups.push(() => proxy.close());

        const res = await fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model: 'claude-opus-5',
                stream: false,
                system: [{ type: 'text', text: 'Reply only in JSON' }],
                messages: [{ role: 'user', content: 'status?' }],
            }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.content[0].text, 'got:System:\nReply only in JSON\n\nUser:\nstatus?');
        assert.equal(seen[0], 'System:\nReply only in JSON\n\nUser:\nstatus?');

        // Verify client disconnect triggers AbortSignal to the active runner.
        const clientAc = new AbortController();
        const streamPromise = fetch(`${proxy.url}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: clientAc.signal,
            body: JSON.stringify({
                model: 'claude-opus-5',
                stream: true,
                messages: [{ role: 'user', content: 'wait-for-abort' }],
            }),
        }).catch(() => {});

        await runnerStarted;
        clientAc.abort();
        await streamPromise;
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(abortedObserved, true);
    });
});
