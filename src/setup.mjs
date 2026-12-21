import { execFile } from 'node:child_process';

/**
 * First-run setup: what entwine needs, what's missing, and how to fix each piece.
 * `evaluateSetup` is pure; `probeTools` runs git and the Claude CLI once to see what's installed.
 *
 * Ready = git, a spending cap, one project, and at least one agent: Claude (its CLI with the flags
 * entwine passes, plus an Anthropic key) or Grok (an xAI key). Either alone is enough.
 */
export const DEFAULT_CAP_USD = 5;
export const LINKS = {
  git: 'https://git-scm.com/downloads',
  claudeCode: 'https://docs.anthropic.com/en/docs/claude-code/setup',
  anthropicKeys: 'https://console.anthropic.com/settings/keys',
  xaiKeys: 'https://console.x.ai',
};
/** entwine starts Claude with these; a CLI without them can't be locked down, so it isn't used. */
export const REQUIRED_CLAUDE_FLAGS = ['--tools', '--setting-sources'];
const PROBE_TIMEOUT_MS = 20_000;

const NO_BRANCH_NOTE = 'This folder is not a git repository with a first commit, so agents working together take turns in it instead of each getting their own branch. Run "git init" and make a first commit there to give each agent its own branch.';

const WHOLE_DRIVE_NOTE = 'This is a whole drive, so agents would be working across everything on it. Change it to a folder for just this project.';

/**
 * @param {{ tools: { git: { ok: boolean, version: string|null }, claude: { found: boolean, version: string|null, help: string } },
 *   claudeKeyProblem: string|null, grokKeyProblem: string|null, maxUsd: number|null,
 *   project: { id: string, wholeDrive: boolean, name: string, folder: string, why: string|null }|null, done: boolean }} input
 */
export function evaluateSetup({ tools, claudeKeyProblem, grokKeyProblem, maxUsd, project, done }) {
  const git = tools.git.ok
    ? { ok: true, version: tools.git.version, fix: null, link: null }
    : { ok: false, version: null, fix: 'Install Git, then click Check again. entwine uses it to give each agent its own branch.', link: LINKS.git };

  const missingFlags = tools.claude.found ? REQUIRED_CLAUDE_FLAGS.filter((f) => !new RegExp(`(^|\\s)${f}\\b`, 'm').test(tools.claude.help ?? '')) : [...REQUIRED_CLAUDE_FLAGS];
  const claudeCli = !tools.claude.found
    ? { ok: false, version: null, missingFlags, fix: 'Install Claude Code to work with Claude (not needed if you only use Grok), then click Check again.', link: LINKS.claudeCode }
    : missingFlags.length
      ? { ok: false, version: tools.claude.version, missingFlags, fix: `Claude Code ${tools.claude.version ?? '(unknown version)'} is too old: it lacks ${missingFlags.join(' and ')}. Update it (claude update), then click Check again.`, link: LINKS.claudeCode }
      : { ok: true, version: tools.claude.version, missingFlags: [], fix: null, link: null };

  const anthropicKey = claudeKeyProblem
    ? { ok: false, fix: 'Create an API key in the Anthropic Console and paste it here. Claude\'s calls are billed to that account.', link: LINKS.anthropicKeys }
    : { ok: true, fix: null, link: null };
  const xaiKey = grokKeyProblem
    ? { ok: false, fix: 'Create an API key at console.x.ai and paste it here. A SuperGrok or X Premium plan does not include API credits.', link: LINKS.xaiKeys }
    : { ok: true, fix: null, link: null };

  const capSet = Number.isFinite(maxUsd) && maxUsd > 0;
  const cap = { ok: capSet, maxUsd: capSet ? maxUsd : null, suggested: DEFAULT_CAP_USD };

  const proj = project
    ? { ok: true, id: project.id, name: project.name, folder: project.folder, isGitRepo: !project.why, note: project.wholeDrive ? WHOLE_DRIVE_NOTE : project.why ? NO_BRANCH_NOTE : null }
    : { ok: false, name: null, folder: null, isGitRepo: false, note: null };

  const claudeReady = claudeCli.ok && anthropicKey.ok;
  const ready = git.ok && cap.ok && proj.ok && (claudeReady || xaiKey.ok);
  return { git, claudeCli, anthropicKey, xaiKey, cap, project: proj, agents: { claude: claudeReady, grok: xaiKey.ok }, ready, show: !done };
}

/** Run a program, resolving { code, out } (code null when it couldn't start or timed out). */
function run(command, args, env) {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true, env: { ...process.env, ...env } }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, out: String(stdout ?? '') });
    });
  });
}

/** What's installed: git, and the Claude CLI's version and help (for its flags). `launch` is resolveClaude()'s result. */
export async function probeTools({ launch } = {}) {
  const gitV = await run('git', ['--version']);
  const git = gitV.code === 0 ? { ok: true, version: (gitV.out.match(/\d+(\.\d+)+/) ?? [null])[0] } : { ok: false, version: null };
  if (!launch || launch.missing) return { git, claude: { found: false, version: null, help: '' } };
  const v = await run(launch.command, [...launch.prefix, '--version'], launch.env);
  if (v.code !== 0) return { git, claude: { found: false, version: null, help: '' } };
  const help = await run(launch.command, [...launch.prefix, '--help'], launch.env);
  return { git, claude: { found: true, version: (v.out.match(/\d+(\.\d+)+/) ?? [null])[0], help: help.out } };
}
