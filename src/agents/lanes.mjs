// The agents a work thread can run, by id. Everything that starts, lists or offers agents reads
// this registry, so another model is one more entry here, not a new branch elsewhere.
import { runAgentTask } from './claude-agent.mjs';
import { NO_KEY } from '../providers/claude-code.mjs';
import { runGrokTask } from './grok-agent.mjs';

/**
 * `keyFor(name)` returns a stored key or null; `providers` are the chat lanes, whose model
 * settings the agents share. Each lane: { id, label, available(): null | why not, runTask }.
 */
export function agentLanes({ keyFor, providers = {}, runClaude = runAgentTask, runGrok = runGrokTask } = {}) {
  const claude = { id: 'claude', label: 'Claude', available: () => (keyFor('anthropic') ? null : NO_KEY), runTask: (opts) => runClaude({ ...opts, apiKey: keyFor('anthropic') }) };
  const grok = {
    id: 'grok',
    label: 'Grok',
    available: () => (keyFor('xai') ? null : 'Grok needs an xAI API key: add one in Settings'),
    runTask: (opts) => runGrok({
      ...opts, apiKey: keyFor('xai'), model: providers.grok?.model, baseUrl: providers.grok?.baseUrl,
      ...(providers.grok?.pricing ? { pricing: (o) => providers.grok.pricing(o) } : {}), // one price cache for chat and work
    }),
  };
  return new Map([claude, grok].map((l) => [l.id, l]));
}
