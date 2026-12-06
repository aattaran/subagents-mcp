// Agent registry and bounded conversation store for subscription-backed CLI agents.
// Discovers available local CLIs once at startup, serializes turns per conversation so multi-turn
// resume stays consistent, supports isolated git-worktree builds and cross-family adversarial
// diff reviews, and wakes get_reply waiters as soon as a turn completes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_TIMEOUT_MS } from './env.js';
import {
    WRITE_CAPABLE_PROVIDERS,
    buildReviewPrompt,
    parseReviewVerdict,
    providerFamily,
} from './review.js';
import { discoverClaudeAgents, runClaude } from './runners/claude.js';
import { discoverCodexAgents, runCodex } from './runners/codex.js';
import { discoverGeminiModels, runGemini } from './runners/gemini.js';
import { discoverGeminiCliAgents, runGeminiCli } from './runners/gemini-cli.js';
import { discoverKimiAgents, runKimi } from './runners/kimi.js';
import { discoverOllamaModels, runOllama } from './runners/ollama.js';
import {
    MAX_WORKTREES,
    assertAllowedRepo,
    collectGitDiff,
    createWorktree,
    removeWorktree as removeWorktreeDir,
    verifyWorktree,
} from './worktree.js';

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
    worktreesDir = null,
    allowedRepos = new Map(),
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
    log = console.error,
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
        agentsById.set(agent.id, {
            id: agent.id,
            provider: agent.provider,
            family: providerFamily(agent.provider, agent.id),
            write_capable: WRITE_CAPABLE_PROVIDERS.has(agent.provider),
            label: String(agent.label || agent.id),
        });
    }

    const startedAt = now();
    const conversations = new Map();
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
            if (c.status !== 'working' && !(c.worktree && !c.worktree.removed)) {
                victim = id;
                break;
            }
        }
        if (victim === null) {
            for (const [id, c] of conversations) {
                if (c.status !== 'working') {
                    victim = id;
                    break;
                }
            }
        }
        if (victim === null) victim = conversations.keys().next().value;
        if (victim !== undefined) {
            conversations.delete(victim);
            convChains.delete(victim);
            notify(victim);
        }
    }

    function enqueueTurn(conv, { prompt, runCwd, mode = 'chat', repoGitDir = null, onOutcome = null }) {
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
                    cwd: runCwd,
                    prompt,
                    resumeId: conv.sessionId,
                    mode,
                    repoGitDir,
                    timeoutMs,
                    signal: turn.ac.signal,
                });
            } catch (err) {
                outcome = { ok: false, text: `Runner crashed: ${err.message}` };
            }
            if (outcome?.sessionId) conv.sessionId = outcome.sessionId;
            if (turn.cancelled || turn.ac.signal.aborted) return;

            const reply = {
                from: conv.agent,
                text: String(outcome.text ?? ''),
                ok: Boolean(outcome.ok),
                at: new Date(now()).toISOString(),
            };
            if (onOutcome) {
                await onOutcome(outcome, reply);
            }
            conv.replies.push(reply);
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
    }

    function listAgents() {
        return [...agentsById.values()].map((a) => ({
            id: a.id,
            provider: a.provider,
            family: a.family,
            write_capable: a.write_capable,
            label: a.label,
            busy: (activeByAgent.get(a.id) || 0) > 0,
        }));
    }

    function send({ agentId, message, conversationId }) {
        let conv;
        if (conversationId) {
            conv = conversations.get(conversationId);
            if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
            if (conv.kind === 'build') {
                return { ok: false, error: `Conversation "${conversationId}" is an isolated worktree build. Continue it with build_in_worktree(conversation_id="${conversationId}").` };
            }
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
                kind: 'chat',
                agent: spec.id,
                provider: spec.provider,
                family: spec.family,
                sessionId: undefined,
                status: 'working',
                replies: [],
                createdAt: ts,
                updatedAt: ts,
                activeTurns: new Set(),
            };
            conversations.set(id, conv);
        }

        enqueueTurn(conv, { prompt: message, runCwd: cwd, mode: 'chat' });
        return { ok: true, conversation_id: conv.id, agent: conv.agent, status: 'working' };
    }

    async function buildInWorktree({ agentId, message, repoPath, baseRef = 'HEAD', conversationId }) {
        if (!worktreesDir) {
            return { ok: false, error: 'Worktree builds are not configured on this server (missing worktreesDir).' };
        }
        let conv;
        if (conversationId) {
            conv = conversations.get(conversationId);
            if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
            if (conv.kind !== 'build' || !conv.worktree) {
                return { ok: false, error: `Conversation "${conversationId}" is not a worktree build conversation.` };
            }
            if (conv.worktree.removed) {
                return { ok: false, error: `Worktree for conversation "${conversationId}" was already removed; start a new build_in_worktree.` };
            }
            if (agentId && agentId !== conv.agent) {
                return { ok: false, error: `Conversation "${conversationId}" belongs to "${conv.agent}", not "${agentId}".` };
            }
            try {
                await verifyWorktree({ repoDir: conv.worktree.repoPath, worktreeDir: conv.worktree.path });
            } catch (err) {
                return { ok: false, error: err.message };
            }
        } else {
            const spec = agentsById.get(agentId);
            if (!spec) {
                const known = [...agentsById.keys()].join(', ') || '(none discovered)';
                return { ok: false, error: `Unknown agent "${agentId}". Available: ${known}` };
            }
            if (!spec.write_capable) {
                const writers = [...agentsById.values()].filter((a) => a.write_capable).map((a) => a.id).join(', ') || '(none)';
                return { ok: false, error: `Agent "${agentId}" (provider "${spec.provider}") is read-only and cannot edit files in a worktree. Write-capable agents: ${writers}` };
            }
            let repoInfo;
            try {
                repoInfo = await assertAllowedRepo(repoPath, allowedRepos);
            } catch (err) {
                return { ok: false, error: err.message };
            }

            if (conversations.size >= MAX_CONVERSATIONS) {
                evictOldestConversation();
            }
            const id = `c_${crypto.randomBytes(9).toString('base64url')}`;
            let wt;
            try {
                wt = await createWorktree({
                    repoDir: repoInfo.root,
                    repoSlug: repoInfo.slug,
                    worktreesDir,
                    key: id,
                    baseRef,
                });
            } catch (err) {
                return { ok: false, error: err.message };
            }

            const ts = now();
            conv = {
                id,
                kind: 'build',
                agent: spec.id,
                provider: spec.provider,
                family: spec.family,
                sessionId: undefined,
                status: 'working',
                replies: [],
                worktree: {
                    path: wt.worktreeDir,
                    branch: wt.branch,
                    repoPath: wt.repoDir,
                    repoGitDir: wt.repoGitDir,
                    baseRef: wt.baseRef,
                    baseCommit: wt.baseCommit,
                    removed: false,
                    changedFiles: [],
                    untrackedFiles: [],
                },
                createdAt: ts,
                updatedAt: ts,
                activeTurns: new Set(),
            };
            conversations.set(id, conv);
        }

        enqueueTurn(conv, {
            prompt: message,
            runCwd: conv.worktree.path,
            mode: 'write',
            repoGitDir: conv.worktree.repoGitDir,
            onOutcome: async (_outcome, reply) => {
                try {
                    const diff = await collectGitDiff({
                        targetDir: conv.worktree.path,
                        baseRef: conv.worktree.baseCommit,
                    });
                    conv.worktree.changedFiles = diff.changedFiles;
                    conv.worktree.untrackedFiles = diff.untrackedFiles;
                    reply.changed_files = diff.changedFiles;
                    reply.untracked_files = diff.untrackedFiles;
                } catch (err) {
                    log(`[subagents-mcp] worktree diff snapshot failed for ${conv.id}: ${err.message}`);
                    reply.diff_error = err.message;
                }
            },
        });

        return {
            ok: true,
            conversation_id: conv.id,
            agent: conv.agent,
            family: conv.family,
            status: 'working',
            worktree_path: conv.worktree.path,
            branch: conv.worktree.branch,
        };
    }

    function resolveBuilderFamily(builderAgent) {
        if (!builderAgent || !String(builderAgent).trim()) return null;
        const raw = String(builderAgent).trim();
        const spec = agentsById.get(raw);
        if (spec) return spec.family;
        const lower = raw.toLowerCase();
        if (['google', 'openai', 'anthropic', 'moonshot', 'deepseek', 'alibaba', 'zhipu', 'meta', 'local'].includes(lower)) {
            return lower;
        }
        if (lower.startsWith('claude') || lower.includes('sonnet') || lower.includes('opus') || lower.includes('haiku')) return 'anthropic';
        if (lower.startsWith('gemini') || lower.startsWith('agy')) return 'google';
        if (lower.startsWith('codex') || lower.startsWith('gpt') || lower.startsWith('o3') || lower.startsWith('o4')) return 'openai';
        if (lower.startsWith('deepseek')) return 'deepseek';
        if (lower.startsWith('kimi')) return 'moonshot';
        if (lower.startsWith('qwen')) return 'alibaba';
        return providerFamily(lower, raw);
    }

    async function reviewDiff({
        agentId,
        buildConversationId,
        repoPath,
        baseRef = 'HEAD',
        diff,
        builderAgent,
        task = '',
        focus = '',
        allowSameFamily = false,
    }) {
        const spec = agentsById.get(agentId);
        if (!spec) {
            const known = [...agentsById.keys()].join(', ') || '(none discovered)';
            return { ok: false, error: `Unknown reviewer agent "${agentId}". Available: ${known}` };
        }

        const sources = [Boolean(buildConversationId), Boolean(repoPath), Boolean(diff && diff.trim())].filter(Boolean).length;
        if (sources === 0) {
            return { ok: false, error: 'Pass exactly one diff source: build_conversation_id, repo_path, or diff.' };
        }
        if (sources > 1) {
            return { ok: false, error: 'Pass only one diff source at a time (build_conversation_id, repo_path, or diff).' };
        }

        let builderFamily = resolveBuilderFamily(builderAgent);
        let builderLabel = builderAgent || null;
        let diffText = '';
        let changedFiles = [];
        let untrackedFiles = [];
        let diffTruncated = false;

        if (buildConversationId) {
            const buildConv = conversations.get(buildConversationId);
            if (!buildConv) return { ok: false, error: `Unknown build_conversation_id "${buildConversationId}".` };
            if (buildConv.kind !== 'build' || !buildConv.worktree) {
                return { ok: false, error: `Conversation "${buildConversationId}" is not a worktree build conversation.` };
            }
            if (buildConv.status === 'working') {
                return { ok: false, error: `Build conversation "${buildConversationId}" is still working; wait for get_reply before reviewing its diff.` };
            }
            if (buildConv.worktree.removed) {
                return { ok: false, error: `Worktree for "${buildConversationId}" was already removed.` };
            }
            builderFamily = buildConv.family;
            builderLabel = buildConv.agent;
            try {
                await verifyWorktree({ repoDir: buildConv.worktree.repoPath, worktreeDir: buildConv.worktree.path });
                const snap = await collectGitDiff({ targetDir: buildConv.worktree.path, baseRef: buildConv.worktree.baseCommit });
                diffText = snap.diff;
                changedFiles = snap.changedFiles;
                untrackedFiles = snap.untrackedFiles;
                diffTruncated = snap.truncated;
            } catch (err) {
                return { ok: false, error: err.message };
            }
        } else if (repoPath) {
            let repoInfo;
            try {
                repoInfo = await assertAllowedRepo(repoPath, allowedRepos);
                const snap = await collectGitDiff({ targetDir: repoInfo.root, baseRef });
                diffText = snap.diff;
                changedFiles = snap.changedFiles;
                untrackedFiles = snap.untrackedFiles;
                diffTruncated = snap.truncated;
            } catch (err) {
                return { ok: false, error: err.message };
            }
        } else {
            diffText = String(diff).trim();
        }

        if (!diffText) {
            return { ok: false, error: 'No non-env changes found to review (diff is empty).' };
        }

        if (builderFamily && builderFamily === spec.family && !allowSameFamily) {
            const alternatives = [...agentsById.values()]
                .filter((a) => a.family !== builderFamily)
                .map((a) => `${a.id} [${a.family}]`)
                .join(', ') || '(none discovered)';
            return {
                ok: false,
                error: `Cross-family review required: builder "${builderLabel || builderFamily}" and reviewer "${spec.id}" share family "${spec.family}". Pick a reviewer from another family (available: ${alternatives}), or pass allow_same_family: true to override.`,
            };
        }

        if (conversations.size >= MAX_CONVERSATIONS) {
            evictOldestConversation();
        }
        const id = `c_${crypto.randomBytes(9).toString('base64url')}`;
        const ts = now();
        const conv = {
            id,
            kind: 'review',
            agent: spec.id,
            provider: spec.provider,
            family: spec.family,
            sessionId: undefined,
            status: 'working',
            replies: [],
            review: {
                buildConversationId: buildConversationId || null,
                builderAgent: builderLabel,
                builderFamily,
                reviewerFamily: spec.family,
                crossFamily: builderFamily ? builderFamily !== spec.family : null,
                changedFiles,
                untrackedFiles,
                diffTruncated,
                verdict: 'PENDING',
            },
            createdAt: ts,
            updatedAt: ts,
            activeTurns: new Set(),
        };
        conversations.set(id, conv);

        const prompt = buildReviewPrompt({ diff: diffText, changedFiles, untrackedFiles, task, focus });
        enqueueTurn(conv, {
            prompt,
            runCwd: cwd,
            mode: 'chat',
            onOutcome: async (outcome, reply) => {
                if (outcome.ok) {
                    const parsed = parseReviewVerdict(outcome.text);
                    conv.review.verdict = parsed.verdict;
                    reply.verdict = parsed.verdict;
                } else {
                    conv.review.verdict = 'ERROR';
                    reply.verdict = 'ERROR';
                }
            },
        });

        return {
            ok: true,
            conversation_id: conv.id,
            agent: conv.agent,
            reviewer_family: conv.family,
            builder_family: builderFamily,
            cross_family: conv.review.crossFamily,
            changed_files: changedFiles,
            untracked_files: untrackedFiles,
            diff_truncated: diffTruncated,
            status: 'working',
        };
    }

    async function removeWorktree(conversationId) {
        const conv = conversations.get(conversationId);
        if (!conv) return { ok: false, error: `Unknown conversation_id "${conversationId}".` };
        if (conv.kind !== 'build' || !conv.worktree) {
            return { ok: false, error: `Conversation "${conversationId}" has no worktree.` };
        }
        if (conv.status === 'working') {
            return { ok: false, error: `Conversation "${conversationId}" is still working; wait for it or cancel_conversation first.` };
        }
        if (conv.worktree.removed) {
            return {
                ok: true,
                conversation_id: conv.id,
                removed: false,
                already_removed: true,
                branch: conv.worktree.branch,
                worktree_path: conv.worktree.path,
            };
        }
        try {
            const res = await removeWorktreeDir({
                repoDir: conv.worktree.repoPath,
                worktreeDir: conv.worktree.path,
                branch: conv.worktree.branch,
                worktreesDir,
            });
            conv.worktree.removed = true;
            conv.updatedAt = now();
            return {
                ok: true,
                conversation_id: conv.id,
                removed: res.removed,
                branch_deleted: res.branchDeleted,
                branch: conv.worktree.branch,
                worktree_path: conv.worktree.path,
            };
        } catch (err) {
            return { ok: false, error: err.message };
        }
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
        const out = {
            ok: true,
            conversation_id: conv.id,
            kind: conv.kind,
            agent: conv.agent,
            provider: conv.provider,
            family: conv.family,
            status: conv.status,
            replies: conv.replies,
        };
        if (conv.worktree) {
            out.worktree = {
                path: conv.worktree.path,
                branch: conv.worktree.branch,
                repo_path: conv.worktree.repoPath,
                base_ref: conv.worktree.baseRef,
                removed: conv.worktree.removed,
                changed_files: conv.worktree.changedFiles,
                untracked_files: conv.worktree.untrackedFiles,
            };
        }
        if (conv.review) {
            out.review = {
                build_conversation_id: conv.review.buildConversationId,
                builder_agent: conv.review.builderAgent,
                builder_family: conv.review.builderFamily,
                reviewer_family: conv.review.reviewerFamily,
                cross_family: conv.review.crossFamily,
                verdict: conv.review.verdict,
                changed_files: conv.review.changedFiles,
                untracked_files: conv.review.untrackedFiles,
                diff_truncated: conv.review.diffTruncated,
            };
        }
        return out;
    }

    function listConversations({ status, limit = 50 } = {}) {
        const out = [];
        for (const c of [...conversations.values()].reverse()) {
            if (status && c.status !== status) continue;
            const entry = {
                conversation_id: c.id,
                kind: c.kind,
                agent: c.agent,
                provider: c.provider,
                family: c.family,
                status: c.status,
                reply_count: c.replies.length,
                created_at: new Date(c.createdAt).toISOString(),
                updated_at: new Date(c.updatedAt).toISOString(),
            };
            if (c.worktree) {
                entry.worktree_path = c.worktree.path;
                entry.branch = c.worktree.branch;
                entry.worktree_removed = c.worktree.removed;
            }
            if (c.review) {
                entry.verdict = c.review.verdict;
            }
            out.push(entry);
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
        let worktreeCount = 0;
        if (worktreesDir && fs.existsSync(worktreesDir)) {
            worktreeCount = fs.readdirSync(worktreesDir).length;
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
            worktrees: {
                enabled: Boolean(worktreesDir && allowedRepos.size > 0),
                allowed_repos: [...allowedRepos.keys()],
                active_worktrees: worktreeCount,
                max_worktrees: MAX_WORKTREES,
            },
            conversations: convCounts,
        };
    }

    function settled() {
        return Promise.all([...convChains.values()]);
    }

    return {
        listAgents,
        send,
        buildInWorktree,
        reviewDiff,
        removeWorktree,
        getReply,
        listConversations,
        cancelConversation,
        getStatus,
        settled,
    };
}
