#!/usr/bin/env node
// CLI entry point for subagents-mcp.
//   subagents-mcp                                                 stdio MCP server (Claude Code, Cursor, Antigravity)
//   subagents-mcp --set-passphrase                                set owner passphrase for claude.ai OAuth 2.1
//   subagents-mcp --http --public-url https://<tunnel>            Streamable HTTP + OAuth 2.1 (claude.ai Custom Connector)
//   subagents-mcp --http --token <secret>                         Streamable HTTP + Bearer token
//   subagents-mcp --proxy [--port 3457]                           local subscription-CLI /v1/messages proxy for local Claude Code CLI
//   subagents-mcp --list                                          print discovered subscription agents as JSON

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureEmptyCwd } from './env.js';
import { startHttpServer } from './http-server.js';
import { buildMcpServer } from './mcp-server.js';
import { savePassphrase } from './oauth.js';
import { startProxyServer } from './proxy.js';
import { createRegistry, discoverAllAgents } from './registry.js';
import { ensureWorktreesDir, resolveAllowedRepos } from './worktree.js';

function parseArgs(argv) {
    const opts = {
        http: false,
        proxy: false,
        list: false,
        setPassphrase: false,
        host: '127.0.0.1',
        port: null,
        token: process.env.SUBAGENTS_TOKEN || '',
        publicUrl: process.env.SUBAGENTS_PUBLIC_URL || '',
        allowRepos: [],
    };
    const requireVal = (flag, next) => {
        if (next === undefined || next.startsWith('-')) throw new Error(`Missing value for ${flag}`);
        return next;
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--http') opts.http = true;
        else if (a === '--proxy') opts.proxy = true;
        else if (a === '--list') opts.list = true;
        else if (a === '--set-passphrase') opts.setPassphrase = true;
        else if (a === '--allow-repo') opts.allowRepos.push(requireVal('--allow-repo', argv[++i]));
        else if (a === '--host') opts.host = requireVal('--host', argv[++i]);
        else if (a === '--port') {
            const port = Number(requireVal('--port', argv[++i]));
            if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port: ${argv[i]}`);
            opts.port = port;
        } else if (a === '--token') opts.token = requireVal('--token', argv[++i]);
        else if (a === '--public-url') opts.publicUrl = requireVal('--public-url', argv[++i]);
        else if (a === '-h' || a === '--help') {
            console.error([
                'Usage: subagents-mcp [options]',
                '  (default)             Run MCP server over stdio (Claude Code / Cursor / Antigravity / OpenWorker)',
                '  --allow-repo <path>   Allow isolated git-worktree builds & repo diff reviews for <path> (repeatable; default is read-only)',
                '  --proxy               Run local subscription-CLI /v1/messages proxy for local Claude Code CLI',
                '  --set-passphrase      Set the owner passphrase for claude.ai OAuth 2.1 consent',
                '  --http                Run Streamable HTTP MCP server',
                '  --public-url <url>    Public HTTPS URL (enables OAuth 2.1 for claude.ai Custom Connectors)',
                '  --token <secret>      Static Bearer token (alternative to --public-url, >=16 chars)',
                '  --host <addr>         Bind address for --http / --proxy (default: 127.0.0.1)',
                '  --port <port>         Port (default: 3456 for --http, 3457 for --proxy)',
                '  --list                Print discovered subscription agents as JSON and exit',
            ].join('\n'));
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${a}`);
        }
    }
    return opts;
}

function promptPassphrase() {
    if (!process.stdin.isTTY) {
        return Promise.resolve(fs.readFileSync(0, 'utf8').replace(/\r?\n$/, ''));
    }
    return new Promise((resolve, reject) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        rl._writeToOutput = (s) => {
            if (s.includes('\n') || s.includes('passphrase')) process.stderr.write(s);
        };
        rl.question('New owner passphrase (min 8 chars): ', (first) => {
            process.stderr.write('\n');
            rl.question('Confirm passphrase: ', (second) => {
                process.stderr.write('\n');
                rl.close();
                if (first !== second) reject(new Error('Passphrases did not match.'));
                else resolve(first);
            });
        });
    });
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const stateDir = path.join(os.homedir(), '.local', 'state', 'subagents-mcp');
    const log = (...args) => console.error(...args);

    if (opts.setPassphrase) {
        const passphrase = await promptPassphrase();
        const saved = savePassphrase(stateDir, passphrase);
        log(`[subagents-mcp] owner passphrase saved (scrypt hash, 0600) at ${saved}`);
        return;
    }

    if (opts.proxy) {
        const cwd = ensureEmptyCwd(stateDir);
        const srv = await startProxyServer({ cwd, host: opts.host, port: opts.port ?? 3457, log });
        log(`[subagents-proxy] listening on ${srv.url} (subscription-only, $0 API billing)`);
        for (const r of srv.routes) {
            log(`  ${r.slot.padEnd(18)} -> ${r.provider}:${r.model} (${r.label})`);
        }
        log(`  All other models   -> https://api.anthropic.com (pass-through)`);
        log(`\nLaunch Claude Code (CLI / VS Code terminal):\n  ANTHROPIC_BASE_URL=${srv.url} claude`);
        log(`Note: Claude Code 2.1.331+ blocks custom ANTHROPIC_BASE_URL in \`claude remote-control\`; use \`--http --public-url\` (OAuth 2.1 MCP) for claude.ai web/mobile.`);
        return;
    }

    const agents = await discoverAllAgents({ log });

    if (opts.list) {
        process.stdout.write(`${JSON.stringify({ agents }, null, 2)}\n`);
        return;
    }

    const cwd = ensureEmptyCwd(stateDir);
    const allowedRepos = await resolveAllowedRepos(opts.allowRepos);
    const worktreesDir = ensureWorktreesDir(stateDir);
    const registry = createRegistry({ agents, cwd, worktreesDir, allowedRepos });

    if (opts.http) {
        if (opts.publicUrl && !fs.existsSync(path.join(stateDir, 'passphrase'))) {
            throw new Error('Owner passphrase not set yet. Run: node src/cli.js --set-passphrase');
        }
        const srv = await startHttpServer({
            registry,
            host: opts.host,
            port: opts.port ?? 3456,
            token: opts.token,
            publicUrl: opts.publicUrl,
            stateDir,
        });
        const target = srv.publicMcpUrl ? `${srv.publicMcpUrl} (local ${srv.url})` : srv.url;
        log(`[subagents-mcp] HTTP MCP (${srv.auth}) listening on ${target} — ${agents.length} subscription agent(s)`);
        return;
    }

    const server = buildMcpServer({ registry });
    await server.connect(new StdioServerTransport());
    log(`[subagents-mcp] stdio MCP ready (${agents.length} subscription agent(s))`);
}

function isExecutedDirectly() {
    if (!process.argv[1]) return false;
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
}

if (isExecutedDirectly()) {
    main().catch((err) => {
        console.error(`[subagents-mcp] fatal: ${err.message}`);
        process.exit(1);
    });
}
