# subagents-mcp

English | [简体中文](README.zh-CN.md)

[![CI](https://github.com/aattaran/subagents-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/aattaran/subagents-mcp/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Use DeepSeek, Qwen, GLM (via local Ollama), Kimi Code, Google Gemini (`agy` + `gemini`), ChatGPT Codex, and Claude inside Claude Code and `claude.ai` — with \$0 API billing and zero API keys.**

![subagents-mcp demo](screenshots/demo.gif)

Pay-per-token API proxies get expensive fast when you already pay for monthly AI subscriptions or run open-weight models locally. From the author of [deepclaude](https://github.com/aattaran/deepclaude) (★2,200+), `subagents-mcp` exposes your locally signed-in subscription CLIs and local Ollama models over the standard **Model Context Protocol (MCP)** so you can select and message DeepSeek, Qwen, Kimi, Gemini, Codex, and Claude side by side with multi-turn session resume.

> **Why multi-model? ([126-run live benchmark](https://aattaran.github.io/agent-orchestration-bench/)):** Across 8 models and 4 providers, pairing a cheap builder (`DeepSeek Flash`) with a cross-family reviewer (`Claude Sonnet` or `Gemini 4 Neon`) ran **2.8× faster** (`1,313s` vs `3,693s`) and caught up to **3× more real bugs** than top-tier builder + cheap reviewer, while beating built-in single-session Orchestrator mode (`0/4` catches, `2.0×` tokens). [Full data & charts →](https://github.com/aattaran/agent-orchestration-bench)

### `deepclaude` vs `subagents-mcp`

| | [deepclaude](https://github.com/aattaran/deepclaude) | **subagents-mcp** |
|---|---|---|
| **Billing** | Pay-per-token API keys (DeepSeek / OpenRouter) | **\$0 API billing** — local subscriptions + local Ollama |
| **Models** | Anthropic-compatible API backends | **DeepSeek / Qwen / GLM (Ollama)**, **Kimi Code (`kimi`)**, **Gemini (`agy` + `gemini`)**, **Codex**, and **Claude** |
| **Works in `claude.ai` web & mobile?** | No (CLI proxy) | **Yes** — built-in single-owner OAuth 2.1 MCP Custom Connector |
| **Works in Claude Code?** | Yes (`ANTHROPIC_BASE_URL`) | **Yes** — 1-command stdio MCP + `/agents` presets + local CLI `--proxy` |
| **API key leak protection** | Needs API key | Hard-strips every `*_API_KEY` & `GOOGLE_APPLICATION_CREDENTIALS` before spawn |

---

## How It Works

![subagents-mcp architecture](screenshots/hero.svg)

```
Claude Code / Cursor / Antigravity / claude.ai (MCP client)
        │  MCP (stdio or Streamable HTTP)
        ▼
  subagents-mcp  (list_agents · send_to_agent · get_reply · list_conversations · cancel_conversation · get_status)
        │  strips EVERY *_API_KEY & GOOGLE_APPLICATION_CREDENTIALS
        │  runs inside an isolated empty 0700 directory
        ├──► ollama (local loopback 127.0.0.1:11434 — DeepSeek/Qwen/GLM, pure read-only chat)
        ├──► kimi   (Moonshot Kimi Code subscription — --plan mode)
        ├──► agy    (Google AI subscription — Gemini models, all 7 wildcard tool actions denied)
        ├──► gemini (Google OAuth free tier — --approval-mode plan)
        ├──► codex  (ChatGPT subscription — read-only sandbox)
        └──► claude (Claude subscription — read-only plan mode)
```

### Hard Safety & Cost Guarantees
- **\$0 API billing by construction:** every `*_API_KEY` environment variable (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, etc.) and `GOOGLE_APPLICATION_CREDENTIALS` are stripped before spawning any CLI. If you aren't signed in to a subscription, the CLI reports it instead of silently billing an API key.
- **No workspace mutation:** all runners execute in an isolated empty `0700` directory (`~/.local/state/subagents-mcp/sandbox-cwd`) and fail loudly on startup if it is non-empty.
- **Hard tool lockout:**
  - `agy` runs with session-only `--settings` pinning `toolPermission: "request-review"` and denying all 7 wildcard permission categories (`command(*)`, `write_file(*)`, `read_file(*)`, `mcp(*)`, `execute_url(*)`, `download_url(*)`, `read_url(*)`).
  - `codex` runs with `--sandbox read-only` (and `-c sandbox_mode="read-only"` on resume).
  - `claude` runs with `--permission-mode plan`.
- **Multi-turn context:** passing `conversation_id` back to `send_to_agent` resumes the underlying CLI conversation (`--conversation`, `codex exec resume`, `--resume`).

---

## Prerequisites

Install and sign in (via subscription login or local Ollama, **no API keys**) to whichever backends you want available — any missing CLI or stopped Ollama daemon is skipped cleanly at startup:

- **DeepSeek / Qwen / GLM / Kimi K2 (Local, \$0):** [Ollama](https://ollama.com) — run `ollama pull deepseek-r1` or `ollama pull qwen3-coder` (auto-discovered on loopback `127.0.0.1:11434`, pure read-only chat).
- **Kimi Code (Moonshot subscription):** [Kimi Code CLI (`kimi`)](https://github.com/MoonshotAI/kimi-cli) — run `kimi login` (OAuth device-code login, runs with `--plan`).
- **Gemini (Google AI subscription):** [Antigravity CLI (`agy`)](https://antigravity.google) (`agy models`) and/or [Gemini CLI (`gemini`)](https://github.com/google-gemini/gemini-cli) (free Google OAuth tier, runs with `--approval-mode plan`).
- **Codex (ChatGPT subscription):** [OpenAI Codex CLI (`codex`)](https://github.com/openai/codex) — run `codex login`.
- **Claude (Claude subscription):** [Claude Code CLI (`claude`)](https://docs.anthropic.com/en/docs/claude-code) — run `claude auth login`.

---

## Quick Start

### 1. One-Command Install in Claude Code (no git clone needed)

Register the MCP server directly via `npx`:

```bash
claude mcp add subagents -- npx -y github:aattaran/subagents-mcp
```

Verify which subscription agents are detected on your machine:

```bash
npx -y github:aattaran/subagents-mcp --list
```

*(Prefer a local checkout? `git clone https://github.com/aattaran/subagents-mcp.git && cd subagents-mcp && npm install && node src/cli.js --list`.)*

Optional — copy the bundled subagent presets so `gemini` and `codex` show up directly in Claude Code's `/agents` picker:

```bash
mkdir -p ~/.claude/agents
cp claude-agents/*.md ~/.claude/agents/
```

### 2. Connect directly to `claude.ai` (Web, Desktop & Mobile — built-in OAuth 2.1)

`claude.ai` Custom Connectors require OAuth 2.1 over HTTPS. `subagents-mcp` includes a built-in single-owner OAuth 2.1 server (Dynamic Client Registration, PKCE, scrypt owner passphrase consent, refresh token rotation, and brute-force lockout).

**Step 1 — Set your owner passphrase once:**

```bash
node src/cli.js --set-passphrase
```

**Step 2 — Expose localhost over HTTPS (e.g. Cloudflare Tunnel):**

```bash
cloudflared tunnel --url http://127.0.0.1:3456
# Copy the https://<your-tunnel-url> printed by cloudflared
```

*(For a permanent hostname, use a named Cloudflare Tunnel pointing to `http://127.0.0.1:3456`.)*

**Step 3 — Start `subagents-mcp` in OAuth 2.1 mode:**

```bash
node src/cli.js --http --port 3456 --public-url https://<your-tunnel-url>
```

**Step 4 — Add the Custom Connector in `claude.ai`:**

1. In `claude.ai`, go to **Settings → Connectors → Add custom connector**.
2. Enter your MCP URL: `https://<your-tunnel-url>/mcp`.
3. Click **Connect** → enter your owner passphrase on the consent page → click **Allow**.
4. In any `claude.ai` chat (web, desktop, or mobile), enable the connector and say *"List my agents"* or *"Ask `gemini-4-neon-high` to ..."*.

### 3. Local Claude Code CLI Slot Proxy (`--proxy`)

Want to route unused legacy slots (`Opus 5`, `Sonnet 5`, `Haiku 4.5`) in **local Claude Code CLI** (`/model` or `--model`) to subscription-backed **Gemini 4 Neon**, **Gemini 4 Carbon**, or **Codex** at **\$0 API billing** while keeping `Opus 5.5` / `Sonnet 5.5` / `Haiku 5.5` untouched on Anthropic?

**Step 1 — Start the local subscription-CLI proxy:**

```bash
npm run proxy
# Listening on http://127.0.0.1:3457:
#   Opus 5 / Opus 4.7 -> gemini:gemini-4-neon-high (Gemini 4 Neon)
#   Sonnet 5          -> gemini:gemini-4-carbon-high (Gemini 4 Carbon)
#   Haiku 4.5         -> codex:codex (Codex)
#   All other models  -> https://api.anthropic.com (pass-through)
```

**Step 2 — Launch local Claude Code pointed at the proxy:**

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3457 claude --model claude-opus-5
```

> **Measured limitation on `claude.ai/code` (`claude remote-control`):** Claude Code `2.1.331+` explicitly refuses `claude remote-control` whenever `ANTHROPIC_BASE_URL` does not point at `api.anthropic.com` (*"Remote Control is only available when using Claude via api.anthropic.com"*). So the `--proxy` path works for **local Claude Code CLI / terminal sessions**, while **`claude.ai` web/mobile** should use **Section 2 (built-in OAuth 2.1 MCP Custom Connector)**.
>
> *Note:* Mapped slots stream text/reasoning replies live from `agy` / `codex` (read-only/tool-locked, \$0 API cost); switch back to `Opus 5.5` / `Sonnet 5.5` whenever you want native Claude Code file/shell tool execution. An optional companion userscript ([`browser/claude-ai-relabel.user.js`](browser/claude-ai-relabel.user.js)) is included for reference.

### 4. Static Bearer Token HTTP Mode (non-OAuth MCP clients)

```bash
export SUBAGENTS_TOKEN="$(openssl rand -hex 32)"
node src/cli.js --http --port 3456
```

Binds to `127.0.0.1:3456` by default and requires `Authorization: Bearer <token>` on `/mcp` (constant-time verified).

---

## MCP Tools

| Tool | Description |
|------|-------------|
| `list_agents` | Lists every discovered local Ollama and subscription CLI agent (`id`, `provider`, `label`, `busy`). |
| `send_to_agent` | Starts or continues a conversation (`agent`, `message`, optional `conversation_id`). Returns `conversation_id` immediately so long turns never time out MCP calls. |
| `get_reply` | Long-polls (up to 25s per call) for replies newer than `after` while working, or returns immediately once `answered` or `cancelled`. |
| `list_conversations` | Lists active and recent conversations (newest first, optional `status` filter and `limit`) to resume, poll, or cancel. |
| `cancel_conversation` | Aborts any in-flight or queued turn for a `conversation_id`, terminating its subprocess/request and freeing the concurrency slot. |
| `get_status` | Reports server health, version, uptime, discovered agents by provider, concurrency slot usage, and conversation counts. |

---

## Development & Tests

```bash
# Fast host test suite (fake CLIs, no network)
npm test

# Full isolated Docker test run (--network=none, non-root user, live proxy/OAuth CLI smoke)
npm run test:isolated
```

Runs Node's built-in test runner (`node --test`) across environment sanitization, subprocess runners (verifying env stripping, argv lockouts, split multibyte UTF-8 streaming, denied tools, and multi-turn resume), single-owner OAuth 2.1 + PKCE, local `/v1/messages` proxy streaming + pass-through, and end-to-end stdio + Streamable HTTP MCP flows.

> **Subscription terms note:** Before driving any subscription CLI from a custom setup or UI, verify that your usage complies with the provider's current subscription Terms of Service. Never put a paid API key into this tool's environment.

## Glama MCP Directory

[![subagents-mcp MCP server](https://glama.ai/mcp/servers/aattaran/subagents-mcp/badge)](https://glama.ai/mcp/servers/aattaran/subagents-mcp)

View [subagents-mcp on Glama](https://glama.ai/mcp/servers/aattaran/subagents-mcp) to browse its MCP tools, check its quality score, or test it online with [MCP Inspector](https://glama.ai/mcp/inspector).

---

## Built by Ali Attaran

- **126-Run Multi-Model Benchmark:** [Interactive Dashboard](https://aattaran.github.io/agent-orchestration-bench/) · [GitHub Data](https://github.com/aattaran/agent-orchestration-bench) · [Engineering Write-Up](https://zoops.dev/blog/agent-orchestration-bench)
- **Newsletter (new open-source drops & engineering teardowns):** [Subscribe on Substack](https://alizoops.substack.com)
- Follow [@aattaran](https://github.com/aattaran) on GitHub or browse all tools & apps at [zoops.dev](https://zoops.dev)
- Also check out [deepclaude](https://github.com/aattaran/deepclaude) (★2,200+) if you prefer running Claude Code on cheaper API backends
- Vote on which subscription CLI we should add next in [Discussions](https://github.com/aattaran/subagents-mcp/discussions/1) or reach out at `ali@zoops.dev`

## License

MIT
