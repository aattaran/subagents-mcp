// Local Ollama runner for open-weight models (DeepSeek R1/V3/V4, Qwen3-Coder, GLM-4, Kimi K2, Llama, etc.).
// 100% local, $0 API billing, zero tool execution (pure chat completion — read-only by construction).
// Maintains bounded in-memory multi-turn history per conversation_id.

import crypto from 'node:crypto';
import { DEFAULT_TIMEOUT_MS } from '../env.js';

const PROBE_TIMEOUT_MS = 800;
const MAX_SESSIONS = 100;
const MAX_TURNS_PER_SESSION = 40;
const sessions = new Map(); // sessionId -> [{ role, content }]

function resolveLocalOllamaUrl(baseUrl) {
    const raw = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error(`Invalid Ollama URL: ${raw}`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        throw new Error(`Ollama runner only allows loopback hosts (got "${host}") to guarantee $0 local execution`);
    }
    return `${parsed.protocol}//${parsed.host}`;
}

export async function discoverOllamaModels({ baseUrl = 'http://127.0.0.1:11434', fetchImpl = fetch, log = console.warn } = {}) {
    let url;
    try {
        url = resolveLocalOllamaUrl(baseUrl);
    } catch (err) {
        log(`[subagents-mcp] ${err.message}; skipping Ollama`);
        return [];
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    timer.unref?.();
    try {
        const res = await fetchImpl(`${url}/api/tags`, { signal: ac.signal });
        if (!res.ok) return [];
        const data = await res.json();
        const models = Array.isArray(data?.models) ? data.models : [];
        const seen = new Set();
        const out = [];
        for (const m of models) {
            const name = String(m?.name || '').trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            out.push({
                id: `ollama:${name}`,
                provider: 'ollama',
                label: `${name} (Ollama local · $0)`,
            });
        }
        return out;
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

export async function runOllama({
    model,
    prompt,
    resumeId,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    baseUrl = 'http://127.0.0.1:11434',
    fetchImpl = fetch,
    signal = null,
}) {
    if (signal?.aborted) {
        return { ok: false, text: 'Ollama run aborted after client disconnected.', sessionId: resumeId };
    }
    const url = resolveLocalOllamaUrl(baseUrl);
    const ollamaModel = String(model || '').replace(/^ollama:/, '');
    if (!ollamaModel) return { ok: false, text: 'Ollama runner requires a model name.' };

    const sessionId = resumeId && sessions.has(resumeId)
        ? resumeId
        : `ol_${crypto.randomBytes(8).toString('base64url')}`;
    const history = sessions.get(sessionId) ? [...sessions.get(sessionId)] : [];
    history.push({ role: 'user', content: String(prompt ?? '') });

    const ac = new AbortController();
    const onExternalAbort = () => ac.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
        const res = await fetchImpl(`${url}/api/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: ollamaModel, messages: history, stream: false }),
            signal: ac.signal,
        });
        if (!res.ok) {
            const detail = (await res.text().catch(() => '')).slice(0, 400);
            return { ok: false, text: `Ollama HTTP ${res.status}${detail ? `: ${detail}` : ''}`, sessionId };
        }
        const data = await res.json();
        const text = String(data?.message?.content ?? '').trim();
        if (!text) return { ok: false, text: 'Ollama returned an empty response.', sessionId };

        const updated = [...history, { role: 'assistant', content: text }].slice(-MAX_TURNS_PER_SESSION);
        if (!sessions.has(sessionId) && sessions.size >= MAX_SESSIONS) {
            sessions.delete(sessions.keys().next().value);
        }
        sessions.set(sessionId, updated);
        return { ok: true, text, sessionId };
    } catch (err) {
        if (signal?.aborted) return { ok: false, text: 'Ollama run aborted after client disconnected.', sessionId };
        if (timedOut) return { ok: false, text: `Ollama run timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, sessionId };
        return { ok: false, text: `Ollama request failed: ${err.message}`, sessionId };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
    }
}
