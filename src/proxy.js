// Subscription-only Anthropic Messages API proxy for Claude Code & `claude remote-control`.
// Intercepts mapped legacy Claude model slots (e.g. Opus 5 -> Gemini 4 Neon via `agy`,
// Sonnet 5 -> Gemini 4 Carbon via `agy`, Haiku 4.5 -> Codex via `codex`) at $0 API cost,
// and forwards all unmapped models (Opus 5.5, Sonnet 5.5, Haiku 5.5) and non-message paths
// untouched to https://api.anthropic.com.

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { DEFAULT_TIMEOUT_MS } from './env.js';
import { runCodex } from './runners/codex.js';
import { runGemini } from './runners/gemini.js';

const DEFAULT_UPSTREAM = 'https://api.anthropic.com';
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

export const DEFAULT_MODEL_ROUTES = [
    {
        slot: 'Opus 5 / Opus 4.7',
        match: /^claude-opus-(?:5(?:$|-(?!5\b))|4-7(?:$|-))/,
        provider: 'gemini',
        model: 'gemini-4-neon-high',
        label: 'Gemini 4 Neon',
    },
    {
        slot: 'Sonnet 5',
        match: /^claude-sonnet-5(?:$|-(?!5\b))/,
        provider: 'gemini',
        model: 'gemini-4-carbon-high',
        label: 'Gemini 4 Carbon',
    },
    {
        slot: 'Haiku 4.5',
        match: /^claude-haiku-4-5(?:$|-)/,
        provider: 'codex',
        model: 'codex',
        label: 'Codex',
    },
];

export function resolveModelRoute(model, routes = DEFAULT_MODEL_ROUTES) {
    const id = String(model || '').trim();
    if (!id) return null;
    return routes.find((r) => r.match.test(id)) || null;
}

function extractText(content) {
    if (typeof content === 'string') return content.replace(SYSTEM_REMINDER_RE, '').trim();
    if (!Array.isArray(content)) return '';
    return content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text.replace(SYSTEM_REMINDER_RE, '').trim())
        .filter(Boolean)
        .join('\n\n');
}

export function formatMessagesPrompt(messages, system = null) {
    if (!Array.isArray(messages) || !messages.length) return '';
    const turns = [];
    for (const msg of messages) {
        const text = extractText(msg?.content);
        if (!text) continue;
        turns.push({ role: msg.role === 'assistant' ? 'Assistant' : 'User', text });
    }
    if (!turns.length) return '';
    const systemText = extractText(system);
    if (!systemText) {
        if (turns.length === 1 && turns[0].role === 'User') return turns[0].text;
        return turns.map((t) => `${t.role}:\n${t.text}`).join('\n\n');
    }
    const formattedTurns = turns.map((t) => `${t.role}:\n${t.text}`).join('\n\n');
    return `System:\n${systemText}\n\n${formattedTurns}`;
}

function readRawBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function forwardToUpstream({ req, res, bodyBuf, upstreamUrl }) {
    const target = new URL(req.url || '/', upstreamUrl);
    const transport = target.protocol === 'https:' ? https : http;
    const headers = { ...req.headers, host: target.host };
    delete headers['transfer-encoding'];
    delete headers.connection;
    if (bodyBuf.length > 0) headers['content-length'] = String(bodyBuf.length);
    else delete headers['content-length'];

    const upReq = transport.request(target, { method: req.method, headers }, (upRes) => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['transfer-encoding'];
        delete outHeaders.connection;
        res.writeHead(upRes.statusCode || 502, outHeaders);
        upRes.pipe(res);
    });
    upReq.on('error', (err) => {
        if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Upstream error: ${err.message}` } }));
        } else {
            res.end();
        }
    });
    if (bodyBuf.length > 0) upReq.write(bodyBuf);
    upReq.end();
}

function sse(res, event, data) {
    if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
}

export async function startProxyServer({
    cwd,
    host = '127.0.0.1',
    port = 3457,
    upstreamUrl = DEFAULT_UPSTREAM,
    routes = DEFAULT_MODEL_ROUTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    runners = { gemini: runGemini, codex: runCodex },
    log = console.error,
}) {
    if (!cwd) throw new Error('startProxyServer requires an isolated empty cwd');

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

        if (req.method === 'GET' && url.pathname === '/_proxy/routes') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                mode: 'subscription-only',
                routes: routes.map((r) => ({ slot: r.slot, provider: r.provider, model: r.model, label: r.label })),
            }, null, 2));
            return;
        }

        let bodyBuf;
        try {
            bodyBuf = await readRawBody(req);
        } catch (err) {
            res.writeHead(err.statusCode || 400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: err.message } }));
            return;
        }

        if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
            forwardToUpstream({ req, res, bodyBuf, upstreamUrl });
            return;
        }

        let payload;
        try {
            payload = JSON.parse(bodyBuf.toString('utf8'));
        } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } }));
            return;
        }

        const route = resolveModelRoute(payload?.model, routes);
        if (!route) {
            forwardToUpstream({ req, res, bodyBuf, upstreamUrl });
            return;
        }

        const runner = runners[route.provider];
        if (!runner) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `No runner configured for provider "${route.provider}"` } }));
            return;
        }

        const prompt = formatMessagesPrompt(payload.messages, payload.system);
        if (!prompt) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'No text prompt found in messages' } }));
            return;
        }

        const msgId = `msg_${crypto.randomBytes(12).toString('hex')}`;
        const wantStream = Boolean(payload.stream);
        const ac = new AbortController();
        const abortIfDisconnected = () => {
            if (!res.writableEnded) ac.abort();
        };
        req.once('aborted', abortIfDisconnected);
        res.once('close', abortIfDisconnected);

        log(`[subagents-proxy] ${payload.model} -> ${route.provider}:${route.model} (${wantStream ? 'stream' : 'json'}, ${prompt.length} chars)`);

        if (wantStream) {
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
            });
            sse(res, 'message_start', {
                type: 'message_start',
                message: {
                    id: msgId,
                    type: 'message',
                    role: 'assistant',
                    content: [],
                    model: payload.model,
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 0, output_tokens: 0 },
                },
            });
            sse(res, 'content_block_start', {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
            });

            let streamedChars = 0;
            const onDelta = (text) => {
                streamedChars += text.length;
                sse(res, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text },
                });
            };

            const outcome = await runner({ model: route.model, cwd, prompt, timeoutMs, onDelta, signal: ac.signal });
            if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
            if (!outcome.ok) {
                const errText = `[${route.label} error] ${outcome.text}`;
                sse(res, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: streamedChars > 0 ? `\n\n${errText}` : errText },
                });
            } else if (streamedChars === 0 && outcome.text) {
                sse(res, 'content_block_delta', {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: outcome.text },
                });
            }

            const approxOut = Math.max(1, Math.ceil((streamedChars || outcome.text.length) / 4));
            sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
            sse(res, 'message_delta', {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: approxOut },
            });
            sse(res, 'message_stop', { type: 'message_stop' });
            res.end();
            return;
        }

        const outcome = await runner({ model: route.model, cwd, prompt, timeoutMs, signal: ac.signal });
        if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
        if (!outcome.ok) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `${route.label} failed: ${outcome.text}` } }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            id: msgId,
            type: 'message',
            role: 'assistant',
            model: payload.model,
            content: [{ type: 'text', text: outcome.text }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: Math.max(1, Math.ceil(outcome.text.length / 4)) },
        }));
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });

    const address = server.address();
    return {
        host: address.address,
        port: address.port,
        url: `http://${address.address}:${address.port}`,
        routes: routes.map((r) => ({ slot: r.slot, provider: r.provider, model: r.model, label: r.label })),
        close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    };
}
