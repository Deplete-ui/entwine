import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acpClient, mailbox } from '../agents/acp.mjs';
import { killTree } from '../agents/command.mjs';
import { SIGNED_OUT, USD_PER_TICK, failureText } from '../agents/grok-build.mjs';
import { projectPrompt, systemPrompt } from '../transcript.mjs';
import { GrokSignIn, grokEnv } from './grok-bin.mjs';
import { ApiError, XaiProvider } from './xai.mjs';

const GOODBYE_MS = 1500;
const FROM_CLAUDE = Object.fromEntries(['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS'].map((k) => [`GROK_CLAUDE_${k}_ENABLED`, 'false'])); // work tasks load these; a chat answer needs none
/** Grok Build as a plain chat model: entwine's own system prompt, no skills, no project, no files. It wants one tool, so it has its to-do list. */
const CHAT_AGENT = { name: 'entwine-chat', description: 'Answers in a chat', promptMode: 'full', discoverSkills: false, inheritSkills: false, agentsMd: false, injectDefaultTools: false, toolConfig: { tools: [{ id: 'GrokBuild:todo_write' }] }, mcpInheritance: 'none' };

/**
 * Grok in chats: on the user's own Grok plan when they are signed in to Grok Build, else through
 * the xAI API with a key.
 */
export class GrokProvider extends XaiProvider {
  /** `cwd`: the empty folder its chats run in. */
  constructor({ signIn = new GrokSignIn(), spawnFn = spawn, cwd = null, ...xai } = {}) {
    super(xai);
    Object.assign(this, { signIn, spawnFn, cwd });
  }

  /** Whether calls go to the user's plan now. */
  get onPlan() { return Boolean(this.signIn?.signedIn && !this.signIn.problem); }
  get billed() { return !this.onPlan; }
  set billed(_) { /* follows the sign-in */ }
  /** The model to ask the plan for; null (its own default) when it doesn't offer the chosen one. */
  get planModel() { return this.signIn.models.includes(this.model) ? this.model : null; }

  check() { return this.onPlan || this.apiKey ? null : this.signIn.why(); }

  estimate(inputChars, expectedOutTokens) { return this.onPlan ? Promise.resolve(0) : super.estimate(inputChars, expectedOutTokens); }

  stream(events, opts) { return this.onPlan ? this.#ask(systemPrompt('grok', 'claude'), projectPrompt(events, 'grok'), opts) : super.stream(events, opts); }

  complete(prompt, opts = {}) { return this.onPlan ? this.#ask(opts.system, prompt, opts) : super.complete(prompt, opts); }

  /** One answer from a Grok Build process of its own, in an empty folder. */
  async* #ask(system, prompt, { signal } = {}) {
    if (signal?.aborted) return;
    if (this.cwd) fs.mkdirSync(this.cwd, { recursive: true }); else this.cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'entwine-grok-chat-'));
    const { cwd } = this;
    const model = this.planModel;
    const args = ['agent', '--no-leader', ...(model ? ['-m', model] : []), ...(this.effort ? ['--reasoning-effort', this.effort] : []), 'stdio'];
    const child = this.spawnFn(this.signIn.bin, args, { cwd, env: { ...grokEnv(), ...FROM_CLAUDE }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    const box = mailbox(); let session = null; let failure = null;
    signal?.addEventListener('abort', box.close, { once: true });
    const acp = acpClient(child, { onUpdate: ({ sessionId, update: u }) => { if (sessionId === session && u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) box.push({ type: 'text', text: u.content.text }); } }); // what it asks for, it doesn't get: entwine has no such method here
    const work = async () => {
      await acp.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'entwine', version: '1' } });
      ({ sessionId: session } = await acp.request('session/new', { cwd, mcpServers: [], _meta: { systemPromptOverride: system, agentProfile: CHAT_AGENT } }));
      const r = await acp.request('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: prompt }] });
      if (r.stopReason === 'max_tokens') box.push({ type: 'meta', finishReason: 'length' });
      else if (r.stopReason !== 'end_turn') throw new Error(`the answer stopped (${r.stopReason})`);
      const u = r._meta?.usage;
      if (u) box.push({ type: 'usage', inputTokens: u.inputTokens, outputTokens: u.outputTokens, reasoningTokens: u.reasoningTokens, costUsd: (u.costUsdTicks ?? 0) * USD_PER_TICK, billed: false, model: model ?? this.signIn.model ?? this.model });
    };
    /** Let it go in the background. The thread is entwine's: no copy is left in Grok's own list. */
    const leave = async () => {
      const late = setTimeout(() => killTree(child, { group: true }), GOODBYE_MS);
      child.on('close', () => clearTimeout(late));
      if (session) { acp.notify('session/cancel', { sessionId: session }); await acp.request('x.ai/session/delete', { sessionId: session }).catch(() => {}); }
      child.stdin.end();
    };
    work().catch((err) => { failure = err; }).finally(box.close);
    try {
      yield* box;
      if (!failure || signal?.aborted) return;
      const text = failureText(failure);
      if (text === SIGNED_OUT) this.signIn.lost();
      throw new ApiError(text, { retry: /ended early/.test(failure.message) });
    } finally {
      signal?.removeEventListener('abort', box.close);
      leave();
    }
  }
}
