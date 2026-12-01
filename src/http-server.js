// Minimal Streamable HTTP MCP server using Node's built-in http module.
// Binds to 127.0.0.1 by default and requires a Bearer token (constant-time comparison).

import crypto from 'node:crypto';
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer } from './mcp-server.js';

const MAX_BODY_BYTES = 256 * 1024;

function tokensMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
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
        req.on('end', () => {
            if (!chunks.length) return resolve(undefined);
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
            }
        });
        req.on('error', reject);
    });
}

export async function startHttpServer({ registry, host = '127.0.0.1', port = 3456, token }) {
    if (!token || token.length < 16) {
        throw new Error('HTTP mode requires a bearer token of at least 16 characters (--token or SUBAGENTS_TOKEN).');
    }

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

        if (req.method === 'GET' && url.pathname === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, agents: registry.listAgents().length }));
            return;
        }

        if (url.pathname !== '/mcp') {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
            return;
        }

        const auth = req.headers.authorization || '';
        const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        if (!tokensMatch(provided, token)) {
            res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
        }

        let body;
        if (req.method === 'POST') {
            try {
                body = await readJsonBody(req);
            } catch (err) {
                res.writeHead(err.statusCode || 400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
                return;
            }
        }

        const mcpServer = buildMcpServer({ registry });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
            transport.close().catch(() => {});
            mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });

    const address = server.address();
    return {
        host: address.address,
        port: address.port,
        url: `http://${address.address}:${address.port}/mcp`,
        close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    };
}
