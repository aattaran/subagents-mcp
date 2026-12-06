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

    it('publishes server version, instructions, tool annotations, and full parameter descriptions', async () => {
        const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        const { registry } = makeTestRegistry();
        const server = buildMcpServer({ registry });
        const [sT, cT] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'schema-inspector', version: '1.0.0' });
        await Promise.all([server.connect(sT), client.connect(cT)]);
        cleanups.push(async () => { await client.close(); await server.close(); });

        assert.equal(client.getServerVersion()?.version, pkg.version);
        const instructions = client.getInstructions() || '';
        assert.match(instructions, /list_agents/);
        assert.match(instructions, /cancel_conversation/);
        assert.match(instructions, /Ollama/);

        const { tools } = await client.listTools();
        const byName = new Map(tools.map((t) => [t.name, t]));
        assert.deepEqual(
            [...byName.keys()].sort(),
            [
                'build_in_worktree',
                'cancel_conversation',
                'get_reply',
                'get_status',
                'list_agents',
                'list_conversations',
                'remove_worktree',
                'review_diff',
                'send_to_agent',
            ],
        );

        const listAgentsDesc = byName.get('list_agents').description || '';
        assert.match(listAgentsDesc, /Ollama/i);
        assert.match(listAgentsDesc, /kimi/i);
        assert.match(listAgentsDesc, /gemini/i);

        for (const tool of tools) {
            assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} missing readOnlyHint`);
            assert.equal(typeof tool.annotations?.destructiveHint, 'boolean', `${tool.name} missing destructiveHint`);
            assert.equal(typeof tool.annotations?.idempotentHint, 'boolean', `${tool.name} missing idempotentHint`);
            assert.equal(typeof tool.annotations?.openWorldHint, 'boolean', `${tool.name} missing openWorldHint`);
            const props = tool.inputSchema?.properties || {};
            for (const [param, schema] of Object.entries(props)) {
                assert.ok(schema.description && schema.description.length > 5, `${tool.name}.${param} missing description`);
            }
        }
        assert.equal(byName.get('list_agents').annotations.readOnlyHint, true);
        assert.equal(byName.get('get_reply').annotations.readOnlyHint, true);
        assert.equal(byName.get('list_conversations').annotations.readOnlyHint, true);
        assert.equal(byName.get('get_status').annotations.readOnlyHint, true);
        assert.equal(byName.get('review_diff').annotations.readOnlyHint, true);
        assert.equal(byName.get('send_to_agent').annotations.readOnlyHint, false);
        assert.equal(byName.get('build_in_worktree').annotations.readOnlyHint, false);
        assert.equal(byName.get('remove_worktree').annotations.destructiveHint, true);
        assert.equal(byName.get('cancel_conversation').annotations.idempotentHint, true);
    });

    it('lists conversations, reports server status, cancels in-flight & queued runs, and supports resume after cancel', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-lifecycle-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const cwd = ensureEmptyCwd(tmp);

        const pendingRuns = [];
        let abortedCount = 0;
        let startedCount = 0;
        const registry = createRegistry({
            agents: [
                { id: 'gemini-4-neon-high', provider: 'gemini', label: 'Gemini 4 Neon (High)' },
                { id: 'codex', provider: 'codex', label: 'Codex' },
            ],
            cwd,
            runners: {
                gemini: ({ prompt, signal }) => new Promise((resolve) => {
                    startedCount++;
                    if (prompt === 'fast') {
                        resolve({ ok: true, text: 'fast-ok', sessionId: 'gem-fast' });
                        return;
                    }
                    const finish = (res) => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve(res);
                    };
                    const onAbort = () => {
                        abortedCount++;
                        finish({ ok: false, text: 'aborted' });
                    };
                    if (signal?.aborted) {
                        onAbort();
                        return;
                    }
                    signal?.addEventListener('abort', onAbort, { once: true });
                    pendingRuns.push({ prompt, finish });
                }),
                codex: async ({ prompt }) => ({ ok: true, text: `codex:${prompt}`, sessionId: 'cdx-1' }),
            },
        });

        const server = buildMcpServer({ registry });
        const [sT, cT] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'lifecycle-client', version: '1.0.0' });
        await Promise.all([server.connect(sT), client.connect(cT)]);
        cleanups.push(async () => { await client.close(); await server.close(); });

        // 1. Start an answered conversation on codex
        const doneConv = textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'codex', message: 'hello' } }));
        await client.callTool({ name: 'get_reply', arguments: { conversation_id: doneConv.conversation_id, after: 0, wait_seconds: 5 } });

        // 2. Start a long-running gemini turn and verify get_reply wakes immediately on cancel_conversation
        const slowConv = textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'gemini-4-neon-high', message: 'slow-1' } }));
        const statusWhileWorking = textOf(await client.callTool({ name: 'get_status', arguments: {} }));
        assert.equal(statusWhileWorking.ok, true);
        assert.equal(statusWhileWorking.agents.total, 2);
        assert.equal(statusWhileWorking.agents.by_provider.gemini, 1);
        assert.equal(statusWhileWorking.agents.by_provider.codex, 1);
        assert.equal(statusWhileWorking.concurrency.active_runs, 1);
        assert.equal(statusWhileWorking.conversations.working, 1);
        assert.equal(statusWhileWorking.conversations.answered, 1);

        const waitStart = Date.now();
        const waitingReply = client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: slowConv.conversation_id, after: 0, wait_seconds: 20 },
        });
        const cancelled = textOf(await client.callTool({
            name: 'cancel_conversation',
            arguments: { conversation_id: slowConv.conversation_id },
        }));
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.cancelled, true);
        assert.equal(cancelled.cancelled_turns, 1);

        const wokeReply = textOf(await waitingReply);
        assert.equal(wokeReply.status, 'cancelled');
        assert.ok(Date.now() - waitStart < 3000, 'get_reply should wake immediately upon cancellation');
        assert.equal(abortedCount, 1);

        // Idempotent second cancel + unknown conversation error + non-blocking get_reply on cancelled
        const cancelledAgain = textOf(await client.callTool({
            name: 'cancel_conversation',
            arguments: { conversation_id: slowConv.conversation_id },
        }));
        assert.equal(cancelledAgain.cancelled, false);
        assert.equal(cancelledAgain.cancelled_turns, 0);

        const badCancel = await client.callTool({ name: 'cancel_conversation', arguments: { conversation_id: 'c_missing' } });
        assert.equal(badCancel.isError, true);

        const postCancelStart = Date.now();
        const postCancelReply = textOf(await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: slowConv.conversation_id, after: 0, wait_seconds: 20 },
        }));
        assert.equal(postCancelReply.status, 'cancelled');
        assert.ok(Date.now() - postCancelStart < 1000, 'get_reply on already-cancelled conversation must not sleep');

        // 3. list_conversations ordering, filtering, and limit
        const allConvs = textOf(await client.callTool({ name: 'list_conversations', arguments: {} }));
        assert.equal(allConvs.conversations.length, 2);
        assert.equal(allConvs.conversations[0].conversation_id, slowConv.conversation_id);
        const onlyAnswered = textOf(await client.callTool({ name: 'list_conversations', arguments: { status: 'answered', limit: 1 } }));
        assert.equal(onlyAnswered.conversations.length, 1);
        assert.equal(onlyAnswered.conversations[0].conversation_id, doneConv.conversation_id);
        assert.equal(onlyAnswered.conversations[0].reply_count, 1);

        // 4. Resume a cancelled conversation cleanly
        await client.callTool({ name: 'send_to_agent', arguments: { conversation_id: slowConv.conversation_id, message: 'fast' } });
        const resumed = textOf(await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: slowConv.conversation_id, after: 0, wait_seconds: 5 },
        }));
        assert.equal(resumed.status, 'answered');
        assert.equal(resumed.replies[0].text, 'fast-ok');

        // 5. Fill all 4 concurrency slots, queue a 5th, cancel the queued 5th before it starts
        pendingRuns.length = 0;
        const startsBefore = startedCount;
        const blockers = [];
        for (let i = 0; i < 4; i++) {
            blockers.push(textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'gemini-4-neon-high', message: `block-${i}` } })));
        }
        const queued = textOf(await client.callTool({ name: 'send_to_agent', arguments: { agent: 'gemini-4-neon-high', message: 'queued-5th' } }));
        // Wait one microtask tick so all 4 enter the runner and the 5th sits in slotQueue
        await new Promise((r) => setTimeout(r, 10));
        const busyStatus = textOf(await client.callTool({ name: 'get_status', arguments: {} }));
        assert.equal(busyStatus.concurrency.active_runs, 4);
        assert.equal(busyStatus.concurrency.queued_runs, 1);

        const cancelQueued = textOf(await client.callTool({ name: 'cancel_conversation', arguments: { conversation_id: queued.conversation_id } }));
        assert.equal(cancelQueued.cancelled, true);
        assert.equal(startedCount - startsBefore, 4, 'queued run must not start after cancellation');

        for (const p of pendingRuns) p.finish({ ok: true, text: `done:${p.prompt}` });
        await registry.settled();

        const finalStatus = textOf(await client.callTool({ name: 'get_status', arguments: {} }));
        assert.equal(finalStatus.concurrency.active_runs, 0);
        assert.equal(finalStatus.concurrency.queued_runs, 0);
        assert.equal(finalStatus.agents.busy, 0);
    });
});
