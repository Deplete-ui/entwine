// One Claude agent task = one `claude -p` process in the project folder, using the user's own
// Claude Code setup (settings, plugins, MCP servers, hooks, CLAUDE.md all load). Permission prompts
// go to the hub through the approval bridge (approve-mcp.mjs). The first task of a thread starts
// the session with --session-id; later tasks continue it with --resume. Shapes are pinned by the
// live fixtures in test/fixtures/claude-agent (see live/agent.live.mjs).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveClaude } from '../providers/claude-bin.mjs';
import { childEnv, KEY_SOURCE, NO_KEY, refusalFor, claudeErrorText } from '../providers/claude-code.mjs';
import { killTree } from './command.mjs';
import { CLAUDE_NOTE } from '../sandbox/launch.mjs';

export const MAX_TURNS = 400; // a backstop: the spending cap and pace.mjs stop a run long before
export const TOOL_RESULT_CAP = 4000;
const MCP_TOOL_TIMEOUT_MS = '86400000'; // an approval may wait as long as the user is away (a day)
export const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'approve-mcp.mjs');

/** The CLI arguments for one task. The prompt is not here: it goes over stdin. */
export function agentArgs({ sessionId, resume, model = null, mcpConfigFile, settingsFile = null, maxUsd = null, note = null }) {
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    '--mcp-config', mcpConfigFile,
    '--permission-prompt-tool', 'mcp__hub__approve',
    '--permission-mode', 'default',
    '--max-turns', String(MAX_TURNS),
    ...(settingsFile ? ['--settings', settingsFile] : []),
    ...(maxUsd === null ? [] : ['--max-budget-usd', String(maxUsd)]), // Claude Code stops itself there, mid-task
    ...(model ? ['--model', model] : []),
    ...(note ? ['--append-system-prompt', note] : []),
  ];
}

/**
 * A hook that tells the hub about every edit before it lands, even one the user's own Claude
 * settings already allow (those never reach the approval tool), so it can be undone or refused.
 */
export const EDIT_HOOK = {
  hooks: {
    PreToolUse: [{
      matcher: 'Write|Edit|MultiEdit|NotebookEdit',
      hooks: [{ type: 'mcp_tool', server: 'hub', tool: 'before_edit', input: { file_path: '${tool_input.file_path}', notebook_path: '${tool_input.notebook_path}' }, timeout: 60 }],
    }],
  },
};

/** How Claude Code says it stopped at a limit rather than failed. */
const LIMITS = {
  error_max_budget_usd: { kind: 'cap', reason: 'the spending cap is reached: raise the cap, or run this task anyway once' },
  error_max_turns: { kind: 'check', reason: `it has taken ${MAX_TURNS} turns on this task` },
};

const cap = (s) => (s.length > TOOL_RESULT_CAP ? `${s.slice(0, TOOL_RESULT_CAP)}…[truncated]` : s);
const resultText = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');

/**
 * One stream-json object in, zero or more hub events out. `state` carries what earlier lines told
 * us (billing, whether the run got as far as init). Unknown shapes are skipped, never thrown on.
 */
export function parseAgentLine(j, state) {
  if (j?.type === 'system' && j.subtype === 'init') {
    if (j.apiKeySource !== KEY_SOURCE) { state.refused = true; return [{ type: 'auth:refused', reason: refusalFor(j.apiKeySource) }]; }
    state.sawInit = true;
    state.billed = true; // an API key: every call is billed
    return [{ type: 'init', sessionId: j.session_id, model: j.model, tools: j.tools ?? [], mcpServers: j.mcp_servers ?? [], billed: true }];
  }
  if (j?.type === 'system' && j.subtype === 'hook_response') {
    return [{ type: 'hook', name: j.hook_name, event: j.hook_event, outcome: j.outcome ?? (j.exit_code === 0 ? 'success' : 'error') }];
  }
  if (j?.type === 'assistant' && Array.isArray(j.message?.content)) {
    return j.message.content.flatMap((b) => {
      if (b?.type === 'text' && b.text) return [{ type: 'text', text: b.text }];
      if (b?.type === 'tool_use') return [{ type: 'tool:call', toolUseId: b.id, name: b.name, input: b.input ?? {} }];
      return [];
    });
  }
  if (j?.type === 'user' && Array.isArray(j.message?.content)) {
    return j.message.content.filter((b) => b?.type === 'tool_result')
      .map((b) => ({ type: 'tool:result', toolUseId: b.tool_use_id, isError: Boolean(b.is_error), text: cap(resultText(b.content)) }));
  }
  if (j?.type === 'result') {
    if (!state.sawInit) return []; // the run never started (e.g. a session that can't be resumed): not a finished turn
    const limit = LIMITS[j.subtype];
    return [...(limit ? [{ type: 'paused', ...limit }] : []), { type: 'turn:end', costUsd: j.total_cost_usd ?? 0, billed: state.billed ?? true, numTurns: j.num_turns ?? 0, isError: Boolean(j.is_error), result: j.is_error ? claudeErrorText(j.result ?? '') : (j.result ?? '') }];
  }
  return [];
}

/**
 * Run one task. `events` yields parsed events and always ends with
 * `{ type: 'exit', code, stderr }`; `stop()` kills the whole process tree and resolves once it is gone.
 */
export function runAgentTask({ cwd, sessionId, resume, model = null, prompt, approve, runs = os.tmpdir(), sandbox = null, apiKey = null, budget = null, spawnFn = spawn, launch = resolveClaude(), platform = process.platform, electron = Boolean(process.versions.electron) }) {
  if (!apiKey) return { events: (async function* noKey() { yield { type: 'auth:refused', reason: NO_KEY }; yield { type: 'exit', code: null, stderr: '' }; })(), stop: async () => {} };
  fs.mkdirSync(runs, { recursive: true });
  const dir = fs.mkdtempSync(path.join(runs, 'entwine-agent-'));
  const mcpConfigFile = path.join(dir, 'mcp.json');
  // In the desktop app process.execPath is electron.exe: it runs the bridge as plain Node only with ELECTRON_RUN_AS_NODE.
  const env = { HUB_APPROVE_URL: approve.url, HUB_APPROVE_TOKEN: approve.token, ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  const hub = { command: process.execPath, args: [BRIDGE], env };
  fs.writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { hub } }), { mode: 0o600 });

  const settingsFile = path.join(dir, 'settings.json');
  const box = sandbox?.claude({ dir, hub: approve }) ?? null; // its shell commands go through the sandbox
  fs.writeFileSync(settingsFile, JSON.stringify({ ...EDIT_HOOK, ...box?.settings }), { mode: 0o600 });

  const child = spawnFn(launch.command, [...launch.prefix, ...agentArgs({ sessionId, resume, model, mcpConfigFile, settingsFile, maxUsd: budget?.maxUsd ?? null, note: box ? CLAUDE_NOTE : null })], {
    cwd,
    env: { ...childEnv(process.env, { apiKey }), ...launch.env, MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS, ...box?.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const closed = new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', (e) => { stderr += e.message; resolve(-1); });
  });
  child.stdin.on('error', () => {}); // the child may die before reading its prompt
  child.stdin.end(prompt);

  async function* events() {
    const state = {};
    try {
      for await (const line of readline.createInterface({ input: child.stdout })) {
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (state.refused) continue; // stopped at init: nothing after it is the user's work
        for (const e of parseAgentLine(j, state)) {
          yield e;
          if (e.type === 'auth:refused') stop();
        }
      }
      const code = await closed;
      const err = stderr.trim();
      if (resume && !state.sawInit && /No conversation found/i.test(err)) yield { type: 'resume:failed', stderr: err };
      yield { type: 'exit', code, stderr: err };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  let stopping = null;
  function stop() {
    if (stopping) return stopping;
    if (child.exitCode !== null && child.exitCode !== undefined) return (stopping = closed.then(() => {}));
    killTree(child, { spawnFn, platform }); // child.kill() alone would leave Claude's own children (the bridge, tool processes) running
    return (stopping = closed.then(() => {}));
  }

  return { events: events(), stop };
}
