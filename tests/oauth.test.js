import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureEmptyCwd } from '../src/env.js';
import { startHttpServer } from '../src/http-server.js';
import { ALLOWED_REDIRECT_URIS, hashPassphrase, savePassphrase, verifyPassphrase } from '../src/oauth.js';
import { createRegistry } from '../src/registry.js';

const textOf = (res) => JSON.parse(res.content[0].text);
const cleanups = [];

afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
});

function makePkce() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function extractConsentId(html) {
    const m = /name="id"\s+value="([^"]+)"/.exec(html);
    assert.ok(m, 'consent page must include hidden id input');
    return m[1];
}

describe('single-owner OAuth 2.1 for claude.ai Custom Connectors', () => {
    it('hashes and verifies passphrases via scrypt and writes 0600 file', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-oauth-pw-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

        assert.throws(() => savePassphrase(tmp, 'short'), /at least 8/);
        const file = savePassphrase(tmp, 'correct horse battery staple');
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const stored = fs.readFileSync(file, 'utf8');
        assert.equal(verifyPassphrase('correct horse battery staple', stored), true);
        assert.equal(verifyPassphrase('wrong passphrase', stored), false);
        assert.equal(verifyPassphrase('x', 'not-a-hash'), false);
        assert.notEqual(hashPassphrase('same-secret'), hashPassphrase('same-secret'));
    });

    it('completes full claude.ai OAuth 2.1 + PKCE flow, serves MCP tools, rotates refresh tokens, and enforces lockout', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-oauth-e2e-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

        const stateDir = path.join(tmp, 'state');
        const cwd = ensureEmptyCwd(stateDir);
        const passphrase = 'super-secret-owner-pass';
        savePassphrase(stateDir, passphrase);

        const registry = createRegistry({
            agents: [{ id: 'gemini-4-neon-high', provider: 'gemini', label: 'Gemini 4 Neon (High)' }],
            cwd,
            runners: {
                gemini: async ({ prompt }) => ({ ok: true, text: `gem:${prompt}`, sessionId: 's-1' }),
                codex: async () => ({ ok: true, text: 'unused' }),
                claude: async () => ({ ok: true, text: 'unused' }),
            },
        });

        await assert.rejects(
            () => startHttpServer({ registry, host: '127.0.0.1', port: 0, publicUrl: 'http://example.com', stateDir }),
            /must use https/,
        );

        // Start on ephemeral loopback port; bind publicUrl to the same local origin for testing.
        const srv = await startHttpServer({
            registry,
            host: '127.0.0.1',
            port: 0,
            publicUrl: 'http://127.0.0.1',
            stateDir,
        });
        await srv.close();

        // Re-start with exact port so issuerUrl and resourceUrl match live requests.
        const probePort = srv.port;
        const baseUrl = `http://127.0.0.1:${probePort}`;
        const live = await startHttpServer({
            registry,
            host: '127.0.0.1',
            port: probePort,
            publicUrl: baseUrl,
            stateDir,
        });
        cleanups.push(() => live.close());

        const health = await fetch(`${baseUrl}/health`);
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true, auth: 'oauth2.1', agents: 1 });

        // 1. Metadata discovery endpoints.
        const asMetaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
        assert.equal(asMetaRes.status, 200);
        const asMeta = await asMetaRes.json();
        assert.equal(asMeta.registration_endpoint, `${baseUrl}/register`);
        assert.equal(asMeta.authorization_endpoint, `${baseUrl}/authorize`);
        assert.equal(asMeta.token_endpoint, `${baseUrl}/token`);

        const prMetaRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
        assert.equal(prMetaRes.status, 200);
        const prMeta = await prMetaRes.json();
        assert.equal(prMeta.resource, `${baseUrl}/mcp`);

        // Unauthenticated /mcp call is rejected with 401.
        const unauth = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(unauth.status, 401);

        // 2. Dynamic Client Registration: refuse arbitrary redirect_uri, accept claude.ai callback.
        const badReg = await fetch(`${baseUrl}/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ client_name: 'evil', redirect_uris: ['https://evil.example/cb'] }),
        });
        assert.equal(badReg.status, 400);

        const callbackUri = ALLOWED_REDIRECT_URIS[0];
        const regRes = await fetch(`${baseUrl}/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                client_name: 'Claude.ai',
                redirect_uris: [callbackUri],
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
                token_endpoint_auth_method: 'none',
            }),
        });
        assert.equal(regRes.status, 201);
        const { client_id: clientId } = await regRes.json();

        // 3. Deny flow redirects back with error=access_denied.
        const pkceDeny = makePkce();
        const denyAuth = await fetch(`${baseUrl}/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: callbackUri,
            code_challenge: pkceDeny.challenge,
            code_challenge_method: 'S256',
            state: 'st-deny',
            resource: `${baseUrl}/mcp`,
        })}`);
        assert.equal(denyAuth.status, 200);
        assert.equal(denyAuth.headers.get('x-frame-options'), 'DENY');
        const denyId = extractConsentId(await denyAuth.text());
        const denyPost = await fetch(`${baseUrl}/consent`, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ id: denyId, action: 'deny' }),
        });
        assert.equal(denyPost.status, 302);
        const denyRedirect = new URL(denyPost.headers.get('location'));
        assert.equal(denyRedirect.searchParams.get('error'), 'access_denied');
        assert.equal(denyRedirect.searchParams.get('state'), 'st-deny');

        // 4. Approve flow: wrong passphrase -> 401, correct passphrase -> 302 with code.
        const pkce = makePkce();
        const authRes = await fetch(`${baseUrl}/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: callbackUri,
            code_challenge: pkce.challenge,
            code_challenge_method: 'S256',
            state: 'st-allow',
            resource: `${baseUrl}/mcp`,
        })}`);
        assert.equal(authRes.status, 200);
        const consentId = extractConsentId(await authRes.text());

        const wrongRes = await fetch(`${baseUrl}/consent`, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ id: consentId, action: 'allow', passphrase: 'nope' }),
        });
        assert.equal(wrongRes.status, 401);

        const okRes = await fetch(`${baseUrl}/consent`, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ id: consentId, action: 'allow', passphrase }),
        });
        assert.equal(okRes.status, 302);
        const okRedirect = new URL(okRes.headers.get('location'));
        assert.equal(`${okRedirect.origin}${okRedirect.pathname}`, callbackUri);
        assert.equal(okRedirect.searchParams.get('state'), 'st-allow');
        const code = okRedirect.searchParams.get('code');
        assert.ok(code);

        // 5. Exchange authorization code + PKCE verifier for access + refresh tokens.
        const tokRes = await fetch(`${baseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                client_id: clientId,
                code,
                code_verifier: pkce.verifier,
                redirect_uri: callbackUri,
                resource: `${baseUrl}/mcp`,
            }),
        });
        assert.equal(tokRes.status, 200);
        const tokens = await tokRes.json();
        assert.ok(tokens.access_token);
        assert.ok(tokens.refresh_token);

        // Replaying the same authorization code fails.
        const replayRes = await fetch(`${baseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                client_id: clientId,
                code,
                code_verifier: pkce.verifier,
                redirect_uri: callbackUri,
            }),
        });
        assert.equal(replayRes.status, 400);

        // 6. Call MCP tools over Streamable HTTP with the OAuth access token.
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
        });
        const client = new Client({ name: 'claude-ai-sim', version: '1.0.0' });
        await client.connect(transport);
        cleanups.push(() => client.close());

        const listed = textOf(await client.callTool({ name: 'list_agents', arguments: {} }));
        assert.equal(listed.agents[0].id, 'gemini-4-neon-high');

        const sent = textOf(await client.callTool({
            name: 'send_to_agent',
            arguments: { agent: 'gemini-4-neon-high', message: 'hello via oauth' },
        }));
        const reply = textOf(await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: sent.conversation_id, after: 0, wait_seconds: 5 },
        }));
        assert.equal(reply.replies[0].text, 'gem:hello via oauth');

        // 7. Refresh token rotation: new refresh succeeds, old refresh token is invalidated.
        const refRes = await fetch(`${baseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: clientId,
                refresh_token: tokens.refresh_token,
            }),
        });
        assert.equal(refRes.status, 200);
        const rotated = await refRes.json();
        assert.ok(rotated.access_token);
        assert.notEqual(rotated.refresh_token, tokens.refresh_token);

        const reusedRef = await fetch(`${baseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: clientId,
                refresh_token: tokens.refresh_token,
            }),
        });
        assert.equal(reusedRef.status, 400);

        // 8. Lockout after 5 wrong passphrases from the same IP.
        const pkceLock = makePkce();
        const lockAuth = await fetch(`${baseUrl}/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: callbackUri,
            code_challenge: pkceLock.challenge,
            code_challenge_method: 'S256',
            state: 'st-lock',
        })}`);
        const lockId = extractConsentId(await lockAuth.text());
        for (let i = 0; i < 5; i++) {
            const r = await fetch(`${baseUrl}/consent`, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ id: lockId, action: 'allow', passphrase: 'bad' }),
            });
            assert.equal(r.status, 401);
        }
        const locked = await fetch(`${baseUrl}/consent`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ id: lockId, action: 'allow', passphrase }),
        });
        assert.equal(locked.status, 429);
    });
});
