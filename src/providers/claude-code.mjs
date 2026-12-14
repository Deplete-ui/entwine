import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { projectPrompt, systemPrompt } from '../transcript.mjs';

/**
 * Claude via the official `claude` CLI in headless mode, so it rides the user's existing
 * Claude login/plan (or ANTHROPIC_API_KEY if that is how the CLI is configured).
 * Stateless per turn: the canonical transcript is re-projected every call, so Claude and Grok
 * always see the same history. Tools are disabled; this is a chat lane, not an agent lane.
 */
export class ClaudeCodeProvider {
  // Empty scratch cwd: no project CLAUDE.md or local context leaks into the chat lane.
  constructor({ bin = process.env.DUET_CLAUDE_BIN || 'claude', model = process.env.DUET_CLAUDE_MODEL || null, cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-claude-')) } = {}) {
    this.name = 'claude';
    this.bin = bin;
    this.model = model;
    this.cwd = cwd;
  }

  check() { return null; }

  args() {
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
      '--system-prompt', systemPrompt('claude', 'grok'),
    ];
    if (this.model) a.push('--model', this.model);
    return a;
  }

  async *stream(events, { signal } = {}) {
    const child = spawn(this.bin, this.args(), { cwd: this.cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    child.stdin.end(projectPrompt(events, 'claude'));

    let sawText = false;
    try {
      for await (const line of readline.createInterface({ input: child.stdout })) {
        if (!line.trim()) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'stream_event' && j.event?.type === 'content_block_delta' && j.event.delta?.type === 'text_delta') {
          sawText = true;
          yield { type: 'text', text: j.event.delta.text };
        } else if (j.type === 'result') {
          if (j.is_error) throw new Error(`claude: ${j.result || j.subtype || 'error'}`);
          if (!sawText && j.result) yield { type: 'text', text: j.result };
          yield {
            type: 'usage',
            inputTokens: (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0) + (j.usage?.cache_creation_input_tokens ?? 0),
            outputTokens: j.usage?.output_tokens,
            costUsd: j.total_cost_usd,
          };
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

/** The child inherits our env minus other providers' secrets and duet's own config. */
export function childEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(XAI_|DUET_)/.test(k) || /GROK/i.test(k)) delete out[k];
  return out;
}
