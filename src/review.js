// Cross-family adversarial code review helpers derived from the 126-run Agent Orchestration Benchmark.
// Maps discovered agents to provider families, builds a focused adversarial review prompt, and parses
// structured PASS/FAIL verdicts from reviewer output.

export const WRITE_CAPABLE_PROVIDERS = new Set(['gemini', 'gemini-cli', 'codex', 'claude']);

export function providerFamily(provider, agentId = '') {
    if (provider === 'gemini' || provider === 'gemini-cli') return 'google';
    if (provider === 'codex') return 'openai';
    if (provider === 'claude') return 'anthropic';
    if (provider === 'kimi') return 'moonshot';
    if (provider === 'ollama') {
        const model = String(agentId || '').replace(/^ollama:/, '').toLowerCase();
        if (model.startsWith('deepseek')) return 'deepseek';
        if (model.startsWith('qwen')) return 'alibaba';
        if (model.startsWith('glm')) return 'zhipu';
        if (model.startsWith('llama')) return 'meta';
        if (model.startsWith('gemma')) return 'google';
        if (model.startsWith('kimi')) return 'moonshot';
        return 'local';
    }
    return String(provider || 'unknown');
}

export function buildReviewPrompt({ diff, changedFiles = [], untrackedFiles = [], task = '', focus = '' }) {
    const fileList = [...changedFiles, ...untrackedFiles];
    const header = [
        'You are an adversarial cross-family code reviewer auditing a git diff.',
        'Check ONLY for real bugs and defects:',
        '1. Logic errors, broken dataflow, unreachable or dead code paths, and unhandled edge cases.',
        '2. Concurrency/race conditions, stale state reads after writes, and resource leaks.',
        '3. Security flaws: command/path injection, missing authorization, secret exposure, or sandbox escapes.',
        '4. Silent fallbacks (catching errors and returning null/false/empty without logging or failing loudly).',
        '5. Missing or weak tests that do not actually exercise the changed behavior.',
        '',
        'Ignore purely stylistic nits unless they hide a real bug.',
        'Format your response starting with an exact first line:',
        '  VERDICT: PASS   (if no blocking bugs exist)',
        'or',
        '  VERDICT: FAIL   (if one or more blocking bugs exist)',
        'Then list numbered findings with `file:line`, concrete failure mode, and minimal fix.',
    ];

    if (task && task.trim()) {
        header.push('', `Task context: ${task.trim()}`);
    }
    if (focus && focus.trim()) {
        header.push('', `Extra review focus: ${focus.trim()}`);
    }
    if (fileList.length > 0) {
        header.push('', `Changed files (${fileList.length}): ${fileList.join(', ')}`);
    }
    header.push('', '```diff', String(diff ?? '').trim(), '```');
    return header.join('\n');
}

const EXPLICIT_VERDICT_RE = /^\s*\*{0,2}VERDICT(?:\s*[:\-]\*{0,2}|\*{0,2}\s*[:\-])\s*\*{0,2}(PASS|FAIL)\*{0,2}\b/im;
const HEADING_VERDICT_RE = /^\s*#+\s*(PASS|FAIL)\b/im;

export function parseReviewVerdict(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return { verdict: 'UNKNOWN', summary: '' };

    const explicit = EXPLICIT_VERDICT_RE.exec(raw);
    if (explicit) {
        return { verdict: explicit[1].toUpperCase(), summary: raw.split(/\r?\n/)[0].trim() };
    }
    const heading = HEADING_VERDICT_RE.exec(raw);
    if (heading) {
        return { verdict: heading[1].toUpperCase(), summary: raw.split(/\r?\n/)[0].trim() };
    }
    return { verdict: 'UNKNOWN', summary: raw.split(/\r?\n/)[0].trim() };
}
