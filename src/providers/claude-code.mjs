import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { projectPrompt, systemPrompt } from '../transcript.mjs';
import { resolveClaude } from './claude-bin.mjs';

/**
 * Claude via the official `claude` CLI in headless mode, so it rides the user's existing
 * Claude login/plan (or ANTHROPIC_API_KEY if that is how the CLI is configured).
 * Stateless per turn: the canonical transcript is re-projected every call, so Claude and Grok
 * always see the same history. Tools are disabled; this is a chat lane, not an agent lane.
 */
export class ClaudeCodeProvider {
  // Empty scratch cwd: no project CLAUDE.md or local context leaks into the chat lane.
  // `bin` given: run exactly that. Otherwise find it (PATH, installer locations, Windows shims).
  constructor({ bin = null, model = process.env.ENTWINE_CLAUDE_MODEL || null, cwd = null, spawnFn = spawn } = {}) {
    this.name = 'claude';
    this.launch = bin ? { command: bin, prefix: [], env: {}, path: bin, source: 'option' } : resolveClaude();
    this.bin = this.launch.path;
    this.model = model;
    this.cwd = cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-claude-'));
    this.spawnFn = spawnFn; // injectable for tests
    this.billed = null; // unknown until the CLI's init event says how it authenticates
    this.rate = null; // observed USD per input/output token, for budget projections
  }

  check() { return null; }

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
    // The prompt goes over stdin, never argv: one argument is capped at 128 KiB (MAX_ARG_STRLEN).
    const { command, prefix, env } = this.launch;
    const child = this.spawnFn(command, [...prefix, ...args], { cwd: this.cwd, env: { ...childEnv(), ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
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
          // apiKeySource "none" = signed in with a Claude plan (no per-call charge); anything else is a billed key.
          if (j.apiKeySource !== undefined) this.billed = j.apiKeySource !== 'none';
          if (j.claude_code_version || j.model) yield { type: 'meta', cliVersion: j.claude_code_version, model: j.model };
        } else if (isToolUse(j)) {
          throw new ToolUseError('claude lane attempted tool use; turn refused and process killed');
        } else if (j.type === 'stream_event' && j.event?.type === 'content_block_delta' && j.event.delta?.type === 'text_delta') {
          sawText = true;
          yield { type: 'text', text: j.event.delta.text };
        } else if (j.type === 'result') {
          if (j.is_error) throw new Error(`claude: ${j.result || j.subtype || 'error'}`);
          if (!sawText && j.result) yield { type: 'text', text: j.result };
          const inputTokens = (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0) + (j.usage?.cache_creation_input_tokens ?? 0);
          const outputTokens = j.usage?.output_tokens ?? 0;
          if (j.total_cost_usd && inputTokens) {
            // Conservative split: price output at 5x input (typical across Claude models).
            const unitIn = j.total_cost_usd / (inputTokens + 5 * outputTokens);
            this.rate = { in: unitIn, out: 5 * unitIn };
          }
          yield { type: 'usage', inputTokens, outputTokens, costUsd: j.total_cost_usd, billed: this.billed ?? true };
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

function isToolUse(j) {
  const toolish = (b) => b && /tool_use|tool_result/.test(b.type ?? '');
  if (j.type === 'stream_event' && j.event?.type === 'content_block_start') return toolish(j.event.content_block);
  if ((j.type === 'assistant' || j.type === 'user') && Array.isArray(j.message?.content)) return j.message.content.some(toolish);
  return false;
}

/** The child inherits our env minus other providers' secrets and entwine's own config. */
export function childEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(XAI_|ENTWINE_|DUET_)/.test(k) || /GROK/i.test(k)) delete out[k]; // LEGACY: duet's settings too
  return out;
}
