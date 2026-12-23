// Auto: which of an agent's actions run without asking. The user's rule: ordinary work on the task
// just happens; anything that can't be undone asks. What entwine can't read, or doesn't know, asks
// too. This reads commands, it doesn't contain them: that is the sandbox's work (src/sandbox/), where it is on.
import path from 'node:path';
import { isGuarded, resolveInside } from './confine.mjs';
import { reviewCommand } from './command-rules.mjs';

/** Tools that only read, and where their input names the file or folder. */
export const READS = { Read: 'file_path', NotebookRead: 'notebook_path', LS: 'path', Glob: 'path', Grep: 'path' };
const EDITS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const HARMLESS = new Set(['WebSearch', 'WebFetch', 'TodoWrite', 'TodoRead', 'Task', 'Agent', 'Skill', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'BashOutput', 'ToolSearch']);
/** A glob pattern that is absolute or climbs out of its folder. */
export const CLIMBS = /^([a-zA-Z]:)?[\\/]|(^|[\\/])\.\.([\\/]|$)/;

/** The tools that change a file entwine can copy first, and where their input names it. */
export const isEdit = (tool) => Object.hasOwn(EDITS, tool ?? '');
export const editedFile = (tool, input) => (EDITS[tool] ? input?.[EDITS[tool]] : undefined);

const DEEP = Array(20).fill('_').join('/'); // as far down as "../" may start
/**
 * Whether a command, as far as entwine can read it, needs to reach outside the project folder. When
 * the shell may be in a folder of the project (`moved`), "../" may still lead inside: only a full path counts.
 */
export const reachesOut = ({ command, cwd, shell = 'sh', moved = false }) => reviewCommand(String(command ?? ''), { root: cwd, cwd: moved ? path.join(cwd, DEEP) : cwd, shell, moved })?.outside === true;

/**
 * Null when the call may run by itself, else why it has to ask (shown on the card).
 * `shell` is what runs a Bash call (sh, or cmd for Grok on Windows); `moved`: an earlier command in
 * this run may have changed the shell's folder, so relative paths are uncertain.
 */
export function reviewCall({ tool, input = {}, cwd, shell = 'sh', moved = false }) {
  if (tool === 'Bash' || tool === 'PowerShell') {
    if (input.dangerouslyDisableSandbox) return 'it asks to run outside the sandbox';
    return reviewCommand(String(input.command ?? ''), { root: cwd, cwd, shell: tool === 'PowerShell' ? 'powershell' : shell, moved })?.why ?? null;
  }
  if (isEdit(tool)) {
    try {
      const full = resolveInside(cwd, editedFile(tool, input));
      return isGuarded(resolveInside(cwd, '.'), full) ? 'it changes settings that decide what later runs may do' : null;
    } catch (err) { return err.message; }
  }
  if (Object.hasOwn(READS, tool)) {
    if (tool === 'Glob' && CLIMBS.test(String(input.pattern ?? ''))) return 'it looks outside the project folder';
    try { resolveInside(cwd, input[READS[tool]] ?? '.'); return null; } catch (err) { return err.message; }
  }
  return HARMLESS.has(tool) ? null : `entwine doesn't know what ${tool} does`;
}
