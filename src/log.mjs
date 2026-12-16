// A local log for debugging an installed entwine: <home>/logs/entwine.log, rotated at 1 MB with
// three files kept. Every line passes through redact() first, so keys, the per-launch UI token,
// cookies and Bearer headers never reach the disk. Nothing here leaves the machine: diagnostics
// are copied by the user, never sent.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BYTES = 1024 * 1024;
export const KEEP = 3; // entwine.log, entwine.log.1, entwine.log.2
const FILE = 'entwine.log';
const ERROR_CAP = 2000;

const PATTERNS = [
  [/sk-ant-[A-Za-z0-9_-]{4,}/g, 'sk-ant-…'],
  [/xai-[A-Za-z0-9_-]{8,}/g, 'xai-…'],
  [/(Bearer\s+)[^\s"',;]+/gi, '$1…'],
  [/((?:set-)?cookie:\s*)[^\n"]*/gi, '$1…'],
  [/(entwine_token=)[^;\s"&]+/g, '$1…'],
  [/([?&]k=)[^&\s"]+/g, '$1…'],
];

/** `text` with known secret shapes and the given secrets replaced by an ellipsis. */
export function redact(text, secrets = []) {
  let s = String(text);
  for (const secret of secrets) if (secret) s = s.split(secret).join('…');
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  return s;
}

export class Log {
  #secrets = [];

  constructor({ dir, maxBytes = MAX_BYTES, keep = KEEP } = {}) {
    this.dir = dir;
    this.file = path.join(dir, FILE);
    this.maxBytes = maxBytes;
    this.keep = keep;
  }

  /** A value that must never be written, such as the per-launch UI token. */
  addSecret(secret) { if (secret) this.#secrets.push(String(secret)); }

  info(msg, data) { this.write('INFO', msg, data); }

  error(msg, err, data = {}) {
    const detail = err ? { error: String(err?.stack ?? err).slice(0, ERROR_CAP) } : {};
    this.write('ERROR', msg, { ...data, ...detail });
  }

  /** Never throws: a log that can't be written must not break what it was logging. */
  write(level, msg, data = {}) {
    try {
      const extra = data && Object.keys(data).length ? ` ${JSON.stringify(data)}` : '';
      const line = `${redact(`${new Date().toISOString()} ${level} ${String(msg).replace(/\s*\n\s*/g, ' ')}${extra}`, this.#secrets)}\n`;
      fs.mkdirSync(this.dir, { recursive: true });
      this.#rotateFor(Buffer.byteLength(line));
      fs.appendFileSync(this.file, line);
    } catch { /* nowhere to report it */ }
  }

  /** The last `n` lines of the current file. */
  tail(n = 50) {
    try { return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).slice(-n); } catch { return []; }
  }

  #rotateFor(bytes) {
    let size = 0;
    try { size = fs.statSync(this.file).size; } catch { return; }
    if (size + bytes <= this.maxBytes) return;
    fs.rmSync(`${this.file}.${this.keep - 1}`, { force: true });
    for (let i = this.keep - 2; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    fs.renameSync(this.file, `${this.file}.1`);
  }
}
