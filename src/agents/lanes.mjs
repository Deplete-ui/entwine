// The agents a work thread can run, by id. Everything that starts, lists or offers agents reads
// this registry, so another model is one more entry here, not a new branch elsewhere.
import { runAgentTask } from './claude-agent.mjs';
import { NO_KEY } from '../providers/claude-code.mjs';
import { runGrokTask } from './grok-agent.mjs';
import { runGrokBuildTask } from './grok-build.mjs';
import { grokExtras } from './grok-skills.mjs';
import { gitBash } from './git-bash.mjs';

/**
 * `keyFor(name)` returns a stored key or null; `providers` are the chat lanes, whose model
 * settings the agents share. Each lane: { id, label, available(): null | why not, runTask }.
 */
export function agentLanes({ keyFor, providers = {}, runClaude = runAgentTask, runGrok = runGrokTask, runGrokPlan = runGrokBuildTask, extras = grokExtras, bash = gitBash, home = null, log = null } = {}) {
  // `shell` runs its commands; `keepsFolder`: a cd lasts into later commands; `capsAtStart`: it can only be given its spending limit when it starts; `billed`: whether its next run costs money, where that is known
  const claude = { id: 'claude', label: 'Claude', shell: 'sh', keepsFolder: true, capsAtStart: true, available: () => (keyFor('anthropic') ? null : NO_KEY), runTask: (opts) => runClaude({ ...opts, apiKey: keyFor('anthropic') }) };
  const mine = providers.grok;
  /** On the user's Grok plan (Grok Build, signed in), or on an xAI API key when there is no sign-in. */
  const grok = {
    id: 'grok',
    label: 'Grok',
    get shell() { return process.platform !== 'win32' || (mine?.onPlan && bash()) ? 'sh' : 'cmd'; },
    get billed() { return !mine?.onPlan; },
    available: () => (mine?.onPlan || keyFor('xai') ? null : mine?.signIn?.why() ?? "Grok isn't signed in: sign in with your Grok account in Settings."),
    runTask: (opts) => (mine?.onPlan ? runGrokPlan({
      ...opts, bin: mine.signIn.bin, model: mine.planModel, bash: bash(),
      setup: () => extras({ bin: mine.signIn.bin, cwd: opts.cwd, home, log }),
      onSignedOut: () => mine.signIn.lost(),
    }) : runGrok({
      ...opts, apiKey: keyFor('xai'), model: mine?.model, baseUrl: mine?.baseUrl,
      ...(mine?.pricing ? { pricing: (o) => mine.pricing(o) } : {}), // one price cache for chat and work
    })),
  };
  return new Map([claude, grok].map((l) => [l.id, l]));
}
