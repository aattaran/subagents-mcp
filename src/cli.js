#!/usr/bin/env node
// CLI entry point for subagents-mcp.
//   subagents-mcp                                      stdio MCP server (Claude Code, Cursor, Antigravity, Claude Desktop)
//   subagents-mcp --http --port 3456 --token <secret>  Streamable HTTP MCP server (Bearer auth, loopback by default)
//   subagents-mcp --list                               discover available subscription agents and print JSON

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureEmptyCwd } from './env.js';
import { startHttpServer } from './http-server.js';
import { buildMcpServer } from './mcp-server.js';
import { createRegistry, discoverAllAgents } from './registry.js';

function parseArgs(argv) {
    const opts = { http: false, list: false, host: '127.0.0.1', port: 3456, token: process.env.SUBAGENTS_TOKEN || '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--http') opts.http = true;
        else if (a === '--list') opts.list = true;
        else if (a === '--host') opts.host = argv[++i];
        else if (a === '--port') opts.port = Number(argv[++i]);
        else if (a === '--token') opts.token = argv[++i];
        else if (a === '-h' || a === '--help') {
            console.error([
                'Usage: subagents-mcp [options]',
                '  (default)        Run MCP server over stdio',
                '  --http           Run Streamable HTTP MCP server',
                '  --host <addr>    Bind address for --http (default: 127.0.0.1)',
                '  --port <port>    Port for --http (default: 3456)',
                '  --token <secret> Bearer token for --http (or SUBAGENTS_TOKEN env, >=16 chars)',
                '  --list           Print discovered subscription agents as JSON and exit',
            ].join('\n'));
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${a}`);
        }
    }
    return opts;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const log = (...args) => console.error(...args);
    const agents = await discoverAllAgents({ log });

    if (opts.list) {
        process.stdout.write(`${JSON.stringify({ agents }, null, 2)}\n`);
        return;
    }

    const stateDir = path.join(os.homedir(), '.local', 'state', 'subagents-mcp');
    const cwd = ensureEmptyCwd(stateDir);
    const registry = createRegistry({ agents, cwd });

    if (opts.http) {
        const srv = await startHttpServer({ registry, host: opts.host, port: opts.port, token: opts.token });
        log(`[subagents-mcp] HTTP MCP listening on ${srv.url} (${agents.length} subscription agent(s))`);
        return;
    }

    const server = buildMcpServer({ registry });
    await server.connect(new StdioServerTransport());
    log(`[subagents-mcp] stdio MCP ready (${agents.length} subscription agent(s))`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((err) => {
        console.error(`[subagents-mcp] fatal: ${err.message}`);
        process.exit(1);
    });
}
