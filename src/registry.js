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

    const conversations = new Map(); // id -> { id, agent, provider, sessionId, status, replies, createdAt }
    const waiters = new Map(); // id -> Set<() => void>
    const convChains = new Map(); // id -> Promise<void>
    const activeByAgent = new Map(); // agentId -> count
    let running = 0;
    const slotQueue = [];

    function notify(id) {
        for (const resolve of waiters.get(id) || []) resolve();
        waiters.delete(id);
    }

    async function withSlot(fn) {
        if (running >= MAX_CONCURRENT_RUNS) {
            await new Promise((resolve) => slotQueue.push(resolve));
        }
        running++;
        try {
            return await fn();
        } finally {
            running--;
            slotQueue.shift()?.();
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
                const oldest = conversations.keys().next().value;
                conversations.delete(oldest);
                convChains.delete(oldest);
            }
            const id = `c_${crypto.randomBytes(9).toString('base64url')}`;
            conv = {
                id,
                agent: spec.id,
                provider: spec.provider,
                sessionId: undefined,
                status: 'working',
                replies: [],
                createdAt: now(),
            };
            conversations.set(id, conv);
        }

        conv.status = 'working';
        activeByAgent.set(conv.agent, (activeByAgent.get(conv.agent) || 0) + 1);

        const prev = convChains.get(conv.id) || Promise.resolve();
        const runTurn = prev.then(() => withSlot(async () => {
            const runner = runners[conv.provider];
            let outcome;
            try {
                outcome = await runner({
                    model: conv.agent,
                    cwd,
                    prompt: message,
                    resumeId: conv.sessionId,
                    timeoutMs,
                });
            } catch (err) {
                outcome = { ok: false, text: `Runner crashed: ${err.message}` };
            }
            if (outcome.sessionId) conv.sessionId = outcome.sessionId;
            conv.replies.push({
                from: conv.agent,
                text: String(outcome.text ?? ''),
                ok: Boolean(outcome.ok),
                at: new Date(now()).toISOString(),
            });
            conv.status = 'answered';
            notify(conv.id);
        })).finally(() => {
            const left = (activeByAgent.get(conv.agent) || 1) - 1;
            if (left <= 0) activeByAgent.delete(conv.agent);
            else activeByAgent.set(conv.agent, left);
        });

        convChains.set(conv.id, runTurn);
        return { ok: true, conversation_id: conv.id, agent: conv.agent, status: 'working' };
    }

    async function getReply({ conversationId, after = 0, waitSeconds = 20 }) {
        const conv = conversations.get(conversationId);
        if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
        if (conv.replies.length <= after && waitSeconds > 0) {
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

    function settled() {
        return Promise.all([...convChains.values()]);
    }

    return { listAgents, send, getReply, settled };
}
