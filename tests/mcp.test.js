import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureEmptyCwd } from '../src/env.js';
import { startHttpServer } from '../src/http-server.js';
import { buildMcpServer } from '../src/mcp-server.js';
import { createRegistry } from '../src/registry.js';

const textOf = (res) => JSON.parse(res.content[0].text);
const cleanups = [];

afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
});

function makeTestRegistry() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-mcp-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cwd = ensureEmptyCwd(tmp);
    const calls = [];
    const registry = createRegistry({
        agents: [
            { id: 'gemini-4-neon-high', provider: 'gemini', label: 'Gemini 4 Neon (High)' },
            { id: 'codex', provider: 'codex', label: 'Codex' },
        ],
        cwd,
        runners: {
            gemini: async (req) => {
                calls.push({ provider: 'gemini', ...req });
                return { ok: true, text: `gemini:${req.prompt}:${req.resumeId || 'new'}`, sessionId: 'gem-s1' };
            },
            codex: async (req) => {
                calls.push({ provider: 'codex', ...req });
                return { ok: true, text: `codex:${req.prompt}`, sessionId: 'cdx-s1' };
            },
            claude: async () => ({ ok: true, text: 'unused' }),
        },
    });
    return { registry, calls };
}

describe('subagents-mcp end-to-end (in-memory & Streamable HTTP)', () => {
    it('lists agents, sends multi-turn prompts with resume, and refuses unknown agents', async () => {
        const { registry, calls } = makeTestRegistry();
        const server = buildMcpServer({ registry });
        const [sT, cT] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await Promise.all([server.connect(sT), client.connect(cT)]);
        cleanups.push(async () => { await client.close(); await server.close(); });

        const listed = textOf(await client.callTool({ name: 'list_agents', arguments: {} }));
        assert.deepEqual(listed.agents.map((a) => a.id), ['gemini-4-neon-high', 'codex']);

        const bad = await client.callTool({ name: 'send_to_agent', arguments: { agent: 'unknown', message: 'hi' } });
        assert.equal(bad.isError, true);

        const sent1 = textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'gemini-4-neon-high', message: 'turn 1' } }));
        assert.equal(sent1.status, 'working');

        const rep1 = textOf(await client.callTool({ name: 'get_reply', arguments: { conversation_id: sent1.conversation_id, after: 0, wait_seconds: 5 } }));
        assert.equal(rep1.status, 'answered');
        assert.equal(rep1.replies[0].text, 'gemini:turn 1:new');

        await client.callTool({ name: 'send_to_agent', arguments: { conversation_id: sent1.conversation_id, message: 'turn 2' } });
        const rep2 = textOf(await client.callTool({ name: 'get_reply', arguments: { conversation_id: sent1.conversation_id, after: 1, wait_seconds: 5 } }));
        assert.equal(rep2.replies.length, 2);
        assert.equal(rep2.replies[1].text, 'gemini:turn 2:gem-s1');
        assert.equal(calls[1].resumeId, 'gem-s1');
    });

    it('enforces Bearer token auth on Streamable HTTP /mcp and serves tool calls', async () => {
        const { registry } = makeTestRegistry();
        const token = 'test-secret-token-0123456789';
        await assert.rejects(() => startHttpServer({ registry, port: 0, token: 'short' }), /at least 16/);

        const srv = await startHttpServer({ registry, host: '127.0.0.1', port: 0, token });
        cleanups.push(() => srv.close());

        const health = await fetch(`http://127.0.0.1:${srv.port}/health`);
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true, auth: 'bearer', agents: 2 });

        const unauth = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(unauth.status, 401);

        const transport = new StreamableHTTPClientTransport(new URL(srv.url), {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
        });
        const client = new Client({ name: 'http-test-client', version: '1.0.0' });
        await client.connect(transport);
        cleanups.push(() => client.close());

        const listed = textOf(await client.callTool({ name: 'list_agents', arguments: {} }));
        assert.equal(listed.agents.length, 2);

        const sent = textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'codex', message: 'ping' } }));
        const rep = textOf(await client.callTool({ name: 'get_reply', arguments: { conversation_id: sent.conversation_id, after: 0, wait_seconds: 5 } }));
        assert.equal(rep.replies[0].text, 'codex:ping');
    });

    it('runs cli.js --list when invoked via a bin symlink (npx / npm i -g)', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-bin-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.js');
        const linkPath = path.join(tmp, 'subagents-mcp');
        fs.symlinkSync(cliPath, linkPath);
        const out = execFileSync(process.execPath, [linkPath, '--list'], {
            env: { ...process.env, PATH: tmp },
            encoding: 'utf8',
        });
        const parsed = JSON.parse(out);
        assert.ok(Array.isArray(parsed.agents));
    });
});
