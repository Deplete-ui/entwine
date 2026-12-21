import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { projectPrompt, systemPrompt } from '../transcript.mjs';
import { resolveClaude } from './claude-bin.mjs';

/** How the CLI reports a run authenticated by the ANTHROPIC_API_KEY we pass (pinned from CLI 2.1.227). */
export const KEY_SOURCE = 'ANTHROPIC_API_KEY';
export const NO_KEY = 'Claude needs an Anthropic API key: add one in Settings';
const LOGIN_SOURCES = new Set(['none', '/login managed key']);

/**
 * Why a run that authenticated some other way is refused. Anthropic's terms let third-party
 * products use Console API keys, not Claude subscription logins, so entwine never runs on a login.
 */
export function refusalFor(source) {
  return LOGIN_SOURCES.has(source)
    ? 'Claude answered on a subscription login; entwine needs an Anthropic API key (Settings).'
    : `Claude authenticated through ${source ?? 'an unknown source'}, not entwine's Anthropic API key; refusing.`;
}

/** The CLI's billing and key errors, in words that say what to do. Anything else is returned as is. */
export function claudeErrorText(s) {
  const text = String(s ?? '');
  if (/credit balance is too low/i.test(text)) return 'Your Anthropic account has no credit left: add some at console.anthropic.com (Billing), then try again.';
  if (/invalid api key|invalid x-api-key|authentication_error/i.test(text)) return 'Anthropic refused the API key: check it, or paste a new one, in Settings.';
  return text;
}

/**
 * Claude via the official `claude` CLI in headless mode, authenticated only by the Anthropic API
 * key entwine passes it (never the user's Claude login: see refusalFor).
 * Stateless per turn: the canonical transcript is re-projected every call, so Claude and Grok
 * always see the same history. Tools are disabled; this is a chat lane, not an agent lane.
 */
export class ClaudeCodeProvider {
  // Empty scratch cwd: no project CLAUDE.md or local context leaks into the chat lane.
  // `bin` given: run exactly that. Otherwise find it (PATH, installer locations, Windows shims).
  constructor({ bin = null, model = process.env.ENTWINE_CLAUDE_MODEL || null, cwd = null, spawnFn = spawn, apiKey = null } = {}) {
    this.name = 'claude';
    this.apiKey = apiKey; // read live: saving a key in Settings sets it here
    this.launch = bin ? { command: bin, prefix: [], env: {}, path: bin, source: 'option' } : resolveClaude();
    this.bin = this.launch.path;
    this.model = model;
    this.cwd = cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-claude-'));
    this.spawnFn = spawnFn; // injectable for tests
    this.billed = true; // an API key: every call is billed
    this.rate = null; // observed USD per input/output token, for budget projections
  }

  check() { return this.apiKey ? null : NO_KEY; }

  args(system = systemPrompt('claude', 'grok')) {
    const a = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools', '',
      '--no-session-persistence',
      '--max-turns', '1',
      '--strict-mcp-config',
      '--setting-sources', '',
      '--system-prompt', system,
    ];
    if (this.model) a.push('--model', this.model);
    return a;
  }

  stream(events, { signal } = {}) {
    return this.#run(this.args(), projectPrompt(events, 'claude'), signal);
  }

  /** Fresh-context call: no transcript, no entwine persona. Used for summaries and blind judging. */
  complete(prompt, { system, signal } = {}) {
    return this.#run(this.args(system), prompt, signal);
  }

  /**
   * Projected USD for a call, from the rate observed on earlier turns. Undefined before the first
   * turn. Only meaningful when `billed` is true (API key); on a Claude plan the figure is notional.
   */
  async estimate(inputChars, expectedOutTokens) {
    if (!this.rate) return undefined;
    return Math.ceil(inputChars / 3.5) * this.rate.in + expectedOutTokens * this.rate.out;
  }

  async *#run(args, input, signal) {
    if (!this.apiKey) throw new Error(NO_KEY);
    // The prompt goes over stdin, never argv: one argument is capped at 128 KiB (MAX_ARG_STRLEN).
    const { command, prefix, env } = this.launch;
    const child = this.spawnFn(command, [...prefix, ...args], { cwd: this.cwd, env: { ...childEnv(process.env, { apiKey: this.apiKey }), ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    exited.catch(() => {}); // when the lines below throw first, nobody is left to hear it
    child.stdin.on('error', () => {}); // it may quit before reading its prompt: its exit code says why
    child.stdin.end(input);

    let sawText = false;
    try {
      for await (const line of readline.createInterface({ input: child.stdout })) {
        if (!line.trim()) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'system' && j.subtype === 'init') {
          // Contract: the chat lane must start with zero tools and zero MCP servers. Refuse
          // before any model output if the CLI ignored our flags (e.g. a future default change).
          if ((j.tools?.length ?? 0) > 0 || (j.mcp_servers?.length ?? 0) > 0) {
            throw new ToolUseError(`claude lane started with tools enabled (${[...(j.tools ?? []), ...(j.mcp_servers ?? []).map((m) => m.name ?? m)].slice(0, 5).join(', ')}); refusing`);
          }
          if (j.apiKeySource !== KEY_SOURCE) throw new AuthError(refusalFor(j.apiKeySource));
          if (j.claude_code_version || j.model) yield { type: 'meta', cliVersion: j.claude_code_version, model: j.model };
        } else if (isToolUse(j)) {
          throw new ToolUseError('claude lane attempted tool use; turn refused and process killed');
        } else if (j.type === 'stream_event' && j.event?.type === 'content_block_delta' && j.event.delta?.type === 'text_delta') {
          sawText = true;
          yield { type: 'text', text: j.event.delta.text };
        } else if (j.type === 'result') {
          if (j.is_error) throw new Error(`claude: ${claudeErrorText(j.result || j.subtype || 'error')}`);
          if (!sawText && j.result) yield { type: 'text', text: j.result };
          const inputTokens = (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0) + (j.usage?.cache_creation_input_tokens ?? 0);
          const outputTokens = j.usage?.output_tokens ?? 0;
          if (j.total_cost_usd && inputTokens) {
            // Conservative split: price output at 5x input (typical across Claude models).
            const unitIn = j.total_cost_usd / (inputTokens + 5 * outputTokens);
            this.rate = { in: unitIn, out: 5 * unitIn };
          }
          yield { type: 'usage', inputTokens, outputTokens, costUsd: j.total_cost_usd, billed: true };
        }
      }
      const code = await exited;
      if (signal?.aborted) return;
      if (code !== 0) throw new Error(`claude exited ${code}: ${stderr.trim().slice(0, 400)}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill('SIGTERM');
    }
  }
}

export class ToolUseError extends Error {}
export class AuthError extends Error {}

function isToolUse(j) {
  const toolish = (b) => b && /tool_use|tool_result/.test(b.type ?? '');
  if (j.type === 'stream_event' && j.event?.type === 'content_block_start') return toolish(j.event.content_block);
  if ((j.type === 'assistant' || j.type === 'user') && Array.isArray(j.message?.content)) return j.message.content.some(toolish);
  return false;
}

// Anything that would make the CLI authenticate some other way than the key we pass.
const AUTH_OVERRIDES = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN.*|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/;

/**
 * The child inherits our env minus other providers' secrets, entwine's own config and every
 * auth override, plus the key. SUBPROCESS_ENV_SCRUB keeps credentials out of the commands,
 * hooks and tools Claude itself starts.
 */
export function childEnv(env = process.env, { apiKey = null } = {}) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(XAI_|ENTWINE_|DUET_)/.test(k) || /GROK/i.test(k) || AUTH_OVERRIDES.test(k)) delete out[k]; // LEGACY: duet's settings too
  if (apiKey) out.ANTHROPIC_API_KEY = apiKey;
  out.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  return out;
}
