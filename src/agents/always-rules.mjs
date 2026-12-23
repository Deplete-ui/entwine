// "Always in this thread": which requests may be allowed from now on, and what such a rule covers.
import path from 'node:path';
import { CLIMBS, READS } from './autopilot.mjs';
import { isInside } from './confine.mjs';

/** Not a tool an agent has: what entwine asks for a sandboxed command that wants a website off the list. */
export const WEBSITE = 'Website';
const NAMES_A_FILE = new Set(['Read', 'NotebookRead']); // the rule covers the file's folder

/**
 * The rule a request could get, or null when none is offered:
 * - a read tool, scoped to the folder it reads (a file's folder, or the searched folder);
 * - a Bash command, by its exact text, unless it asks to run outside the sandbox;
 * - a website a sandboxed command wants to reach, by its name;
 * - never writes, edits, or any other tool.
 */
export function ruleFor(tool, input = {}, cwd) {
  if (Object.hasOwn(READS, tool ?? '')) {
    const p = input?.[READS[tool]];
    if (typeof p !== 'string' || !p.trim() || (!path.isAbsolute(p) && !cwd)) return null;
    if (tool === 'Glob' && CLIMBS.test(String(input.pattern ?? ''))) return null;
    const full = path.resolve(cwd ?? '', p);
    return { tool, under: NAMES_A_FILE.has(tool) ? path.dirname(full) : full };
  }
  if (tool === 'Bash' && typeof input?.command === 'string' && input.command.trim() && !input.dangerouslyDisableSandbox) return { tool: 'Bash', command: input.command };
  if (tool === WEBSITE && typeof input?.host === 'string' && input.host) return { tool: WEBSITE, host: input.host };
  return null;
}

/** What an "always" button says it covers. */
export function ruleLabel(rule) {
  if (!rule) return null;
  if (rule.tool === WEBSITE) return `Always allow ${rule.host}`;
  return rule.tool === 'Bash' ? 'Always allow this exact command' : `Always allow ${rule.tool} in ${rule.under}`;
}

/** The thread's rule covering this request (rules since the latest clear), or undefined. */
export function matchingRule(events, tool, input, cwd) {
  const want = ruleFor(tool, input, cwd);
  if (!want) return undefined;
  const from = events.findLastIndex((e) => e.meta?.type === 'approval:rules-cleared');
  return events.slice(from + 1)
    .filter((e) => e.meta?.type === 'approval:rule' && e.meta.tool === want.tool)
    .map(({ meta }) => (want.tool === 'Bash' ? { tool: 'Bash', command: meta.command } : want.tool === WEBSITE ? { tool: WEBSITE, host: meta.host } : { tool: meta.tool, under: meta.under }))
    .find((r) => (want.tool === 'Bash' ? r.command === want.command : want.tool === WEBSITE ? r.host === want.host : typeof r.under === 'string' && isInside(r.under, want.under)));
}
