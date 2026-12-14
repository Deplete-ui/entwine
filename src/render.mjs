const C = { claude: '\x1b[38;5;209m', grok: '\x1b[38;5;45m', dim: '\x1b[2m', red: '\x1b[31m', reset: '\x1b[0m', bold: '\x1b[1m' };
export const color = (name, s, enabled) => (enabled && C[name] ? `${C[name]}${s}${C.reset}` : s);

/** Terminal display width: wide CJK/emoji count 2, combining marks 0, ANSI escapes 0. */
export function displayWidth(s) {
  let w = 0;
  for (const ch of s.replace(/\x1b\[[0-9;]*m/g, '')) {
    const c = ch.codePointAt(0);
    if (c === 9) w += 8;
    else if (c < 32 || (c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || c === 0xfe0f) continue;
    else if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd)) w += 2;
    else w += 1;
  }
  return w;
}

/** Longest prefix of `s` that fits `cols`, preferring to break after a space. */
function fitPrefix(s, cols) {
  let w = 0, i = 0, lastSpace = -1;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > cols) break;
    w += cw;
    i += ch.length;
    if (ch === ' ') lastSpace = i;
  }
  return lastSpace > 0 ? s.slice(0, lastSpace) : s.slice(0, Math.max(i, 1));
}

/**
 * Lane renderer for concurrent streams on one terminal. Output never interleaves mid-line.
 *
 * Piped / single lane: the first lane to emit owns the screen and streams live; the others
 * buffer and print, whole, when it finishes (sequential headers).
 *
 * Interactive TTY with several lanes: one lane is live; the others show on a status line at the
 * bottom ("grok ▸ 412 tok · Tab to switch"). The live lane's unfinished line shares that bottom
 * row, so the row can be redrawn with \r alone: no scroll regions, nothing to break on resize
 * or in scrollback. swap() makes another lane live; the paused one resumes later under a
 * "(continued)" header.
 *
 * quiet: lane text is not shown (it still goes to the log); each lane prints a one-line receipt.
 */
export class Renderer {
  constructor(out = process.stdout, { colors = out.isTTY, tty = out.isTTY, quiet = false, columns } = {}) {
    this.out = out;
    this.colors = Boolean(colors);
    this.tty = Boolean(tty);
    this.quiet = quiet;
    this.columnsOverride = columns;
    this.lanes = [];
    this.active = null;
    this.bottomDrawn = false;
    this.timer = null;
  }

  get columns() { return this.columnsOverride ?? this.out.columns ?? 80; }
  get #multi() { return this.tty && (this.lanes.length > 1 || this.quiet); }

  lane(name, label = name) {
    const lane = { name, label, buf: '', partial: '', shown: false, done: false, finished: false, footer: '', chars: 0, t0: Date.now() };
    this.lanes.push(lane);
    if (this.#multi && !this.timer) {
      this.timer = setInterval(() => this.#drawBottom(), 250);
      this.timer.unref?.();
    }
    return {
      write: (t) => this.#write(lane, t),
      error: (msg) => this.#error(lane, msg),
      end: (footer = '') => this.#end(lane, footer),
    };
  }

  /** Make `name` (or the next waiting lane) live. Returns false if there's nothing to swap to. */
  swap(name = null) {
    if (!this.#multi || this.quiet) return false;
    const waiting = this.lanes.filter((l) => !l.finished && l !== this.active);
    const target = name ? waiting.find((l) => l.name === name) : waiting[0];
    if (!target) return false;
    const prev = this.active;
    if (prev) {
      this.#clearBottom();
      if (prev.partial) { this.out.write(prev.partial); prev.partial = ''; }
      this.out.write(`\n${this.#dim(`[${prev.name} paused · it keeps going in the background · Tab to switch back]`)}\n`);
      prev.paused = true;
    }
    this.active = null;
    this.#activate(target); // if target was already complete, #finish hands back to the paused lane
    this.#drawBottom();
    return true;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.#clearBottom();
  }

  // --- internals -------------------------------------------------------------------------------

  #dim(s) { return color('dim', s, this.colors); }

  #header(lane) {
    this.#clearBottom();
    const title = `── ${lane.label}${lane.shown ? ' (continued)' : ''} ──`;
    this.out.write(`\n${color(lane.name, color('bold', title, this.colors), this.colors)}\n`);
    lane.shown = true;
  }

  #write(lane, text) {
    lane.chars += text.length;
    if (this.quiet) return this.#drawBottom();
    if (!this.active && !lane.finished) this.#activate(lane);
    if (this.active === lane) this.#emit(lane, text);
    else lane.buf += text;
    this.#drawBottom();
  }

  #error(lane, msg) {
    this.#clearBottom();
    if (this.quiet || this.active !== lane) { this.#header(lane); }
    else if (lane.partial) { this.out.write(lane.partial + '\n'); lane.partial = ''; }
    this.out.write(color('red', msg, this.colors) + '\n');
  }

  /** Write live text. In multi-lane TTY mode the unfinished line is held for the bottom row. */
  #emit(lane, text) {
    if (!this.#multi) { this.out.write(text); return; }
    lane.partial += text;
    this.#reflow(lane);
  }

  /** Commit complete lines, and wrap the unfinished line so it plus the status fits one row. */
  #reflow(lane) {
    let nl;
    while ((nl = lane.partial.indexOf('\n')) !== -1) {
      this.#clearBottom();
      this.out.write(lane.partial.slice(0, nl + 1));
      lane.partial = lane.partial.slice(nl + 1);
    }
    const status = this.#statusText();
    const avail = Math.max(10, this.columns - (status ? displayWidth(status) + 3 : 1));
    while (displayWidth(lane.partial) > avail) {
      const piece = fitPrefix(lane.partial, avail);
      this.#clearBottom();
      this.out.write(piece.trimEnd() + '\n');
      lane.partial = lane.partial.slice(piece.length);
    }
  }

  #activate(lane) {
    this.#header(lane);
    this.active = lane;
    const pending = lane.buf;
    lane.buf = '';
    if (pending) this.#emit(lane, pending);
    lane.paused = false;
    if (lane.done) this.#finish(lane);
  }

  #end(lane, footer) {
    lane.done = true;
    lane.footer = footer;
    if (this.quiet) {
      this.#header(lane);
      this.out.write(`${this.#dim(`(${lane.chars.toLocaleString()} chars, written to the log)`)}\n`);
      if (footer) this.out.write(this.#dim(footer) + '\n');
      lane.finished = true;
      this.#drawBottom();
      return;
    }
    if (this.active && this.active !== lane) { this.#drawBottom(); return; } // finishes later, on its turn
    if (!this.active) this.#activate(lane);
    else this.#finish(lane);
  }

  #finish(lane) {
    this.#clearBottom();
    if (lane.partial) { this.out.write(lane.partial); lane.partial = ''; }
    this.out.write(`\n${lane.footer ? this.#dim(lane.footer) + '\n' : ''}`);
    lane.finished = true;
    if (this.active !== lane) return;
    this.active = null;
    // Hand the screen to the next lane that has output or is done; others stay on the status line.
    const next = this.lanes.find((l) => !l.finished && (l.buf || l.done || l.paused));
    if (next) this.#activate(next);
    else this.#drawBottom();
  }

  #statusText() {
    if (!this.#multi) return '';
    const parts = this.lanes
      .filter((l) => !l.finished && (l !== this.active || this.quiet))
      .map((l) => {
        if (l.done) return `${l.name} ✓ ready`;
        if (l.chars) return `${l.name} ▸ ${Math.max(1, Math.round(l.chars / 4)).toLocaleString()} tok`;
        return `${l.name} … ${Math.floor((Date.now() - l.t0) / 1000)}s`;
      });
    if (!parts.length) return '';
    const canSwap = !this.quiet && this.lanes.some((l) => !l.finished && l !== this.active);
    return `[${parts.join(' · ')}${canSwap && this.active ? ' · Tab to switch' : ''}]`;
  }

  #drawBottom() {
    if (!this.#multi) return;
    const status = this.#statusText();
    const partial = this.active && !this.quiet ? this.active.partial : '';
    if (this.active && partial) this.#reflow(this.active);
    const p = this.active && !this.quiet ? this.active.partial : '';
    if (!status && !p) { this.#clearBottom(); return; }
    this.out.write(`\r\x1b[2K${p}${status ? `${p ? '  ' : ''}${this.#dim(status)}` : ''}`);
    this.bottomDrawn = true;
  }

  #clearBottom() {
    if (!this.bottomDrawn) return;
    this.out.write('\r\x1b[2K');
    this.bottomDrawn = false;
  }
}
