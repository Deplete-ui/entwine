// What Grok Build calls its tools, in entwine's words: the names and inputs the approvals, the
// thread, Undo and the "always" rules already know from Claude Code. A tool that isn't listed keeps
// its own name, so it always asks.
import os from 'node:os';
import path from 'node:path';
import { isInside, resolveInside } from './confine.mjs';

const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
const rest = ({ variant, ...input }) => input;
const HOME = /^\s*~(?=$|[\\/])/;
/** Grok Build's file tools read a leading ~ as the user's folder: say so, or it looks like a folder in the project. */
const atHome = (input) => Object.fromEntries(Object.entries(input).map(([k, v]) => [k, ['file_path', 'path'].includes(k) && typeof v === 'string' && HOME.test(v) ? path.join(os.homedir(), v.replace(HOME, '')) : v]));
/** By the variant Grok Build tags each call's input with: entwine's name for it, and its input. */
const CALLS = {
  ReadFile: ['Read', (i) => ({ file_path: i.target_file ?? i.path, offset: i.offset, limit: i.limit, pages: i.pages })],
  ListDir: ['LS', (i) => ({ path: i.target_directory ?? i.path })],
  Grep: ['Grep', rest],
  Write: ['Write', (i) => ({ file_path: i.file_path, content: i.content })],
  SearchReplace: ['Edit', (i) => ({ file_path: i.file_path, old_string: i.old_string, new_string: i.new_string, replace_all: i.replace_all || null })],
  Bash: ['Bash', (i) => ({ command: i.command, description: i.description, run_in_background: i.is_background || null })],
  Monitor: ['Bash', (i) => ({ command: i.command, description: i.description, run_in_background: true })],
  TaskOutput: ['TaskOutput', rest],
  WaitTasks: ['TaskOutput', rest],
  KillTask: ['TaskOutput', (i) => ({ ...rest(i), stop: true })],
  Task: ['Task', (i) => ({ description: i.description, prompt: i.prompt, subagent_type: i.subagent_type })],
  SendSubagentMessage: ['Task', rest],
  TodoWrite: ['TodoWrite', rest],
  Skill: ['Skill', rest],
  SearchTool: ['ToolSearch', rest],
  WebSearch: ['WebSearch', rest],
  WebFetch: ['WebFetch', rest],
};
/** The same tools by the name the model uses, for a message that comes without the variant. */
const BY_NAME = {
  read_file: 'ReadFile', list_dir: 'ListDir', grep: 'Grep', write: 'Write', search_replace: 'SearchReplace', run_terminal_command: 'Bash', monitor: 'Monitor',
  get_command_or_subagent_output: 'TaskOutput', kill_command_or_subagent: 'KillTask', spawn_subagent: 'Task', todo_write: 'TodoWrite', search_tool: 'SearchTool', use_tool: 'UseTool', web_search: 'WebSearch', web_fetch: 'WebFetch',
  apply_patch: 'ApplyPatch', hashline_edit: 'HashlineEdit', mcp_tool: 'MCPTool',
};
/** Calls that change something. One that ran without entwine being asked means the asking doesn't work, and the run stops. */
const CHANGES = new Set(['Bash', 'Monitor', 'Write', 'SearchReplace', 'ApplyPatch', 'HashlineEdit', 'UseTool', 'MCPTool', 'Dynamic']);

const HELPERS = 'Helpers here work in this same project folder: leave out isolation and the working directory.';
const INLINE = "Give the tool's name and its input in the call itself (tool_name and tool_input), not in a file: the user has to see what they allow.";
const NOT_HERE = {
  EnterPlanMode: 'There is no plan mode here. If a plan helps, write it as text, then carry on with the task.',
  ExitPlanMode: 'There is no plan mode here. Carry on with the task.',
  AskUserQuestion: 'Nobody can answer in the middle of a task. Make a sensible choice and say which, or finish what you can and ask at the end of your last message.',
  SendFeedback: 'Feedback is not sent from here. Carry on with the task.',
  SchedulerCreate: "Nothing runs after this task ends, so it can't be scheduled here. Tell the user instead.",
};

const toolName = (call) => call?._meta?.['x.ai/tool']?.name ?? null;
const variantOf = (call) => call?.rawInput?.variant ?? BY_NAME[toolName(call)] ?? null;
export const changesThings = (call) => CHANGES.has(variantOf(call));

const within = (roots, cwd, file) => typeof file === 'string' && file !== '' && roots.some((root) => {
  try { resolveInside(root, path.resolve(cwd, file)); return true; } catch { return false; }
});

/** Reading a skill or one of Grok's own notes isn't looking around the user's files, wherever it is kept. */
function ownFiles(variant, input, { cwd, skills, notes }) {
  const place = variant === 'ReadFile' ? input.file_path : input.path;
  if (within(skills, cwd, place)) return { name: 'Skill', input: { skill: path.basename(variant === 'ReadFile' ? path.dirname(place) : place), ...input } };
  return within(notes, cwd, place) ? { name: 'TaskOutput', input } : null;
}

/**
 * One call as `{ name, input }`. `skills`: folders whose files are instructions (Grok uses a skill
 * by reading its file); `notes`: where Grok keeps this session's long outputs.
 */
export function describeCall(call, { cwd, skills = [], notes = [] }) {
  const raw = call?.rawInput ?? {};
  const variant = variantOf(call);
  if (variant === 'UseTool' && typeof raw.tool_name === 'string') return { name: `mcp__${raw.tool_name}`, input: raw.tool_input ?? {} };
  if (!Object.hasOwn(CALLS, variant ?? '')) return { name: toolName(call) ?? variant ?? 'an unknown tool', input: rest(raw) };
  const [name, read] = CALLS[variant];
  const input = atHome(given(read(raw)));
  return (['ReadFile', 'ListDir', 'Grep'].includes(variant) && ownFiles(variant, input, { cwd, skills, notes })) || { name, input };
}

/** What Grok is told, without the user being asked, about a call that can't work here; or null. */
export function notHere(call, { cwd }) {
  const raw = call?.rawInput ?? {};
  if (variantOf(call) === 'UseTool' && (raw.file || raw.tool_input_file || typeof raw.tool_name !== 'string')) return INLINE;
  if (variantOf(call) !== 'Task') return NOT_HERE[variantOf(call)] ?? null;
  const at = typeof raw.cwd === 'string' && raw.cwd ? path.resolve(cwd, raw.cwd) : cwd;
  const away = !isInside(cwd, at) || !isInside(at, cwd);
  return away || (raw.isolation && raw.isolation !== 'none') ? HELPERS : null;
}

const KEYS = ['output_for_prompt', 'tool_output_for_prompt', 'content', 'output', 'stdout', 'text', 'message', 'error'];
const DEEP = 4;
const isBytes = (v) => v.length > 0 && v.every((n) => Number.isInteger(n) && n >= 0 && n < 256);
/** The words in one of Grok's results: each tool has a shape of its own. */
function words(v, depth = 0) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return isBytes(v) ? Buffer.from(v).toString('utf8') : v.map((x) => words(x, depth + 1)).filter(Boolean).join('\n');
  if (!v || typeof v !== 'object' || depth > DEEP) return '';
  const inner = Object.values(v).filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  for (const x of [...KEYS.map((k) => v[k]), ...inner]) { const s = words(x, depth + 1); if (s) return s; }
  return '';
}

/** How a call ended: `{ text, isError }`. */
export function resultOf({ status, rawOutput, content }) {
  const failed = status === 'failed';
  return { text: words(rawOutput) || words(content) || (failed ? 'it failed' : '(no output)'), isError: failed || (rawOutput?.type === 'Bash' && rawOutput.exit_code > 0) };
}
