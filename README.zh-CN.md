# subagents-mcp

[English](README.md) | 简体中文

[![CI](https://github.com/aattaran/subagents-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/aattaran/subagents-mcp/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**零 API 费用，在 Claude Code、OpenWorker、Cursor 和 `claude.ai` 里直接调用 DeepSeek、Qwen、GLM（本地 Ollama）、Kimi Code、Google Gemini、ChatGPT Codex 和 Claude，并支持隔离 git worktree 编写与跨家族对抗审查（`v0.4`）。**

![subagents-mcp demo](screenshots/demo.gif)

来自 [deepclaude](https://github.com/aattaran/deepclaude)（★2,200+）作者的全新开源项目：`subagents-mcp` 不需要任何付费 API Key，也不做云端 API 代理。它把你本机已登录的订阅制 CLI 以及本地 Ollama 模型统一封装成标准 **MCP（Model Context Protocol）** 工具，让你在 Claude Code 或 `claude.ai` 里自由切换多模型，并完整保留多轮上下文。

> **为什么要多模型协作？（[126 次实测基准](https://aattaran.github.io/agent-orchestration-bench/)）：** 横跨 4 家厂商 8 个模型的 126 次隔离实测显示，用低价模型写代码（`DeepSeek Flash`）搭配跨家族模型审查（`Claude Sonnet` 或 `Gemini 4 Neon`），比“顶级模型写代码 + 低价模型审查”快 **2.8 倍**（`1,313s` vs `3,693s`），捕获的真实 Bug 多出最高 **3 倍**，且完胜单会话内置 Orchestrator 模式（`0/4` 检出、`2.0×` Token 消耗）。[完整数据与图表 →](https://github.com/aattaran/agent-orchestration-bench)

---

## 支持的模型与后端（全部 \$0 API 费用）

启动时自动探测已安装的工具，未安装的会被安静跳过：

| 后端 | 支持模型 | 登录 / 运行方式 | 隔离策略 |
| --- | --- | --- | --- |
| **Ollama（本地开源模型）** | **DeepSeek R1/V3/V4**、**Qwen3-Coder**、**GLM-4**、**Kimi K2**、Llama 等 | `ollama pull deepseek-r1`（仅允许本机 `127.0.0.1:11434`） | 纯对话，无工具调用，天然只读 |
| **Kimi Code CLI (`kimi`)** | Moonshot Kimi Code 订阅 | `kimi login`（OAuth 订阅登录） | `--plan` + 空 `0700` 目录 + 清除 `KIMI_API_KEY` |
| **Gemini (`agy` / `gemini`)** | Google AI 订阅 / Gemini CLI 免费 OAuth 额度 | `agy` 或 `gemini` OAuth 登录 | 锁定 7 类通配符 deny / `--approval-mode plan` |
| **OpenAI Codex (`codex`)** | ChatGPT 订阅 | `codex login` | `--sandbox read-only` + 清除 `OPENAI_API_KEY` |
| **Claude Code (`claude`)** | Claude 订阅 | `claude auth login` | `--permission-mode plan` + 清除 `ANTHROPIC_API_KEY` |

---

## 快速开始

### 1. 一条命令接入 Claude Code（无需 git clone）

```bash
claude mcp add subagents -- npx -y github:aattaran/subagents-mcp
# 如需启用 v0.4 隔离 git worktree 编写与跨家族 diff 审查（默认仍完全只读）：
claude mcp add subagents -- npx -y github:aattaran/subagents-mcp --allow-repo /path/to/your/repo
```

### 1b. 接入 OpenWorker (`andrewyng/openworker`)

在 OpenWorker 的 MCP 配置中加入 `subagents-mcp`，即可让 OpenWorker 以 **\$0 API 费用**调用你已订阅的 Claude / Codex / Gemini / Kimi 与本地 Ollama，并自动执行跨家族代码审查：

```json
{
  "mcpServers": {
    "subagents": {
      "command": "npx",
      "args": ["-y", "github:aattaran/subagents-mcp", "--allow-repo", "/path/to/your/repo"]
    }
  }
}
```

查看本机已自动发现的模型：

```bash
npx -y github:aattaran/subagents-mcp --list
```

### 2. 直接接入 `claude.ai` 网页版 / iPhone 手机端（内置 OAuth 2.1）

`claude.ai` Custom Connectors 要求 HTTPS + OAuth 2.1。`subagents-mcp` 内置了单人专用 OAuth 2.1 服务器（支持 PKCE `S256`、`scrypt` 口令验证、Refresh Token 轮换与防爆破锁定）：

```bash
# 1. 设置口令（仅需一次）
npx -y github:aattaran/subagents-mcp --set-passphrase

# 2. 用 Cloudflare Tunnel 暴露本地端口
cloudflared tunnel --url http://127.0.0.1:3456

# 3. 启动 OAuth 2.1 HTTP MCP 服务
npx -y github:aattaran/subagents-mcp --http --public-url https://<你的tunnel域名>
```

然后在 `claude.ai` → **Settings → Connectors → Add custom connector** 填入 `https://<你的tunnel域名>/mcp` 即可在桌面端和手机端直接调用 DeepSeek / Qwen / Kimi / Gemini / Codex。

---

## 核心安全设计

1. **绝不悄悄扣 API 费**：启动子进程前强制剥离所有 `*_API_KEY` 和 `GOOGLE_APPLICATION_CREDENTIALS`；Ollama 仅允许回环地址（`127.0.0.1` / `localhost`）。
2. **只读沙箱隔离**：所有无头子进程均在专属空 `0700` 目录运行，并在启动前校验目录为空；针对 `agy 1.5.20` 锁定全部 7 项通配符 `permissions.deny` 规则。
3. **隔离测试**：附带非 root `--network=none` Docker 测试套件（`npm run test:isolated`）。

---

## MCP 工具

| 工具 | 说明 |
| --- | --- |
| `list_agents` | 列出本机所有已发现的本地 Ollama 与订阅制 CLI 模型（含 `family` 家族标识、`write_capable` 写能力与繁忙状态） |
| `send_to_agent` | 在空 `0700` 目录中发起只读多轮对话 |
| `build_in_worktree` | 在独立 `git worktree` 分支中调用可写模型改代码（需 `--allow-repo` 显式授权，绝不改动主工作区；支持用 `conversation_id` 就地修复审查问题） |
| `review_diff` | 跨家族只读对抗代码审查（支持 `build_conversation_id`、`repo_path` 或直接传 `diff`；自动过滤 `.env*`，默认拒绝同家族互审，返回结构化 `PASS`/`FAIL` 结论） |
| `remove_worktree` | 安全清理 `build_in_worktree` 创建的隔离 worktree 与 `subagents/*` 分支 |
| `get_reply` | 长轮询获取模型回复（含构建变更文件列表与审查 `PASS`/`FAIL` 结论） |
| `list_conversations` | 按最新优先列出当前与历史会话（含 `chat`/`build`/`review` 类型与状态） |
| `cancel_conversation` | 中止运行中或排队中的会话轮次，立即终止底层子进程/请求并释放并发槽位 |
| `get_status` | 查看服务健康状态、版本、运行时间、各后端模型数、worktree 授权状态与并发槽位使用情况 |

---

## 作者与生态

- 126 次多模型编排实测：[交互式看板](https://aattaran.github.io/agent-orchestration-bench/) · [GitHub 数据](https://github.com/aattaran/agent-orchestration-bench) · [技术复盘](https://zoops.dev/blog/agent-orchestration-bench)
- 订阅技术通讯（开源发布与架构复盘）：[Substack](https://alizoops.substack.com) · 全部项目：[zoops.dev](https://zoops.dev)
- 关注 [@aattaran](https://github.com/aattaran) 获取后续开源多 Agent 工具更新
- 需要低价 API 后端（DeepSeek / OpenRouter）？查看 [deepclaude](https://github.com/aattaran/deepclaude)（★2,200+）
- 投票决定下一个支持的 CLI：[Discussions](https://github.com/aattaran/subagents-mcp/discussions/1) · 联系邮箱 `ali@zoops.dev`

## License

MIT
