import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ensureEmptyCwd } from '../src/env.js';
import { buildMcpServer } from '../src/mcp-server.js';
import { createRegistry } from '../src/registry.js';
import { parseReviewVerdict, providerFamily } from '../src/review.js';
import { runClaude } from '../src/runners/claude.js';
import { runCodex } from '../src/runners/codex.js';
import { buildAgyWriteSettings, runGemini } from '../src/runners/gemini.js';
import { runGeminiCli } from '../src/runners/gemini-cli.js';
import {
    MAX_WORKTREES,
    collectGitDiff,
    createWorktree,
    ensureWorktreesDir,
    probeBwrap,
    removeWorktree,
    resolveAllowedRepos,
    validateGitRef,
} from '../src/worktree.js';

const cleanups = [];
afterEach(async () => {
    while (cleanups.length) {
        const fn = cleanups.pop();
        try { await fn(); } catch {}
    }
});

function initGitRepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET_TOKEN=super-secret-value\n');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', '.env.local'), 'NESTED_SECRET=hidden\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'init'], { cwd: dir });
    return fs.realpathSync(dir);
}

function makeFakeBin(dir, name, script) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
    return file;
}

describe('worktree builds & cross-family adversarial review (v0.4)', () => {
    it('enforces repo allowlist, validates git refs, and excludes .env* from diffs', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-wt-guard-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

        const repoA = initGitRepo(path.join(tmp, 'repo-a'));
        const repoB = initGitRepo(path.join(tmp, 'repo-b'));
        const allowed = await resolveAllowedRepos([repoA]);
        const stateDir = path.join(tmp, 'state');
        const wtDir = ensureWorktreesDir(stateDir);

        assert.throws(() => validateGitRef('--upload-pack=evil'), /Invalid git ref/);
        assert.throws(() => validateGitRef('main..HEAD'), /Invalid git ref/);
        assert.equal(validateGitRef('HEAD'), 'HEAD');

        const wt = await createWorktree({ repoDir: repoA, repoSlug: 'repo-a', worktreesDir: wtDir, key: 'k1' });
        assert.ok(fs.existsSync(wt.worktreeDir));
        assert.match(wt.branch, /^subagents\/repo-a-[0-9a-f]{12}$/);

        // Modify both app.js and tracked/untracked .env files inside the worktree
        fs.writeFileSync(path.join(wt.worktreeDir, 'app.js'), 'export const add = (a, b) => a + b + 1;\n');
        fs.writeFileSync(path.join(wt.worktreeDir, '.env'), 'SECRET_TOKEN=mutated-secret\n');
        fs.writeFileSync(path.join(wt.worktreeDir, '.env.prod'), 'PROD_KEY=leaked\n');
        fs.writeFileSync(path.join(wt.worktreeDir, 'newfile.js'), 'export const ok = true;\n');

        const snap = await collectGitDiff({ targetDir: wt.worktreeDir, baseRef: wt.baseCommit });
        assert.deepEqual(snap.changedFiles, ['app.js']);
        assert.deepEqual(snap.untrackedFiles, ['newfile.js']);
        assert.match(snap.diff, /a \+ b \+ 1/);
        assert.match(snap.diff, /export const ok = true;/);
        assert.doesNotMatch(snap.diff, /SECRET_TOKEN|mutated-secret|PROD_KEY|leaked/);

        // Even if the builder commits inside the worktree (moving HEAD), baseCommit still captures all changes
        execFileSync('git', ['add', 'app.js'], { cwd: wt.worktreeDir });
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'builder commit'], { cwd: wt.worktreeDir });
        const committedSnap = await collectGitDiff({ targetDir: wt.worktreeDir, baseRef: wt.baseCommit });
        assert.deepEqual(committedSnap.changedFiles, ['app.js']);
        assert.match(committedSnap.diff, /a \+ b \+ 1/);

        // Main checkout remains untouched
        assert.equal(fs.readFileSync(path.join(repoA, 'app.js'), 'utf8'), 'export const add = (a, b) => a + b;\n');

        // Refuses removing outside worktreesDir
        await assert.rejects(
            () => removeWorktree({ repoDir: repoA, worktreeDir: repoB, branch: 'main', worktreesDir: wtDir }),
            /outside/,
        );

        const rm = await removeWorktree({ repoDir: repoA, worktreeDir: wt.worktreeDir, branch: wt.branch, worktreesDir: wtDir });
        assert.equal(rm.removed, true);
        assert.equal(rm.branchDeleted, true);
        assert.equal(fs.existsSync(wt.worktreeDir), false);
        assert.equal(allowed.has(repoA), true);
        assert.equal(allowed.has(repoB), false);
    });

    it('runs full build_in_worktree -> cross-family review_diff -> fix -> PASS -> remove_worktree MCP flow', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-e2e-v4-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

        const repo = initGitRepo(path.join(tmp, 'demo-repo'));
        const otherRepo = initGitRepo(path.join(tmp, 'unlisted-repo'));
        const stateDir = path.join(tmp, 'state');
        const cwd = ensureEmptyCwd(stateDir);
        const worktreesDir = ensureWorktreesDir(stateDir);
        const allowedRepos = await resolveAllowedRepos([repo]);

        const seenCalls = [];
        let buildTurn = 0;
        let reviewTurn = 0;
        const registry = createRegistry({
            agents: [
                { id: 'codex', provider: 'codex', label: 'Codex' },
                { id: 'claude', provider: 'claude', label: 'Claude' },
                { id: 'ollama:deepseek-r1', provider: 'ollama', label: 'DeepSeek R1' },
            ],
            cwd,
            worktreesDir,
            allowedRepos,
            runners: {
                codex: async ({ cwd: runCwd, mode, prompt, resumeId }) => {
                    buildTurn++;
                    seenCalls.push({ who: 'codex', cwd: runCwd, mode, resumeId, prompt });
                    if (buildTurn === 1) {
                        fs.writeFileSync(path.join(runCwd, 'app.js'), 'export const add = (a, b) => a - b;\n');
                        fs.writeFileSync(path.join(runCwd, '.env'), 'SECRET_TOKEN=changed-must-not-leak\n');
                        return { ok: true, text: 'Implemented add in app.js', sessionId: 'codex-wt-1' };
                    }
                    fs.writeFileSync(path.join(runCwd, 'app.js'), 'export const add = (a, b) => Number(a) + Number(b);\n');
                    return { ok: true, text: 'Fixed sign bug in app.js', sessionId: 'codex-wt-1' };
                },
                claude: async ({ cwd: runCwd, mode, prompt }) => {
                    reviewTurn++;
                    seenCalls.push({ who: 'claude', cwd: runCwd, mode, prompt });
                    if (reviewTurn === 1) {
                        return { ok: true, text: 'VERDICT: FAIL\n1. app.js:1 subtracts instead of adding.', sessionId: 'cl-rev-1' };
                    }
                    return { ok: true, text: 'VERDICT: PASS\nNo blocking issues found.', sessionId: 'cl-rev-2' };
                },
                ollama: async () => ({ ok: true, text: 'VERDICT: PASS\nClean diff.', sessionId: 'ol-1' }),
            },
        });

        const server = buildMcpServer({ registry });
        const [sT, cT] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'v4-tester', version: '1.0.0' });
        await Promise.all([server.connect(sT), client.connect(cT)]);
        cleanups.push(async () => { await client.close(); await server.close(); });

        // 1. list_agents exposes family & write_capable
        const agentsRes = JSON.parse((await client.callTool({ name: 'list_agents', arguments: {} })).content[0].text);
        const byId = new Map(agentsRes.agents.map((a) => [a.id, a]));
        assert.equal(byId.get('codex').family, 'openai');
        assert.equal(byId.get('codex').write_capable, true);
        assert.equal(byId.get('claude').family, 'anthropic');
        assert.equal(byId.get('ollama:deepseek-r1').family, 'deepseek');
        assert.equal(byId.get('ollama:deepseek-r1').write_capable, false);

        // 2. Refuses read-only agent and unallowlisted repo
        const roErr = await client.callTool({
            name: 'build_in_worktree',
            arguments: { agent: 'ollama:deepseek-r1', repo_path: repo, message: 'edit' },
        });
        assert.equal(roErr.isError, true);
        assert.match(roErr.content[0].text, /read-only/);

        const unlistedErr = await client.callTool({
            name: 'build_in_worktree',
            arguments: { agent: 'codex', repo_path: otherRepo, message: 'edit' },
        });
        assert.equal(unlistedErr.isError, true);
        assert.match(unlistedErr.content[0].text, /not in --allow-repo allowlist/);

        // 3. Start isolated worktree build with codex (openai)
        const buildStart = JSON.parse((await client.callTool({
            name: 'build_in_worktree',
            arguments: { agent: 'codex', repo_path: repo, message: 'Implement add' },
        })).content[0].text);
        assert.equal(buildStart.status, 'working');
        assert.ok(buildStart.worktree_path.startsWith(fs.realpathSync(worktreesDir)));

        const buildReply = JSON.parse((await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: buildStart.conversation_id, wait_seconds: 5 },
        })).content[0].text);
        assert.equal(buildReply.status, 'answered');
        assert.equal(buildReply.kind, 'build');
        assert.deepEqual(buildReply.worktree.changed_files, ['app.js']);
        assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const add = (a, b) => a + b;\n');

        // 4. send_to_agent refuses resuming a build conversation
        const wrongTool = await client.callTool({
            name: 'send_to_agent',
            arguments: { conversation_id: buildStart.conversation_id, message: 'hello' },
        });
        assert.equal(wrongTool.isError, true);
        assert.match(wrongTool.content[0].text, /build_in_worktree/);

        // 5. Same-family review (codex reviewing codex) is REFUSED by default
        const sameFam = await client.callTool({
            name: 'review_diff',
            arguments: { agent: 'codex', build_conversation_id: buildStart.conversation_id },
        });
        assert.equal(sameFam.isError, true);
        assert.match(sameFam.content[0].text, /Cross-family review required/);
        assert.match(sameFam.content[0].text, /claude \[anthropic\]/);

        // 6. Cross-family review (claude reviewing codex) succeeds, runs read-only in empty cwd, strips .env*, parses FAIL
        const rev1 = JSON.parse((await client.callTool({
            name: 'review_diff',
            arguments: {
                agent: 'claude',
                build_conversation_id: buildStart.conversation_id,
                task: 'Add two numbers',
            },
        })).content[0].text);
        assert.equal(rev1.cross_family, true);
        assert.equal(rev1.builder_family, 'openai');
        assert.equal(rev1.reviewer_family, 'anthropic');

        const rev1Reply = JSON.parse((await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: rev1.conversation_id, wait_seconds: 5 },
        })).content[0].text);
        assert.equal(rev1Reply.review.verdict, 'FAIL');
        const claudeCall1 = seenCalls.find((c) => c.who === 'claude');
        assert.equal(claudeCall1.cwd, cwd); // Strictly empty sandbox cwd, NEVER the repo/worktree!
        assert.equal(claudeCall1.mode, 'chat');
        assert.match(claudeCall1.prompt, /a - b/);
        assert.doesNotMatch(claudeCall1.prompt, /SECRET_TOKEN|changed-must-not-leak/);

        // 7. Follow-up fix in SAME worktree with resumeId
        const fixStart = JSON.parse((await client.callTool({
            name: 'build_in_worktree',
            arguments: { conversation_id: buildStart.conversation_id, message: 'Fix sign bug in app.js' },
        })).content[0].text);
        assert.equal(fixStart.worktree_path, buildStart.worktree_path);
        const fixReply = JSON.parse((await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: buildStart.conversation_id, after: 1, wait_seconds: 5 },
        })).content[0].text);
        assert.equal(fixReply.replies.length, 2);
        assert.equal(seenCalls.filter((c) => c.who === 'codex')[1].resumeId, 'codex-wt-1');

        // 8. Second cross-family review parses PASS
        const rev2 = JSON.parse((await client.callTool({
            name: 'review_diff',
            arguments: { agent: 'claude', build_conversation_id: buildStart.conversation_id },
        })).content[0].text);
        const rev2Reply = JSON.parse((await client.callTool({
            name: 'get_reply',
            arguments: { conversation_id: rev2.conversation_id, wait_seconds: 5 },
        })).content[0].text);
        assert.equal(rev2Reply.review.verdict, 'PASS');

        // 9. Raw diff review works with cross-family check even without build_conversation_id
        const rawErr = await client.callTool({
            name: 'review_diff',
            arguments: { agent: 'claude', diff: '--- a/x\n+++ b/x\n+1', builder_agent: 'claude' },
        });
        assert.equal(rawErr.isError, true);

        const rawOk = JSON.parse((await client.callTool({
            name: 'review_diff',
            arguments: { agent: 'ollama:deepseek-r1', diff: '--- a/x\n+++ b/x\n+1', builder_agent: 'claude' },
        })).content[0].text);
        assert.equal(rawOk.cross_family, true);
        assert.equal(rawOk.builder_family, 'anthropic');
        assert.equal(rawOk.reviewer_family, 'deepseek');

        // 10. remove_worktree cleans up worktree + branch and is idempotent
        const rm1 = JSON.parse((await client.callTool({
            name: 'remove_worktree',
            arguments: { conversation_id: buildStart.conversation_id },
        })).content[0].text);
        assert.equal(rm1.removed, true);
        assert.equal(rm1.branch_deleted, true);
        assert.equal(fs.existsSync(buildStart.worktree_path), false);

        const rm2 = JSON.parse((await client.callTool({
            name: 'remove_worktree',
            arguments: { conversation_id: buildStart.conversation_id },
        })).content[0].text);
        assert.equal(rm2.already_removed, true);
    });

    it('passes exact write-mode sandbox flags for codex, claude, gemini-cli, and enforces Linux bwrap isolation for agy', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-write-flags-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const binDir = path.join(tmp, 'bin');
        fs.mkdirSync(binDir);
        const repo = initGitRepo(path.join(tmp, 'repo'));
        const wtRoot = ensureWorktreesDir(path.join(tmp, 'state'));
        const wt = await createWorktree({ repoDir: repo, repoSlug: 'repo', worktreesDir: wtRoot, key: 'runners' });
        cleanups.push(() => removeWorktree({ repoDir: repo, worktreeDir: wt.worktreeDir, branch: wt.branch, worktreesDir: wtRoot }));

        const fakeCodex = makeFakeBin(binDir, 'codex', `
            const fs = require('fs');
            fs.readFileSync(0, 'utf8');
            console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-w1' }));
            console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(process.argv.slice(2)) } }));
        `);
        const codexRes = await runCodex({ cwd: wt.worktreeDir, prompt: 'edit', mode: 'write', codexBin: fakeCodex });
        assert.equal(codexRes.ok, true);
        const codexArgs = JSON.parse(codexRes.text);
        assert.equal(codexArgs[codexArgs.indexOf('--sandbox') + 1], 'workspace-write');

        const codexResume = await runCodex({ cwd: wt.worktreeDir, prompt: 'fix', resumeId: 't-w1', mode: 'write', codexBin: fakeCodex });
        assert.equal(codexResume.ok, true);
        assert.ok(JSON.parse(codexResume.text).includes('sandbox_mode="workspace-write"'));

        const fakeClaude = makeFakeBin(binDir, 'claude', `
            console.log(JSON.stringify({ result: JSON.stringify(process.argv.slice(2)), session_id: 'cl-w1' }));
        `);
        const claudeRes = await runClaude({ cwd: wt.worktreeDir, prompt: 'edit', mode: 'write', claudeBin: fakeClaude });
        assert.equal(claudeRes.ok, true);
        const claudeArgs = JSON.parse(claudeRes.text);
        assert.equal(claudeArgs[claudeArgs.indexOf('--permission-mode') + 1], 'acceptEdits');
        assert.equal(claudeArgs[claudeArgs.indexOf('--disallowedTools') + 1], 'Bash,WebFetch,WebSearch');

        const fakeGeminiCli = makeFakeBin(binDir, 'gemini', `
            console.log(JSON.stringify({ type: 'init', sessionId: 'g-w1' }));
            console.log(JSON.stringify({ type: 'message', role: 'assistant', content: JSON.stringify(process.argv.slice(2)) }));
        `);
        const gcliRes = await runGeminiCli({ cwd: wt.worktreeDir, prompt: 'edit', mode: 'write', geminiBin: fakeGeminiCli });
        assert.equal(gcliRes.ok, true);
        const gcliArgs = JSON.parse(gcliRes.text);
        assert.equal(gcliArgs[gcliArgs.indexOf('--approval-mode') + 1], 'auto_edit');

        // Verify agy write settings deny tracked .env* files, .git, and shell/network tools
        const agySettings = JSON.parse(buildAgyWriteSettings(wt.worktreeDir));
        assert.ok(agySettings.permissions.deny.includes(`read_file(${path.join(wt.worktreeDir, '.env')})`));
        assert.ok(agySettings.permissions.deny.includes(`read_file(${path.join(wt.worktreeDir, 'sub', '.env.local')})`));
        assert.ok(agySettings.permissions.deny.includes(`write_file(${path.join(wt.worktreeDir, '.git')})`));
        assert.ok(agySettings.permissions.deny.includes('command(*)'));

        // Live Linux bwrap isolation proof when bwrap is available
        const bwrapProbe = await probeBwrap();
        if (bwrapProbe.ok) {
            const fakeAgy = path.join(binDir, 'agy');
            fs.writeFileSync(fakeAgy, [
                '#!/bin/sh',
                'cat >/dev/null',
                'printf "inside-ok" > "$PWD/created-in-bwrap.txt"',
                'if printf "nope" > /usr/subagents-escape-probe 2>/dev/null; then RO_BLOCKED=false; else RO_BLOCKED=true; fi',
                `printf "nope" > ${JSON.stringify(path.join(repo, 'escape.txt'))} 2>/dev/null || true`,
                'ENV_OUT=$(cat "$PWD/.env" 2>/dev/null || true)',
                'SUB_OUT=$(cat "$PWD/sub/.env.local" 2>/dev/null || true)',
                'printf \'{"event":"result","result":{"status":"SUCCESS","conversation_id":"agy-bwrap-1","response":"roBlocked=%s envLen=%s subLen=%s"}}\\n\' "$RO_BLOCKED" "${#ENV_OUT}" "${#SUB_OUT}"',
            ].join('\n'), { mode: 0o755 });
            const agyRes = await runGemini({
                model: 'gemini-4-neon-high',
                cwd: wt.worktreeDir,
                repoGitDir: wt.repoGitDir,
                prompt: 'write inside bwrap',
                mode: 'write',
                agyBin: fakeAgy,
            });
            assert.equal(agyRes.ok, true, agyRes.text);
            assert.equal(agyRes.text, 'roBlocked=true envLen=0 subLen=0');
            assert.equal(fs.readFileSync(path.join(wt.worktreeDir, 'created-in-bwrap.txt'), 'utf8'), 'inside-ok');
            assert.equal(fs.existsSync(path.join(repo, 'escape.txt')), false);
        }
    });

    it('enforces MAX_WORKTREES cap cleanly under concurrent starts and parses verdicts accurately', async () => {
        assert.equal(providerFamily('ollama', 'ollama:deepseek-r1'), 'deepseek');
        assert.equal(providerFamily('ollama', 'ollama:qwen3-coder'), 'alibaba');
        assert.equal(providerFamily('gemini', 'gemini-4-neon-high'), 'google');
        assert.equal(parseReviewVerdict('VERDICT: FAIL\n1. bug').verdict, 'FAIL');
        assert.equal(parseReviewVerdict('**VERDICT:** **PASS**\nNo issues failed.').verdict, 'PASS');
        assert.equal(parseReviewVerdict('No structured verdict here').verdict, 'UNKNOWN');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-wt-cap-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
        const repo = initGitRepo(path.join(tmp, 'repo'));
        const wtRoot = ensureWorktreesDir(path.join(tmp, 'state'));
        for (let i = 0; i < MAX_WORKTREES - 1; i++) {
            fs.mkdirSync(path.join(wtRoot, `filler-${i}`));
        }
        const results = await Promise.allSettled([
            createWorktree({ repoDir: repo, repoSlug: 'repo', worktreesDir: wtRoot, key: 'race-1' }),
            createWorktree({ repoDir: repo, repoSlug: 'repo', worktreesDir: wtRoot, key: 'race-2' }),
        ]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.match(rejected[0].reason.message, /Worktree limit/);
        await removeWorktree({
            repoDir: repo,
            worktreeDir: fulfilled[0].value.worktreeDir,
            branch: fulfilled[0].value.branch,
            worktreesDir: wtRoot,
        });
    });
});
