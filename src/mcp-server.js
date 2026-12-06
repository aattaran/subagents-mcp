// Transport-agnostic MCP server exposing locally signed-in subscription CLIs and local Ollama models.
// Tools: list_agents, send_to_agent, build_in_worktree, review_diff, remove_worktree,
//        get_reply, list_conversations, cancel_conversation, get_status.

import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const MAX_MESSAGE_CHARS = 20_000;
const MAX_DIFF_CHARS = 60_000;
const MAX_WAIT_SECONDS = 25;
const MAX_CONVERSATIONS_LIMIT = 200;

const SERVER_VERSION = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

export const SERVER_INSTRUCTIONS = [
    'subagents-mcp delegates prompts, isolated git-worktree builds, and cross-family adversarial code reviews to locally signed-in subscription CLIs (Kimi Code, Google Gemini via agy or gemini CLI, OpenAI Codex, Claude Code) and local loopback Ollama models (DeepSeek, Qwen, GLM, etc.) at $0 API billing.',
    'All runs strip every *_API_KEY and GOOGLE_APPLICATION_CREDENTIALS. Default send_to_agent and review_diff runs are strictly read-only/tool-locked in an isolated empty 0700 directory.',
    'Chat workflow: (1) list_agents to discover agent ids, families, and write_capable flags, (2) send_to_agent to start/continue a read-only conversation, (3) get_reply to long-poll for the answer.',
    'Benchmark-proven Build -> Cross-Family Review workflow: (1) build_in_worktree with a fast write-capable agent and an allowlisted repo_path (--allow-repo) to edit code on an isolated git worktree branch without touching the main checkout, (2) get_reply to retrieve changed_files and the builder summary, (3) review_diff with a reviewer from a DIFFERENT model family (enforced automatically via build_conversation_id or builder_agent) to get a structured PASS/FAIL verdict, (4) on FAIL, call build_in_worktree with the same conversation_id to fix in-place, (5) after merging, call remove_worktree to clean up.',
    'Lifecycle tools: list_conversations, cancel_conversation, and get_status.',
].join(' ');

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

export function buildMcpServer({ registry }) {
    const server = new McpServer(
        { name: 'subagents-mcp', version: SERVER_VERSION },
        { instructions: SERVER_INSTRUCTIONS },
    );

    server.registerTool(
        'list_agents',
        {
            title: 'List Available Agents',
            description: 'List every locally discovered subscription CLI and local Ollama agent (DeepSeek/Qwen/GLM via Ollama, Kimi Code via kimi, Gemini via agy or gemini CLI, Codex via codex, Claude via claude). Returns each agent id, provider, family (for cross-family reviews), write_capable flag, label, and busy status.',
            inputSchema: {},
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async () => json({ agents: registry.listAgents() }),
    );

    server.registerTool(
        'send_to_agent',
        {
            title: 'Send Prompt to Agent (Read-Only)',
            description: 'Dispatch a read-only prompt to an agent from list_agents in an isolated empty 0700 directory, or pass an existing conversation_id to continue with multi-turn context. Returns conversation_id immediately (status "working"); call get_reply to retrieve the answer or cancel_conversation to abort it.',
            inputSchema: {
                agent: z.string().optional().describe('Agent id from list_agents (e.g. "ollama:deepseek-r1", "kimi", "gemini-4-neon-high", "gemini-cli", "codex", or "claude"). Required when starting a new conversation; omit when resuming conversation_id.'),
                message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('Prompt text to send to the agent (max 20,000 characters).'),
                conversation_id: z.string().optional().describe('Existing chat conversation_id returned by send_to_agent or list_conversations to continue with multi-turn context.'),
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ agent, message, conversation_id }) => {
            if (!conversation_id && !agent) {
                return fail('Pass an agent id (see list_agents) to start a new conversation.');
            }
            const res = registry.send({ agentId: agent, message, conversationId: conversation_id });
            if (!res.ok) return fail(res.error);
            return json({
                conversation_id: res.conversation_id,
                agent: res.agent,
                status: res.status,
                note: 'Call get_reply with this conversation_id to retrieve the answer.',
            });
        },
    );

    server.registerTool(
        'build_in_worktree',
        {
            title: 'Build in Isolated Git Worktree',
            description: 'Run a write-capable subscription agent (gemini/agy inside Linux bwrap, codex workspace-write, claude acceptEdits without Bash, or gemini-cli auto_edit) inside a fresh per-conversation git worktree branch without touching the main checkout. Requires the repo to be allowlisted via `--allow-repo <path>`. Pass conversation_id to run follow-up fixes in the exact same worktree (e.g. after a review_diff FAIL).',
            inputSchema: {
                agent: z.string().optional().describe('Write-capable agent id from list_agents (where write_capable=true). Required on the first turn; omit when resuming conversation_id.'),
                message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('Coding task or review-fix instructions (max 20,000 characters).'),
                repo_path: z.string().min(1).optional().describe('Path to a git repository allowlisted via --allow-repo. Required when starting a new build; omit when resuming conversation_id.'),
                base_ref: z.string().min(1).max(128).default('HEAD').describe('Git commit/branch/tag to branch the isolated worktree from (default: "HEAD").'),
                conversation_id: z.string().optional().describe('Existing build conversation_id to apply follow-up fixes in the same isolated worktree.'),
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ agent, message, repo_path, base_ref, conversation_id }) => {
            if (!conversation_id && (!agent || !repo_path)) {
                return fail('Pass both `agent` and `repo_path` to start a new worktree build, or pass `conversation_id` to continue an existing one.');
            }
            const res = await registry.buildInWorktree({
                agentId: agent,
                message,
                repoPath: repo_path,
                baseRef: base_ref,
                conversationId: conversation_id,
            });
            if (!res.ok) return fail(res.error);
            return json({
                conversation_id: res.conversation_id,
                agent: res.agent,
                family: res.family,
                status: res.status,
                worktree_path: res.worktree_path,
                branch: res.branch,
                note: 'Call get_reply to wait for completion and inspect changed_files, then call review_diff with a different-family agent.',
            });
        },
    );

    server.registerTool(
        'review_diff',
        {
            title: 'Cross-Family Adversarial Diff Review',
            description: 'Run a read-only adversarial code review of a git diff using a reviewer from a DIFFERENT model family than the builder (enforced by default based on the 126-run benchmark showing cross-family reviews catch up to 3x more real bugs). Accepts exactly one diff source: `build_conversation_id` (from build_in_worktree), `repo_path` (allowlisted git repo), or raw `diff` text (works without --allow-repo). Strips all .env* files automatically and returns structured VERDICT (PASS/FAIL) in get_reply.',
            inputSchema: {
                agent: z.string().min(1).describe('Reviewer agent id from list_agents (should be from a different model family than the builder).'),
                build_conversation_id: z.string().optional().describe('Conversation id from build_in_worktree to automatically diff its worktree and enforce cross-family review against its builder.'),
                repo_path: z.string().optional().describe('Allowlisted git repo path to diff (read-only) when reviewing local uncommitted changes.'),
                base_ref: z.string().min(1).max(128).default('HEAD').describe('Base git ref when using repo_path (default: "HEAD").'),
                diff: z.string().min(1).max(MAX_DIFF_CHARS).optional().describe('Raw unified git diff text (works without --allow-repo, max 60,000 characters).'),
                builder_agent: z.string().optional().describe('Builder agent id or family (e.g. "claude", "codex", "deepseek", "google") for cross-family enforcement when using repo_path or diff.'),
                task: z.string().max(2_000).optional().describe('Optional short description of what the change is supposed to do.'),
                focus: z.string().max(2_000).optional().describe('Optional extra review focus (e.g. "auth boundaries and race conditions").'),
                allow_same_family: z.boolean().default(false).describe('Set true only if you intentionally want a same-family reviewer (default: false — enforces cross-family).'),
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ agent, build_conversation_id, repo_path, base_ref, diff, builder_agent, task, focus, allow_same_family }) => {
            const res = await registry.reviewDiff({
                agentId: agent,
                buildConversationId: build_conversation_id,
                repoPath: repo_path,
                baseRef: base_ref,
                diff,
                builderAgent: builder_agent,
                task,
                focus,
                allowSameFamily: allow_same_family,
            });
            if (!res.ok) return fail(res.error);
            return json({
                conversation_id: res.conversation_id,
                agent: res.agent,
                reviewer_family: res.reviewer_family,
                builder_family: res.builder_family,
                cross_family: res.cross_family,
                changed_files: res.changed_files,
                untracked_files: res.untracked_files,
                diff_truncated: res.diff_truncated,
                status: res.status,
                note: 'Call get_reply with this conversation_id to retrieve the PASS/FAIL verdict and findings.',
            });
        },
    );

    server.registerTool(
        'remove_worktree',
        {
            title: 'Remove Build Worktree',
            description: 'Remove an isolated git worktree and its `subagents/*` branch created by build_in_worktree once you have merged or discarded the changes. Safe and idempotent; never touches the main repository checkout.',
            inputSchema: {
                conversation_id: z.string().min(1).describe('Build conversation_id returned by build_in_worktree.'),
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ conversation_id }) => {
            const res = await registry.removeWorktree(conversation_id);
            if (!res.ok) return fail(res.error);
            return json(res);
        },
    );

    server.registerTool(
        'get_reply',
        {
            title: 'Get Conversation Reply',
            description: `Retrieve replies for a conversation_id (chat, build_in_worktree, or review_diff). While status is "working", long-polls up to wait_seconds (max ${MAX_WAIT_SECONDS}) until a reply newer than \`after\` arrives or the turn is cancelled; returns immediately if already "answered" or "cancelled". Includes worktree diff summary for builds and structured PASS/FAIL verdict for reviews.`,
            inputSchema: {
                conversation_id: z.string().min(1).describe('Conversation id returned by send_to_agent, build_in_worktree, review_diff, or list_conversations.'),
                after: z.number().int().min(0).default(0).describe('Number of replies already seen; waits for one more when the conversation is still working.'),
                wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(20).describe(`Maximum seconds to long-poll for a new reply (0 to check immediately without waiting, max ${MAX_WAIT_SECONDS}).`),
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ conversation_id, after, wait_seconds }) => {
            const res = await registry.getReply({ conversationId: conversation_id, after, waitSeconds: wait_seconds });
            if (!res.ok) return fail(res.error);
            const payload = {
                conversation_id: res.conversation_id,
                kind: res.kind,
                agent: res.agent,
                provider: res.provider,
                family: res.family,
                status: res.status,
                replies: res.replies,
            };
            if (res.worktree) payload.worktree = res.worktree;
            if (res.review) payload.review = res.review;
            return json(payload);
        },
    );

    server.registerTool(
        'list_conversations',
        {
            title: 'List Conversations',
            description: 'List active and recent conversations tracked by this server (newest first), including conversation_id, kind ("chat", "build", "review"), agent, provider, family, status, reply_count, and worktree/verdict metadata.',
            inputSchema: {
                status: z.enum(['working', 'answered', 'cancelled']).optional().describe('Optional filter by conversation status: "working", "answered", or "cancelled".'),
                limit: z.number().int().min(1).max(MAX_CONVERSATIONS_LIMIT).default(50).describe(`Maximum number of conversations to return (1-${MAX_CONVERSATIONS_LIMIT}, default 50).`),
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ status, limit }) => json({
            conversations: registry.listConversations({ status, limit }),
        }),
    );

    server.registerTool(
        'cancel_conversation',
        {
            title: 'Cancel Conversation',
            description: 'Abort any in-flight or queued turn for a conversation_id, terminating the underlying CLI subprocess or Ollama request, freeing its concurrency slot, and waking any get_reply waiters. Safe and idempotent if the conversation is already idle or cancelled.',
            inputSchema: {
                conversation_id: z.string().min(1).describe('Conversation id to cancel (from send_to_agent, build_in_worktree, review_diff, or list_conversations).'),
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ conversation_id }) => {
            const res = registry.cancelConversation(conversation_id);
            if (!res.ok) return fail(res.error);
            return json({
                conversation_id: res.conversation_id,
                agent: res.agent,
                status: res.status,
                cancelled: res.cancelled,
                cancelled_turns: res.cancelled_turns,
            });
        },
    );

    server.registerTool(
        'get_status',
        {
            title: 'Get Server Status',
            description: 'Return server health, version, uptime, discovered agent counts by provider, concurrency slot usage, worktree allowlist/capacity, and conversation counts by status.',
            inputSchema: {},
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async () => json({
            version: SERVER_VERSION,
            ...registry.getStatus(),
        }),
    );

    return server;
}
