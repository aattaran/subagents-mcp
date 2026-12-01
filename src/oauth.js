// Single-owner OAuth 2.1 authorization server for claude.ai Custom Connectors.
// Pairs with @modelcontextprotocol/sdk's mcpAuthRouter (metadata, DCR, PKCE, token exchange)
// so only the holder of the local owner passphrase can grant an access token.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    InvalidClientMetadataError,
    InvalidGrantError,
    InvalidTargetError,
    InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const ALLOWED_REDIRECT_URIS = ['https://claude.ai/api/mcp/auth_callback'];

const CODE_TTL_MS = 2 * 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 20;
const LOCKOUT_FAILURES_PER_IP = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_FAILURES = 100;
const GLOBAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_PASSPHRASE_LENGTH = 8;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');

function writeOwnerFile(filePath, content) {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
}

export function hashPassphrase(passphrase) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassphrase(passphrase, stored) {
    const [kind, N, r, p, salt, hash] = String(stored).trim().split('$');
    if (kind !== 'scrypt' || !hash) return false;
    const expected = Buffer.from(hash, 'base64');
    const actual = crypto.scryptSync(passphrase, Buffer.from(salt, 'base64'), expected.length, {
        N: Number(N),
        r: Number(r),
        p: Number(p),
        maxmem: SCRYPT.maxmem,
    });
    return crypto.timingSafeEqual(actual, expected);
}

export function savePassphrase(stateDir, passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
        throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
    }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(stateDir, 'passphrase');
    writeOwnerFile(filePath, `${hashPassphrase(passphrase)}\n`);
    return filePath;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
}[c]));

function consentPage({ id, clientName, error }) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>subagents-mcp</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1f2328}
input,button{font:inherit;padding:.55rem .75rem;margin:.35rem 0;border-radius:6px;border:1px solid #d0d7de}
input{width:100%;box-sizing:border-box}button{cursor:pointer}.allow{background:#1f883d;color:#fff;border-color:#1f883d}
.err{color:#cf222e;font-weight:500}</style></head><body>
<h1>subagents-mcp</h1>
<p><strong>${escapeHtml(clientName || 'An MCP connector')}</strong> wants access to your local subscription-backed agents (Gemini, Codex, Claude — no API keys, read-only/tool-locked).</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/consent"><input type="hidden" name="id" value="${escapeHtml(id)}">
<label>Owner passphrase<input type="password" name="passphrase" autocomplete="current-password" autofocus required></label>
<div><button class="allow" name="action" value="allow">Allow</button> <button name="action" value="deny" formnovalidate>Deny</button></div></form></body></html>`;
}

function securityHeaders(allowedRedirectUris) {
    const origins = [...new Set(allowedRedirectUris.map((u) => new URL(u).origin))].join(' ');
    return {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${origins}; frame-ancestors 'none'`,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
    };
}

export function createOAuthProvider({
    stateDir,
    resourceUrl,
    allowedRedirectUris = ALLOWED_REDIRECT_URIS,
    now = Date.now,
}) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(stateDir, 'oauth.json');
    const passphrasePath = path.join(stateDir, 'passphrase');
    const headers = securityHeaders(allowedRedirectUris);
    const state = fs.existsSync(statePath)
        ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
        : { clients: {}, tokens: {} };
    const pending = new Map();
    const codes = new Map();
    const failuresByIp = new Map();
    let failuresGlobal = [];

    function persist() {
        writeOwnerFile(statePath, JSON.stringify(state));
    }

    function prune() {
        const t = now();
        for (const [k, v] of Object.entries(state.tokens)) if (v.expiresAt < t) delete state.tokens[k];
        for (const [k, v] of pending) if (v.expiresAt < t) pending.delete(k);
        for (const [k, v] of codes) if (v.expiresAt < t) codes.delete(k);
    }

    function issueTokens(clientId, scopes) {
        prune();
        const access = randomToken();
        const refresh = randomToken();
        state.tokens[sha256(access)] = { type: 'access', clientId, scopes, expiresAt: now() + ACCESS_TTL_S * 1000 };
        state.tokens[sha256(refresh)] = { type: 'refresh', clientId, scopes, expiresAt: now() + REFRESH_TTL_MS };
        persist();
        return {
            access_token: access,
            token_type: 'bearer',
            expires_in: ACCESS_TTL_S,
            refresh_token: refresh,
            scope: scopes.join(' '),
        };
    }

    const clientsStore = {
        getClient: (clientId) => state.clients[clientId],
        registerClient(client) {
            const uris = client.redirect_uris || [];
            if (!uris.length || !uris.every((u) => allowedRedirectUris.includes(u))) {
                throw new InvalidClientMetadataError(`redirect_uris must be in: ${allowedRedirectUris.join(', ')}`);
            }
            if (Object.keys(state.clients).length >= MAX_CLIENTS) {
                prune();
                const holders = new Set(Object.values(state.tokens).map((t) => t.clientId));
                const idle = Object.values(state.clients)
                    .filter((c) => !holders.has(c.client_id))
                    .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0))[0];
                if (!idle) throw new InvalidClientMetadataError('client registration limit reached');
                delete state.clients[idle.client_id];
            }
            state.clients[client.client_id] = client;
            persist();
            return client;
        },
    };

    async function authorize(client, params, res) {
        res.set(headers);
        if (!fs.existsSync(passphrasePath)) {
            res.status(503).type('text/plain').send('Owner passphrase is not set. Run: node src/cli.js --set-passphrase');
            return;
        }
        if (params.resource && params.resource.href !== resourceUrl.href) {
            throw new InvalidTargetError(`this server only issues tokens for ${resourceUrl.href}`);
        }
        prune();
        const id = randomToken();
        pending.set(id, { clientId: client.client_id, params, expiresAt: now() + CONSENT_TTL_MS });
        res.status(200).type('html').send(consentPage({ id, clientName: client.client_name }));
    }

    function redirectWith(res, redirectUri, query) {
        const url = new URL(redirectUri);
        for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
        res.redirect(302, url.href);
    }

    async function handleConsent(req, res) {
        res.set(headers);
        prune();
        const { id, passphrase, action } = req.body || {};
        const req0 = typeof id === 'string' ? pending.get(id) : undefined;
        if (!req0) {
            res.status(400).type('text/plain').send('This authorization request expired or is unknown. Start the connection again.');
            return;
        }
        const client = state.clients[req0.clientId];
        const { params } = req0;
        if (action === 'deny') {
            pending.delete(id);
            redirectWith(res, params.redirectUri, { error: 'access_denied', state: params.state });
            return;
        }

        const ip = req.get('cf-connecting-ip') || req.socket.remoteAddress || 'local';
        const mine = (failuresByIp.get(ip) || []).filter((t) => t > now() - LOCKOUT_WINDOW_MS);
        failuresGlobal = failuresGlobal.filter((t) => t > now() - GLOBAL_WINDOW_MS);
        if (mine.length >= LOCKOUT_FAILURES_PER_IP || failuresGlobal.length >= GLOBAL_FAILURES) {
            res.status(429).type('html').send(consentPage({ id, clientName: client?.client_name, error: 'Too many wrong passphrases. Try again later.' }));
            return;
        }

        const stored = fs.readFileSync(passphrasePath, 'utf8');
        if (typeof passphrase !== 'string' || !passphrase || !verifyPassphrase(passphrase, stored)) {
            failuresByIp.set(ip, [...mine, now()]);
            failuresGlobal.push(now());
            res.status(401).type('html').send(consentPage({ id, clientName: client?.client_name, error: 'Wrong passphrase.' }));
            return;
        }

        failuresByIp.delete(ip);
        pending.delete(id);
        const code = randomToken();
        codes.set(code, {
            clientId: req0.clientId,
            codeChallenge: params.codeChallenge,
            redirectUri: params.redirectUri,
            scopes: params.scopes || [],
            expiresAt: now() + CODE_TTL_MS,
        });
        redirectWith(res, params.redirectUri, { code, state: params.state });
    }

    function grantFor(client, code) {
        const grant = codes.get(code);
        if (!grant || grant.expiresAt < now() || grant.clientId !== client.client_id) {
            throw new InvalidGrantError('invalid or expired authorization code');
        }
        return grant;
    }

    return {
        clientsStore,
        authorize,
        handleConsent,
        async challengeForAuthorizationCode(client, code) {
            return grantFor(client, code).codeChallenge;
        },
        async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
            const grant = grantFor(client, code);
            codes.delete(code);
            if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
                throw new InvalidGrantError('redirect_uri does not match the authorization request');
            }
            return issueTokens(client.client_id, grant.scopes);
        },
        async exchangeRefreshToken(client, refreshToken) {
            const key = sha256(refreshToken);
            const rec = state.tokens[key];
            if (!rec || rec.type !== 'refresh' || rec.clientId !== client.client_id || rec.expiresAt < now()) {
                throw new InvalidGrantError('invalid or expired refresh token');
            }
            delete state.tokens[key];
            return issueTokens(client.client_id, rec.scopes);
        },
        async verifyAccessToken(token) {
            const rec = state.tokens[sha256(token)];
            if (!rec || rec.type !== 'access' || rec.expiresAt < now()) {
                throw new InvalidTokenError('invalid or expired access token');
            }
            return {
                token,
                clientId: rec.clientId,
                scopes: rec.scopes,
                expiresAt: Math.floor(rec.expiresAt / 1000),
                resource: resourceUrl,
            };
        },
        async revokeToken(client, { token }) {
            const key = sha256(token);
            if (state.tokens[key]?.clientId === client.client_id) {
                delete state.tokens[key];
                persist();
            }
        },
    };
}
