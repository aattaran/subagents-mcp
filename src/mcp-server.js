// Transport-agnostic MCP server exposing locally signed-in subscription CLIs and local Ollama models.
// Tools: list_agents, send_to_agent, get_reply, list_conversations, cancel_conversation, get_status.

import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const MAX_MESSAGE_CHARS = 20_000;
const MAX_WAIT_SECONDS = 25;
const MAX_CONVERSATIONS_LIMIT = 200;

const SERVER_VERSION = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

export const SERVER_INSTRUCTIONS = [
    'subagents-mcp delegates prompts to locally signed-in subscription CLIs (Kimi Code, Google Gemini via agy or gemini CLI, OpenAI Codex, Claude Code) and local loopback Ollama models (DeepSeek, Qwen, GLM, etc.) at $0 API billing.',
    'All runs strip every *_API_KEY and GOOGLE_APPLICATION_CREDENTIALS and execute read-only/tool-locked in an isolated empty directory.',
    'Workflow: (1) call list_agents to discover available agent ids, (2) call send_to_agent with agent + message to get a conversation_id immediately, (3) call get_reply with conversation_id (and after = replies seen so far) to long-poll for the answer, (4) pass conversation_id back to send_to_agent for multi-turn follow-ups.',
    'Lifecycle tools: call list_conversations to inspect active or recent turns, cancel_conversation to abort a slow or runaway run, and get_status to check server health and concurrency capacity.',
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
            description: 'List every locally discovered subscription CLI and local Ollama agent (DeepSeek/Qwen/GLM via Ollama, Kimi Code via kimi, Gemini via agy or gemini CLI, Codex via codex, Claude via claude). Returns each agent id, provider, label, and busy flag. All runs strip *_API_KEY ($0 API billing) and execute read-only/tool-locked in an isolated empty directory.',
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
            title: 'Send Prompt to Agent',
            description: 'Dispatch a prompt to an agent from list_agents to start a new conversation, or pass an existing conversation_id to continue a multi-turn session with context. Returns conversation_id immediately (status "working") so long turns never time out; call get_reply to retrieve the answer or cancel_conversation to abort it.',
            inputSchema: {
                agent: z.string().optional().describe('Agent id from list_agents (e.g. "ollama:deepseek-r1", "kimi", "gemini-4-neon-high", "gemini-cli", "codex", or "claude"). Required when starting a new conversation; omit when resuming conversation_id.'),
                message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('Prompt text to send to the agent (max 20,000 characters).'),
                conversation_id: z.string().optional().describe('Existing conversation_id returned by send_to_agent or list_conversations to continue with multi-turn context.'),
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
        'get_reply',
        {
            title: 'Get Conversation Reply',
            description: `Retrieve replies for a conversation_id. While status is "working", long-polls up to wait_seconds (max ${MAX_WAIT_SECONDS}) until a reply newer than \`after\` arrives or the turn is cancelled; returns immediately if status is already "answered" or "cancelled".`,
            inputSchema: {
                conversation_id: z.string().min(1).describe('Conversation id returned by send_to_agent or list_conversations.'),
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
            return json({
                conversation_id: res.conversation_id,
                agent: res.agent,
                provider: res.provider,
                status: res.status,
                replies: res.replies,
            });
        },
    );

    server.registerTool(
        'list_conversations',
        {
            title: 'List Conversations',
            description: 'List active and recent conversations tracked by this server (newest first), including conversation_id, agent, provider, status ("working", "answered", or "cancelled"), reply_count, and timestamps. Use to find conversations to resume with send_to_agent, poll with get_reply, or abort with cancel_conversation.',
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
                conversation_id: z.string().min(1).describe('Conversation id to cancel (from send_to_agent or list_conversations).'),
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
            description: 'Return server health, version, uptime, discovered agent counts by provider, concurrency slot usage (active_runs, queued_runs, max_concurrent_runs), and conversation counts by status.',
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
