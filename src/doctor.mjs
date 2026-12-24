import { spawnSync } from 'node:child_process';
import { Keychain, resolveKey, findPlaintextKeys } from './keychain.mjs';
import { resolveClaude } from './providers/claude-bin.mjs';

/**
 * `entwine doctor`: tells a bad key from a bad transport from a bad model, without ever printing
 * the key. The probe runs in child processes so it can try /v1/models both directly and through
 * HTTPS_PROXY (Node's fetch only honors the proxy with NODE_USE_ENV_PROXY=1, fixed at startup).
 */
const PROBE = `
const r = await fetch(process.env.ENTWINE_PROBE_URL, { headers: { authorization: 'Bearer ' + (process.env.XAI_API_KEY ?? '') } })
  .then(async (res) => ({ status: res.status, body: await res.text() }))
  .catch((e) => ({ status: 0, body: String(e.cause?.code ?? e.message) }));
let ids = null;
try { ids = JSON.parse(r.body).data?.flatMap((m) => [m.id, ...(m.aliases ?? [])]) ?? null; } catch {}
process.stdout.write(JSON.stringify({ status: r.status, error: ids ? null : r.body.slice(0, 300), ids }));
`;

function probe(baseUrl, viaProxy, key, env = process.env) {
  const childEnv = { ...env, XAI_API_KEY: key ?? '', ENTWINE_PROBE_URL: `${baseUrl}/models`, NODE_NO_WARNINGS: '1' };
  if (viaProxy) childEnv.NODE_USE_ENV_PROXY = '1';
  else delete childEnv.NODE_USE_ENV_PROXY;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE], { env: childEnv, encoding: 'utf8', timeout: 20_000 });
  try { return JSON.parse(r.stdout); } catch { return { status: 0, error: (r.stderr || 'probe failed').slice(0, 300), ids: null }; }
}

export function describeKey(key) {
  if (!key) return { ok: false, line: 'XAI_API_KEY: not set' };
  const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key.trim());
  const issues = [];
  if (key !== key.trim()) issues.push('has leading/trailing whitespace or a newline');
  if (/^["']|["']$/.test(key.trim())) issues.push('is wrapped in quotes');
  if (uuidLike) issues.push('looks like a key *ID* (UUID), not the secret key');
  else if (!key.trim().startsWith('xai-')) issues.push('does not start with "xai-" (fine only if a proxy injects the real key)');
  return { ok: issues.length === 0, line: `XAI_API_KEY: ${key.length} chars, prefix "${key.trim().slice(0, 4)}"${issues.length ? ' — ' + issues.join('; ') : ''}` };
}

/** `grok`: the plan's sign-in (GrokSignIn), refreshed. */
export function runDoctor({ grokModel, claude = resolveClaude(), baseUrl = process.env.XAI_BASE_URL || 'https://api.x.ai/v1', out = process.stdout, keychain = new Keychain(), grok = null } = {}) {
  const say = (ok, msg) => out.write(`${ok === null ? '·' : ok ? '✓' : '✗'} ${msg}\n`);
  let healthy = true;

  say(null, `node ${process.version}; NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY ?? '(unset)'}; HTTPS_PROXY ${process.env.HTTPS_PROXY || process.env.https_proxy ? 'set' : 'unset'}`);

  const v = spawnSync(claude.command, [...claude.prefix, '--version'], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...claude.env }, windowsHide: true });
  const cliOk = v.status === 0;
  const where = claude.missing ? 'not found on PATH or in the usual install locations' : `${claude.via ?? claude.path} (${claude.source}${claude.via ? `, runs ${claude.prefix[0] ?? claude.command}` : ''})`;
  say(cliOk, cliOk ? `claude CLI: ${v.stdout.trim()} at ${where}` : `claude CLI not runnable (${v.error?.code ?? v.stderr?.trim() ?? 'unknown'}); ${where}. Install Claude Code, or set ENTWINE_CLAUDE_BIN to its full path.`);
  healthy &&= cliOk;

  const kcProblem = keychain.unavailable();
  say(kcProblem ? null : true, `keychain: ${keychain.backend}${kcProblem ? ` unavailable: ${kcProblem}` : ''}`);
  const anthropic = resolveKey('anthropic', { keychain });
  say(Boolean(anthropic.value), anthropic.value ? `Anthropic API key: set (from ${anthropic.source === 'env' ? 'the ANTHROPIC_API_KEY env var' : 'the OS keychain'})` : 'Anthropic API key: not set. Claude needs one: entwine key set anthropic (create it at console.anthropic.com, API keys).');
  healthy &&= Boolean(anthropic.value);
  for (const f of findPlaintextKeys()) say(false, `plaintext API key found in ${f}. Move it with \`entwine key set xai\` or \`entwine key set anthropic\`, then delete that line.`);
  const plan = grok?.why();
  if (grok) say(plan ? null : true, plan ? `Grok on your plan: ${plan}` : `Grok: signed in to your Grok plan (Grok Build at ${grok.bin}). No xAI key needed.`);
  return (!grok || plan ? checkKey({ say, keychain, baseUrl, grokModel }) : true) && healthy;
}

/** Grok on an xAI API key: tells a bad key from a bad transport from a bad model. */
function checkKey({ say, keychain, baseUrl, grokModel }) {
  let healthy = true;
  const resolved = resolveKey('xai', { keychain });
  const key = describeKey(resolved.value ?? undefined);
  say(key.ok, `${key.line}${resolved.source ? ` (from ${resolved.source === 'env' ? 'the XAI_API_KEY env var, an explicit override' : 'the OS keychain'})` : ' (store one with: entwine key set xai)'}`);

  if (!resolved.value) { say(null, 'Grok needs one of the two: sign in to Grok in the app and use your plan, or an xAI key from console.x.ai.'); return false; }

  const hasProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
  const routes = hasProxy ? [['direct', false], ['via proxy', true]] : [['direct', false]];
  let models = null;
  for (const [label, viaProxy] of routes) {
    const r = probe(baseUrl, viaProxy, resolved.value);
    const ok = r.status === 200;
    say(ok, `GET ${baseUrl}/models (${label}): ${r.status || 'no connection'}${r.error ? ` — ${r.error}` : ''}`);
    if (ok) models ??= r.ids;
  }
  if (hasProxy && models && !process.env.NODE_USE_ENV_PROXY) say(null, 'entwine re-launches itself with NODE_USE_ENV_PROXY=1 when HTTPS_PROXY is set, so the proxy route is the one it uses.');
  if (!models) {
    healthy = false;
    say(null, 'Every route failed. 400/401 = the key is wrong or has no API access (get one at console.x.ai, or sign in to Grok in the app and use your plan instead). If only one route works, it is a transport problem, not the key.');
  } else {
    const has = models.includes(grokModel);
    say(has, `model "${grokModel}" ${has ? 'is available' : `is NOT available to this key. Try one of: ${[...new Set(models)].filter((m) => /^grok-\d/.test(m)).slice(0, 6).join(', ')}`}`);
    healthy &&= has;
  }
  return healthy;
}
