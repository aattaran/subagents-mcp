// Isolated git worktree management, repo allowlist enforcement, .env* masking,
// filtered git diff extraction, and Linux bubblewrap (bwrap) sandboxing for write runs.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { subscriptionOnlyEnv } from './env.js';

export const MAX_WORKTREES = 20;
const GIT_TIMEOUT_MS = 15_000;
const BWRAP_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DIFF_CHARS = 48_000;
const MAX_UNTRACKED_FILES = 20;
const MAX_UNTRACKED_FILE_BYTES = 16 * 1024;
const SAFE_REF_RE = /^[A-Za-z0-9._/@~^-]+$/;

const worktreeLocks = new Map();

function withWorktreeLock(key, fn) {
    const prev = worktreeLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    worktreeLocks.set(key, tail);
    tail.finally(() => {
        if (worktreeLocks.get(key) === tail) worktreeLocks.delete(key);
    });
    return run;
}

function execGit(args, { maxBuffer = 4 * 1024 * 1024 } = {}) {
    return new Promise((resolve) => {
        execFile('git', args, { timeout: GIT_TIMEOUT_MS, maxBuffer }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                stdout: String(stdout ?? ''),
                stderr: String(stderr || err?.message || '').trim(),
            });
        });
    });
}

export function validateGitRef(ref = 'HEAD') {
    const value = String(ref ?? 'HEAD').trim();
    if (!value || value.startsWith('-') || value.includes('..') || !SAFE_REF_RE.test(value)) {
        throw new Error(`Invalid git ref "${ref}".`);
    }
    return value;
}

// Sibling of stateDir so any rule denying stateDir never blocks isolated worktrees.
export function ensureWorktreesDir(stateDir) {
    const normState = path.resolve(stateDir);
    const dir = path.join(path.dirname(normState), `${path.basename(normState)}-worktrees`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
}

export async function resolveRepoRoot(repoPath) {
    if (typeof repoPath !== 'string' || !repoPath.trim()) {
        throw new Error('repo_path must be a non-empty path to a git repository.');
    }
    const candidate = path.resolve(repoPath.trim());
    if (!fs.existsSync(candidate)) {
        throw new Error(`Repository path "${candidate}" does not exist.`);
    }
    const rev = await execGit(['-C', candidate, 'rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir']);
    const lines = rev.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!rev.ok || lines[0] !== 'true' || !lines[1] || !lines[2]) {
        throw new Error(`"${candidate}" is not a git repository (${rev.stderr || 'rev-parse failed'}).`);
    }
    const head = await execGit(['-C', lines[1], 'rev-parse', '--verify', 'HEAD']);
    if (!head.ok) {
        throw new Error(`Repository "${lines[1]}" has no commits (HEAD missing).`);
    }
    const root = fs.realpathSync(lines[1]);
    const gitCommonDir = fs.realpathSync(path.resolve(candidate, lines[2]));
    const rawSlug = path.basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return {
        root,
        gitCommonDir,
        slug: rawSlug || 'repo',
    };
}

export async function resolveAllowedRepos(repoPaths = []) {
    const allowed = new Map(); // realRepoRoot -> { root, gitCommonDir, slug }
    for (const p of repoPaths) {
        const info = await resolveRepoRoot(p);
        allowed.set(info.root, info);
    }
    return allowed;
}

export async function assertAllowedRepo(repoPath, allowedRepos) {
    if (!allowedRepos || allowedRepos.size === 0) {
        throw new Error('No repositories are allowed for workspace operations. Restart subagents-mcp with `--allow-repo <path>` (repeatable).');
    }
    const info = await resolveRepoRoot(repoPath);
    if (!allowedRepos.has(info.root)) {
        const permitted = [...allowedRepos.keys()].join(', ');
        throw new Error(`Repository "${info.root}" is not in --allow-repo allowlist (allowed: ${permitted}).`);
    }
    return info;
}

export function isEnvPath(relPath) {
    return String(relPath ?? '')
        .split(/[\\/]/)
        .some((seg) => seg.toLowerCase().startsWith('.env'));
}

// Walk a worktree directory (without following symlinks, skipping .git and node_modules) to collect every
// `.env*` file path so both agy exact-path denies and bwrap `--ro-bind /dev/null` mask them.
export function listWorktreeEnvFiles(rootDir) {
    if (!fs.existsSync(rootDir)) return [];
    const found = [];
    const stack = [rootDir];
    while (stack.length > 0) {
        const dir = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === '.git' || entry.name === 'node_modules') continue;
                stack.push(full);
            } else if (entry.isFile() && entry.name.toLowerCase().startsWith('.env')) {
                found.push(full);
            }
        }
    }
    return found.sort();
}

export async function createWorktree({ repoDir, repoSlug, worktreesDir, key, baseRef = 'HEAD' }) {
    if (!repoDir || !repoSlug || !worktreesDir || !key) {
        throw new Error('createWorktree requires repoDir, repoSlug, worktreesDir, and key');
    }
    const safeRef = validateGitRef(baseRef);
    const normWtRoot = path.resolve(worktreesDir);
    return withWorktreeLock(normWtRoot, async () => {
        fs.mkdirSync(normWtRoot, { recursive: true, mode: 0o700 });
        fs.chmodSync(normWtRoot, 0o700);
        if (fs.readdirSync(normWtRoot).length >= MAX_WORKTREES) {
            throw new Error(`Worktree limit (${MAX_WORKTREES}) reached in ${normWtRoot}; call remove_worktree or prune old worktrees first.`);
        }
        const repoInfo = await resolveRepoRoot(repoDir);
        const refCheck = await execGit(['-C', repoInfo.root, 'rev-parse', '--verify', `${safeRef}^{commit}`]);
        if (!refCheck.ok) {
            throw new Error(`Git ref "${safeRef}" not found in "${repoInfo.root}".`);
        }
        const baseCommit = refCheck.stdout.trim();
        const hash = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
        const name = `${repoSlug}-${hash}`;
        const worktreeDir = path.join(normWtRoot, name);
        const branch = `subagents/${name}`;
        if (fs.existsSync(worktreeDir)) {
            throw new Error(`Worktree path ${worktreeDir} already exists; refusing to overwrite.`);
        }
        const add = await execGit(['-C', repoInfo.root, 'worktree', 'add', '-b', branch, worktreeDir, baseCommit]);
        if (!add.ok) {
            throw new Error(`Failed to create worktree for "${repoSlug}": ${add.stderr || 'git worktree add failed'}`);
        }
        return {
            worktreeDir: fs.realpathSync(worktreeDir),
            branch,
            repoDir: repoInfo.root,
            repoGitDir: repoInfo.gitCommonDir,
            baseRef: safeRef,
            baseCommit,
        };
    });
}

export async function verifyWorktree({ repoDir, worktreeDir }) {
    const normRepo = path.resolve(repoDir);
    const normWt = path.resolve(worktreeDir);
    let st;
    try {
        st = fs.statSync(normWt);
    } catch {
        throw new Error(`Worktree ${normWt} no longer exists; start a new build_in_worktree conversation.`);
    }
    if (!st.isDirectory()) {
        throw new Error(`Worktree ${normWt} is not a directory.`);
    }
    if (fs.realpathSync(normWt) === fs.realpathSync(normRepo)) {
        throw new Error(`Worktree ${normWt} must not be the main repository checkout.`);
    }
    const [repoRev, wtRev] = await Promise.all([
        execGit(['-C', normRepo, 'rev-parse', '--git-common-dir']),
        execGit(['-C', normWt, 'rev-parse', '--git-common-dir']),
    ]);
    if (!repoRev.ok || !wtRev.ok) {
        throw new Error(`Worktree ${normWt} is no longer a valid git worktree of ${normRepo}.`);
    }
    const repoGitDir = fs.realpathSync(path.resolve(normRepo, repoRev.stdout.trim()));
    const wtGitDir = fs.realpathSync(path.resolve(normWt, wtRev.stdout.trim()));
    if (repoGitDir !== wtGitDir) {
        throw new Error(`Worktree ${normWt} does not belong to repository ${normRepo}.`);
    }
    return { worktreeDir: fs.realpathSync(normWt), repoGitDir };
}

export async function removeWorktree({ repoDir, worktreeDir, branch, worktreesDir }) {
    const normWtRoot = fs.realpathSync(path.resolve(worktreesDir));
    const resolvedWt = path.resolve(worktreeDir);
    const prefix = `${normWtRoot}${path.sep}`;
    if (!resolvedWt.startsWith(prefix)) {
        throw new Error(`Refusing to remove worktree outside ${normWtRoot}.`);
    }
    return withWorktreeLock(normWtRoot, async () => {
        const existed = fs.existsSync(resolvedWt);
        if (existed) {
            const rm = await execGit(['-C', path.resolve(repoDir), 'worktree', 'remove', '--force', resolvedWt]);
            if (!rm.ok) {
                throw new Error(`Failed to remove worktree ${resolvedWt}: ${rm.stderr || 'git worktree remove failed'}`);
            }
        }
        await execGit(['-C', path.resolve(repoDir), 'worktree', 'prune']);
        let branchDeleted = false;
        if (typeof branch === 'string' && branch.startsWith('subagents/')) {
            const del = await execGit(['-C', path.resolve(repoDir), 'branch', '-D', branch]);
            branchDeleted = del.ok;
        }
        return { removed: existed, branchDeleted };
    });
}

export async function collectGitDiff({ targetDir, baseRef = 'HEAD', maxChars = DEFAULT_MAX_DIFF_CHARS }) {
    const safeRef = validateGitRef(baseRef);
    const normDir = path.resolve(targetDir);

    const statusRes = await execGit(['-C', normDir, 'status', '--porcelain=v1', '-uall']);
    if (!statusRes.ok) {
        throw new Error(`git status failed in "${normDir}": ${statusRes.stderr}`);
    }

    const nameOnlyRes = await execGit([
        '-C', normDir,
        'diff', '--name-only', safeRef,
        '--', '.',
        ':(exclude).env*',
        ':(exclude)**/.env*',
    ]);
    if (!nameOnlyRes.ok) {
        throw new Error(`git diff --name-only failed in "${normDir}": ${nameOnlyRes.stderr}`);
    }

    const changedSet = new Set();
    for (const line of nameOnlyRes.stdout.split(/\r?\n/)) {
        const rel = line.trim();
        if (rel && !isEnvPath(rel)) changedSet.add(rel);
    }

    const untrackedFiles = [];
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
        if (!rawLine || rawLine.length < 4) continue;
        const code = rawLine.slice(0, 2);
        let rel = rawLine.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
        if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
        if (!rel || isEnvPath(rel)) continue;
        if (code === '??') untrackedFiles.push(rel);
        else changedSet.add(rel);
    }
    const changedFiles = [...changedSet].sort();

    const diffRes = await execGit([
        '-C', normDir,
        'diff', safeRef,
        '--', '.',
        ':(exclude).env*',
        ':(exclude)**/.env*',
    ]);
    if (!diffRes.ok) {
        throw new Error(`git diff failed in "${normDir}": ${diffRes.stderr}`);
    }

    let combined = diffRes.stdout.trim();
    const untrackedSections = [];
    for (const rel of untrackedFiles.slice(0, MAX_UNTRACKED_FILES)) {
        const full = path.join(normDir, rel);
        let st;
        try {
            st = fs.lstatSync(full);
        } catch {
            continue;
        }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (st.size > MAX_UNTRACKED_FILE_BYTES) {
            untrackedSections.push(`--- /dev/null\n+++ b/${rel}\n@@ (new file truncated: ${st.size} bytes) @@`);
            continue;
        }
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) {
            untrackedSections.push(`--- /dev/null\n+++ b/${rel}\n@@ (binary file: ${st.size} bytes) @@`);
            continue;
        }
        const lines = buf.toString('utf8').split(/\r?\n/);
        const body = lines.map((l) => `+${l}`).join('\n');
        untrackedSections.push(`diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}`);
    }

    if (untrackedSections.length > 0) {
        combined = combined ? `${combined}\n\n${untrackedSections.join('\n\n')}` : untrackedSections.join('\n\n');
    }

    let truncated = false;
    if (combined.length > maxChars) {
        combined = `${combined.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars] ...`;
        truncated = true;
    }

    return {
        changedFiles,
        untrackedFiles,
        diff: combined,
        truncated,
    };
}

export function probeBwrap({ env = process.env } = {}) {
    if (process.platform !== 'linux') {
        return Promise.resolve({ ok: false, error: 'agy write mode requires Linux bubblewrap (bwrap) sandboxing.' });
    }
    return new Promise((resolve) => {
        execFile(
            'bwrap',
            ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--', '/bin/true'],
            { env: subscriptionOnlyEnv(env), timeout: BWRAP_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
            (err, _stdout, stderr) => {
                if (err) {
                    const detail = String(stderr || err.message || err.code || 'unknown error').trim().split('\n')[0];
                    resolve({ ok: false, error: `bwrap sandbox unavailable (${detail})` });
                    return;
                }
                resolve({ ok: true });
            },
        );
    });
}

function resolveExecutable(bin, env = process.env) {
    if (bin.includes('/') || (path.sep !== '/' && bin.includes(path.sep))) {
        const resolved = path.resolve(bin);
        try {
            fs.accessSync(resolved, fs.constants.X_OK);
        } catch {
            throw new Error(`Executable "${resolved}" is missing or not executable.`);
        }
        return resolved;
    }
    for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, bin);
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch {
            continue;
        }
    }
    throw new Error(`Cannot find "${bin}" on PATH for sandboxed execution.`);
}

export function buildBwrapArgs({ bin, args, worktreeDir, repoGitDir, home = os.homedir(), env = process.env }) {
    if (!worktreeDir || !repoGitDir || !bin || !Array.isArray(args)) {
        throw new Error('buildBwrapArgs requires bin, args, worktreeDir, and repoGitDir');
    }
    const normWt = path.resolve(worktreeDir);
    const normGit = path.resolve(repoGitDir);
    const normHome = path.resolve(home);
    if (normWt === '/' || normWt === normHome) {
        throw new Error('worktreeDir must not be / or home directory');
    }
    const resolvedBin = resolveExecutable(bin, env);
    const realBin = fs.realpathSync(resolvedBin);
    const cliStateDir = path.join(normHome, '.gemini', 'antigravity-cli');
    const geminiConfigDir = path.join(normHome, '.gemini', 'config');
    const oauthTokenFile = path.join(normHome, '.gemini', 'jetski-standalone-oauth-token');
    const wtGitFile = path.join(normWt, '.git');
    const envMasks = listWorktreeEnvFiles(normWt).flatMap((f) => ['--ro-bind', '/dev/null', f]);
    return [
        '--die-with-parent',
        '--unshare-pid',
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        '--tmpfs', normHome,
        '--bind-try', cliStateDir, cliStateDir,
        '--ro-bind-try', geminiConfigDir, geminiConfigDir,
        '--bind-try', oauthTokenFile, oauthTokenFile,
        '--ro-bind', realBin, resolvedBin,
        '--bind', normWt, normWt,
        '--ro-bind', normGit, normGit,
        '--ro-bind-try', wtGitFile, wtGitFile,
        ...envMasks,
        '--chdir', normWt,
        '--',
        resolvedBin,
        ...args,
    ];
}
