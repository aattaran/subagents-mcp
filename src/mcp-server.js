// Transport-agnostic MCP server exposing subscription-backed CLI agents.
// Tools: list_agents, send_to_agent, get_reply.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const MAX_MESSAGE_CHARS = 20_000;
const MAX_WAIT_SECONDS = 25;

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

export function buildMcpServer({ registry }) {
    const server = new McpServer({ name: 'subagents-mcp', version: '0.1.0' });

    server.tool(
        'list_agents',
        'List available local subscription-backed agents (Gemini via agy, Codex via codex, Claude via claude). All run with *_API_KEY stripped ($0 API billing) in an isolated empty directory.',
        {},
        async () => json({ agents: registry.listAgents() }),
    );

    server.tool(
        'send_to_agent',
        'Send a prompt to a subscription-backed agent from list_agents. Returns a conversation_id immediately; call get_reply to receive the answer. Pass conversation_id to continue the same multi-turn session.',
        {
            agent: z.string().optional().describe('Agent id from list_agents, e.g. "gemini-4-neon-high", "codex", or "claude". Required for a new conversation.'),
            message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('Prompt to send to the agent.'),
            conversation_id: z.string().optional().describe('Existing conversation_id to resume with full context.'),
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

    server.tool(
        'get_reply',
        `Retrieve replies for a conversation. Long-polls up to wait_seconds (max ${MAX_WAIT_SECONDS}) for a reply newer than \`after\`.`,
        {
            conversation_id: z.string().min(1),
            after: z.number().int().min(0).default(0).describe('Number of replies already seen; waits for one more.'),
            wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(20),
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

    return server;
}
