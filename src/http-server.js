// Streamable HTTP MCP server with two explicit auth modes:
//   1. OAuth 2.1 mode (`publicUrl` + `stateDir`): for claude.ai Custom Connectors over HTTPS (e.g. Cloudflare Tunnel).
//   2. Static Bearer token mode (`token`): for direct HTTP MCP clients.
// Binds to 127.0.0.1 by default and refuses to start without auth configured.

import crypto from 'node:crypto';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { buildMcpServer } from './mcp-server.js';
import { ALLOWED_REDIRECT_URIS, createOAuthProvider } from './oauth.js';

function tokensMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parsePublicUrl(raw) {
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`Invalid --public-url: "${raw}"`);
    }
    const isLocalHttp = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    if (url.protocol !== 'https:' && !isLocalHttp) {
        throw new Error(`--public-url must use https:// (got "${url.protocol}")`);
    }
    return url;
}

export async function startHttpServer({
    registry,
    host = '127.0.0.1',
    port = 3456,
    token = '',
    publicUrl = '',
    stateDir = '',
    allowedRedirectUris = ALLOWED_REDIRECT_URIS,
}) {
    const useOAuth = Boolean(publicUrl);
    if (!useOAuth && (!token || token.length < 16)) {
        throw new Error('HTTP mode requires either --public-url (OAuth 2.1 for claude.ai) or a bearer --token of at least 16 characters.');
    }
    if (useOAuth && !stateDir) {
        throw new Error('OAuth 2.1 mode requires stateDir.');
    }

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');

    app.get('/health', (_req, res) => {
        res.status(200).json({ ok: true, auth: useOAuth ? 'oauth2.1' : 'bearer', agents: registry.listAgents().length });
    });

    let authMiddleware;
    let resourceUrl = null;

    if (useOAuth) {
        const issuerUrl = parsePublicUrl(publicUrl);
        resourceUrl = new URL('/mcp', issuerUrl);
        const provider = createOAuthProvider({ stateDir, resourceUrl, allowedRedirectUris });
        app.use(mcpAuthRouter({
            provider,
            issuerUrl,
            resourceServerUrl: resourceUrl,
            resourceName: 'subagents-mcp',
        }));
        app.post('/consent', express.urlencoded({ extended: false, limit: '4kb' }), (req, res, next) => {
            provider.handleConsent(req, res).catch(next);
        });
        authMiddleware = requireBearerAuth({
            verifier: provider,
            resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
            expectedResource: resourceUrl,
        });
    } else {
        authMiddleware = (req, res, next) => {
            const header = req.headers.authorization || '';
            const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
            if (!tokensMatch(provided, token)) {
                res.status(401).set('www-authenticate', 'Bearer').json({ error: 'unauthorized' });
                return;
            }
            next();
        };
    }

    app.all('/mcp', authMiddleware, express.json({ limit: '256kb' }), async (req, res, next) => {
        try {
            const mcpServer = buildMcpServer({ registry });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
            res.on('close', () => {
                transport.close().catch(() => {});
                mcpServer.close().catch(() => {});
            });
            await mcpServer.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (err) {
            next(err);
        }
    });

    const server = await new Promise((resolve, reject) => {
        const srv = app.listen(port, host, () => resolve(srv));
        srv.once('error', reject);
    });

    const address = server.address();
    return {
        host: address.address,
        port: address.port,
        url: `http://${address.address}:${address.port}/mcp`,
        publicMcpUrl: resourceUrl ? resourceUrl.href : null,
        auth: useOAuth ? 'oauth2.1' : 'bearer',
        close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    };
}
