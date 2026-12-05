// Agent registry and bounded conversation store for subscription-backed CLI agents.
// Discovers available local CLIs once at startup, serializes turns per conversation so multi-turn
// resume stays consistent, and wakes get_reply waiters as soon as a turn completes.

import crypto from 'node:crypto';
import { DEFAULT_TIMEOUT_MS } from './env.js';
import { discoverClaudeAgents, runClaude } from './runners/claude.js';
import { discoverCodexAgents, runCodex } from './runners/codex.js';
import { discoverGeminiModels, runGemini } from './runners/gemini.js';
import { discoverGeminiCliAgents, runGeminiCli } from './runners/gemini-cli.js';
import { discoverKimiAgents, runKimi } from './runners/kimi.js';
import { discoverOllamaModels, runOllama } from './runners/ollama.js';

const MAX_CONVERSATIONS = 200;
const MAX_CONCURRENT_RUNS = 4;

export async function discoverAllAgents({ env = process.env, log = console.warn } = {}) {
    const [gemini, geminiCli, codex, claude, kimi, ollama] = await Promise.all([
        discoverGeminiModels({ env, log }),
        discoverGeminiCliAgents({ env, log }),
        discoverCodexAgents({ env, log }),
        discoverClaudeAgents({ env, log }),
        discoverKimiAgents({ env, log }),
        discoverOllamaModels({ log }),
    ]);
    return [...gemini, ...geminiCli, ...codex, ...claude, ...kimi, ...ollama];
}

export function createRegistry({
    agents,
    cwd,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    runners = {
        gemini: runGemini,
        'gemini-cli': runGeminiCli,
        codex: runCodex,
        claude: runClaude,
        kimi: runKimi,
        ollama: runOllama,
    },
    now = Date.now,
}) {
    if (!cwd) throw new Error('createRegistry requires an isolated empty cwd');
    const agentsById = new Map();
    for (const agent of agents) {
        if (!agent?.id || !agent?.provider || !runners[agent.provider]) {
            throw new Error(`Invalid agent definition: ${JSON.stringify(agent)}`);
        }
        if (agentsById.has(agent.id)) {
            throw new Error(`Duplicate agent id "${agent.id}"`);
        }
        agentsById.set(agent.id, { id: agent.id, provider: agent.provider, label: String(agent.label || agent.id) });
    }

    const startedAt = now();
    const conversations = new Map(); // id -> { id, agent, provider, sessionId, status, replies, createdAt, updatedAt, activeTurns }
    const waiters = new Map(); // id -> Set<() => void>
    const convChains = new Map(); // id -> Promise<void>
    const activeByAgent = new Map(); // agentId -> count
    let running = 0;
    const slotQueue = [];

    function notify(id) {
        for (const resolve of waiters.get(id) || []) resolve();
        waiters.delete(id);
    }

    function releaseSlot() {
        while (slotQueue.length > 0) {
            const next = slotQueue.shift();
            if (next.signal?.aborted) continue;
            next.grant();
            return;
        }
        running--;
    }

    async function withSlot(fn, signal) {
        if (signal?.aborted) return;
        if (running >= MAX_CONCURRENT_RUNS) {
            const acquired = await new Promise((resolve) => {
                const entry = {
                    signal,
                    grant: () => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve(true);
                    },
                };
                const onAbort = () => {
                    const idx = slotQueue.indexOf(entry);
                    if (idx !== -1) slotQueue.splice(idx, 1);
                    resolve(false);
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                slotQueue.push(entry);
            });
            if (!acquired) return;
        } else {
            running++;
        }
        try {
            if (!signal?.aborted) await fn();
        } finally {
            releaseSlot();
        }
    }

    function evictOldestConversation() {
        let victim = null;
        for (const [id, c] of conversations) {
            if (c.status !== 'working') {
                victim = id;
                break;
            }
        }
        if (victim === null) victim = conversations.keys().next().value;
        if (victim !== undefined) {
            conversations.delete(victim);
            convChains.delete(victim);
            notify(victim);
        }
    }

    function listAgents() {
        return [...agentsById.values()].map((a) => ({
            id: a.id,
            provider: a.provider,
            label: a.label,
            busy: (activeByAgent.get(a.id) || 0) > 0,
        }));
    }

    function send({ agentId, message, conversationId }) {
        let conv;
        if (conversationId) {
            conv = conversations.get(conversationId);
            if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
            if (agentId && agentId !== conv.agent) {
                return { ok: false, error: `Conversation "${conversationId}" belongs to "${conv.agent}", not "${agentId}".` };
            }
        } else {
            const spec = agentsById.get(agentId);
            if (!spec) {
                const known = [...agentsById.keys()].join(', ') || '(none discovered)';
                return { ok: false, error: `Unknown agent "${agentId}". Available: ${known}` };
            }
            if (conversations.size >= MAX_CONVERSATIONS) {
                evictOldestConversation();
            }
            const id = `c_${crypto.randomBytes(9).toString('base64url')}`;
            const ts = now();
            conv = {
                id,
                agent: spec.id,
                provider: spec.provider,
                sessionId: undefined,
                status: 'working',
                replies: [],
                createdAt: ts,
                updatedAt: ts,
                activeTurns: new Set(),
            };
            conversations.set(id, conv);
        }

        const turn = { ac: new AbortController(), cancelled: false };
        conv.activeTurns.add(turn);
        conv.status = 'working';
        conv.updatedAt = now();
        conversations.delete(conv.id);
        conversations.set(conv.id, conv);
        activeByAgent.set(conv.agent, (activeByAgent.get(conv.agent) || 0) + 1);

        const prev = convChains.get(conv.id) || Promise.resolve();
        const runTurn = prev.then(() => withSlot(async () => {
            if (turn.cancelled || turn.ac.signal.aborted) return;
            const runner = runners[conv.provider];
            let outcome;
            try {
                outcome = await runner({
                    model: conv.agent,
                    cwd,
                    prompt: message,
                    resumeId: conv.sessionId,
                    timeoutMs,
                    signal: turn.ac.signal,
                });
            } catch (err) {
                outcome = { ok: false, text: `Runner crashed: ${err.message}` };
            }
            if (outcome?.sessionId) conv.sessionId = outcome.sessionId;
            if (turn.cancelled || turn.ac.signal.aborted) return;
            conv.replies.push({
                from: conv.agent,
                text: String(outcome.text ?? ''),
                ok: Boolean(outcome.ok),
                at: new Date(now()).toISOString(),
            });
            conv.updatedAt = now();
        }, turn.ac.signal)).finally(() => {
            conv.activeTurns.delete(turn);
            const left = (activeByAgent.get(conv.agent) || 1) - 1;
            if (left <= 0) activeByAgent.delete(conv.agent);
            else activeByAgent.set(conv.agent, left);
            if (!turn.cancelled) {
                if (conv.activeTurns.size === 0) {
                    conv.status = 'answered';
                    conv.updatedAt = now();
                }
                notify(conv.id);
            }
        });

        convChains.set(conv.id, runTurn);
        return { ok: true, conversation_id: conv.id, agent: conv.agent, status: 'working' };
    }

    async function getReply({ conversationId, after = 0, waitSeconds = 20 }) {
        const conv = conversations.get(conversationId);
        if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
        if (conv.status === 'working' && conv.replies.length <= after && waitSeconds > 0) {
            await new Promise((resolve) => {
                const set = waiters.get(conversationId) || new Set();
                const done = () => {
                    clearTimeout(timer);
                    set.delete(done);
                    resolve();
                };
                const timer = setTimeout(done, waitSeconds * 1000);
                timer.unref?.();
                set.add(done);
                waiters.set(conversationId, set);
            });
        }
        return {
            ok: true,
            conversation_id: conv.id,
            agent: conv.agent,
            provider: conv.provider,
            status: conv.status,
            replies: conv.replies,
        };
    }

    function listConversations({ status, limit = 50 } = {}) {
        const out = [];
        for (const c of [...conversations.values()].reverse()) {
            if (status && c.status !== status) continue;
            out.push({
                conversation_id: c.id,
                agent: c.agent,
                provider: c.provider,
                status: c.status,
                reply_count: c.replies.length,
                created_at: new Date(c.createdAt).toISOString(),
                updated_at: new Date(c.updatedAt).toISOString(),
            });
            if (out.length >= limit) break;
        }
        return out;
    }

    function cancelConversation(conversationId) {
        const conv = conversations.get(conversationId);
        if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
        let cancelledTurns = 0;
        for (const turn of conv.activeTurns) {
            if (turn.cancelled) continue;
            turn.cancelled = true;
            turn.ac.abort();
            cancelledTurns++;
        }
        if (cancelledTurns > 0) {
            conv.status = 'cancelled';
            conv.updatedAt = now();
            notify(conv.id);
        }
        return {
            ok: true,
            conversation_id: conv.id,
            agent: conv.agent,
            status: conv.status,
            cancelled: cancelledTurns > 0,
            cancelled_turns: cancelledTurns,
        };
    }

    function getStatus() {
        const byProvider = {};
        for (const a of agentsById.values()) {
            byProvider[a.provider] = (byProvider[a.provider] || 0) + 1;
        }
        const convCounts = { total: conversations.size, working: 0, answered: 0, cancelled: 0 };
        for (const c of conversations.values()) {
            if (c.status in convCounts) convCounts[c.status]++;
        }
        return {
            ok: true,
            uptime_seconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
            agents: {
                total: agentsById.size,
                busy: activeByAgent.size,
                by_provider: byProvider,
            },
            concurrency: {
                active_runs: running,
                queued_runs: slotQueue.length,
                max_concurrent_runs: MAX_CONCURRENT_RUNS,
            },
            conversations: convCounts,
        };
    }

    function settled() {
        return Promise.all([...convChains.values()]);
    }

    return { listAgents, send, getReply, listConversations, cancelConversation, getStatus, settled };
}
