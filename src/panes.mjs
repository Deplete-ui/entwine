import { color, displayWidth } from './render.mjs';

/**
 * Side-by-side panes for N lanes in an ordinary scrolling terminal. No scroll regions and no
 * absolute cursor positioning:
 *
 *  - Each lane's text is word-wrapped to its column and queued as rows.
 *  - A row is committed to scrollback (printed for good) once every lane has a line for it or
 *    has finished. Committed output is plain text that scrollback, copy/paste and resize leave alone.
 *  - Rows not yet committed form a small live region at the bottom, redrawn by moving the cursor
 *    up over it (relative CSI A) and clearing to the end of the screen (CSI J).
 *  - If one lane races ahead, rows are force-committed once the live region would exceed the
 *    screen height, so the slower lane's text simply continues lower down in its own column.
 *
 * Works for any number of lanes, as long as each column gets at least MIN_COL cells; the
 * orchestrator falls back to the status-line renderer on narrower terminals.
 */
export const MIN_COL = 36;
const SEP = ' │ ';

export function wrap(text, width) {
  if (width <= 0) return [text];
  const out = [];
  let rest = text.replace(/\t/g, '    ');
  while (displayWidth(rest) > width) {
    let w = 0, i = 0, lastSpace = -1;
    for (const ch of rest) {
      const cw = displayWidth(ch);
      if (w + cw > width) break;
      w += cw;
      i += ch.length;
      if (ch === ' ') lastSpace = i;
    }
    // Break at the space right after the fitting text if there is one, else the last space, else hard.
    const cut = rest[i] === ' ' ? i : lastSpace > 0 ? lastSpace : Math.max(i, 1);
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

function pad(s, width) {
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

export class PaneRenderer {
  static fits(n, columns) { return n > 1 && n * MIN_COL + (n - 1) * SEP.length <= columns; }

  constructor(out = process.stdout, { colors = out.isTTY, columns, rows, frameMs = 40 } = {}) {
    this.out = out;
    this.colors = Boolean(colors);
    this.columnsOverride = columns;
    this.rowsOverride = rows;
    this.lanes = [];
    this.liveDrawn = 0; // rows of live region currently on screen
    this.headerDone = false;
    this.dirty = false;
    this.timer = setInterval(() => this.#tick(), frameMs);
    this.timer.unref?.();
    this.onResize = () => this.#resized();
    out.on?.('resize', this.onResize);
  }

  get columns() { return this.columnsOverride ?? this.out.columns ?? 80; }
  get rows() { return this.rowsOverride ?? this.out.rows ?? 24; }
  get colWidth() { return Math.floor((this.columns - (this.lanes.length - 1) * SEP.length) / Math.max(1, this.lanes.length)); }

  lane(name, label = name) {
    const lane = { name, label, lines: [], partial: '', chars: 0, done: false, t0: Date.now() };
    this.lanes.push(lane);
    return {
      write: (t) => this.#write(lane, t),
      error: (msg) => { this.#push(lane, msg, 'red'); this.#draw(); },
      end: (footer = '') => {
        if (lane.partial) { this.#push(lane, lane.partial); lane.partial = ''; }
        if (footer) this.#push(lane, footer, 'dim');
        lane.done = true;
        this.#draw();
      },
    };
  }

  /** Panes show every lane at once; there is nothing to swap. */
  swap() { return false; }

  close() {
    clearInterval(this.timer);
    this.out.off?.('resize', this.onResize);
    for (const l of this.lanes) {
      if (l.partial) { this.#push(l, l.partial); l.partial = ''; }
      l.done = true;
    }
    this.#draw();
  }

  // --- internals -------------------------------------------------------------------------------

  #c(name, s) { return color(name, s, this.colors); }

  /** Queue `text` (one logical line) as wrapped rows, optionally styled. */
  #push(lane, text, style = null) {
    for (const row of wrap(text, this.colWidth)) lane.lines.push(style ? { text: row, style } : { text: row });
  }

  #write(lane, text) {
    lane.chars += text.length;
    lane.partial += text;
    let nl;
    while ((nl = lane.partial.indexOf('\n')) !== -1) {
      this.#push(lane, lane.partial.slice(0, nl));
      lane.partial = lane.partial.slice(nl + 1);
    }
    // Keep the unfinished line within one column: spill complete wrapped rows into the queue.
    if (displayWidth(lane.partial) > this.colWidth) {
      const rows = wrap(lane.partial, this.colWidth);
      lane.partial = rows.pop();
      for (const r of rows) lane.lines.push({ text: r });
    }
    this.dirty = true;
  }

  #cell(lane, line) {
    const last = lane === this.lanes.at(-1); // no trailing padding on the last column
    if (!line) return last ? '' : ' '.repeat(this.colWidth);
    const t = last ? line.text : pad(line.text, this.colWidth);
    return line.style ? this.#c(line.style, t) : t;
  }

  #row(cells) { return cells.join(this.#c('dim', SEP)).replace(/ +$/, ''); }

  #header() {
    const w = this.colWidth;
    const titles = this.lanes.map((l) => this.#c(l.name, this.#c('bold', `── ${l.label} `.padEnd(w, '─').slice(0, w))));
    return this.#row(titles);
  }

  /** The bottom row for a lane still streaming: its unfinished text, or how long it has waited. */
  #liveTail(lane) {
    if (lane.done) return null;
    if (lane.partial) return { text: lane.partial };
    if (!lane.chars && !lane.lines.length) return { text: `… ${Math.floor((Date.now() - lane.t0) / 1000)}s`, style: 'dim' };
    return { text: '' };
  }

  #committable() {
    // Commit while every lane has a queued row or is finished, and at least one has a row.
    return this.lanes.some((l) => l.lines.length) && this.lanes.every((l) => l.lines.length || l.done);
  }

  #liveHeight() {
    return Math.max(0, ...this.lanes.map((l) => l.lines.length + (this.#liveTail(l) ? 1 : 0)));
  }

  #draw() {
    this.dirty = false;
    let buf = '';
    if (this.liveDrawn) buf += `\r${this.liveDrawn > 1 ? `\x1b[${this.liveDrawn - 1}A` : ''}\x1b[J`;
    if (!this.headerDone) { buf += `${this.#header()}\n`; this.headerDone = true; }
    const maxLive = Math.max(3, this.rows - 2);
    while (this.#committable() || this.#liveHeight() > maxLive) {
      if (!this.lanes.some((l) => l.lines.length)) break;
      buf += `${this.#row(this.lanes.map((l) => this.#cell(l, l.lines.shift())))}\n`;
    }
    const height = this.#liveHeight();
    const live = [];
    for (let k = 0; k < height; k++) {
      live.push(this.#row(this.lanes.map((l) => this.#cell(l, k < l.lines.length ? l.lines[k] : k === l.lines.length ? this.#liveTail(l) : null))));
    }
    buf += live.join('\n');
    this.liveDrawn = live.length;
    if (buf) this.out.write(buf);
  }

  #tick() {
    if (this.dirty || this.lanes.some((l) => !l.done && !l.chars)) this.#draw();
  }

  /** Re-wrap queued rows for the new width. The old live drawing may have been reflowed by the
   *  terminal, so it is abandoned (left in scrollback) rather than erased with stale math. */
  #resized() {
    if (this.liveDrawn) this.out.write('\n');
    this.liveDrawn = 0;
    for (const l of this.lanes) l.lines = l.lines.flatMap((ln) => wrap(ln.text, this.colWidth).map((t) => ({ ...ln, text: t })));
    this.headerDone = false;
    this.#draw();
  }
}
