const C = { claude: '\x1b[38;5;209m', grok: '\x1b[38;5;45m', dim: '\x1b[2m', red: '\x1b[31m', reset: '\x1b[0m', bold: '\x1b[1m' };
export const color = (name, s, enabled) => (enabled && C[name] ? `${C[name]}${s}${C.reset}` : s);

/**
 * Lane renderer for concurrent streams on one terminal. The first lane to produce output owns
 * the screen and streams live; the others buffer. When the owner finishes, the next lane flushes
 * its buffer and takes over live. Output never interleaves mid-token.
 */
export class Renderer {
  constructor(out = process.stdout, { colors = out.isTTY } = {}) {
    this.out = out;
    this.colors = colors;
    this.lanes = [];
    this.active = null;
  }

  lane(name) {
    const lane = { name, buf: '', started: false, done: false, footer: '' };
    this.lanes.push(lane);
    return {
      write: (t) => this.#write(lane, t),
      end: (footer = '') => this.#end(lane, footer),
    };
  }

  #header(lane) {
    this.out.write(`\n${color(lane.name, color('bold', `── ${lane.name} ──`, this.colors), this.colors)}\n`);
    lane.started = true;
  }

  #write(lane, text) {
    if (!this.active) this.active = lane;
    if (this.active === lane) {
      if (!lane.started) this.#header(lane);
      this.out.write(text);
    } else {
      lane.buf += text;
    }
  }

  #end(lane, footer) {
    lane.done = true;
    lane.footer = footer;
    if (this.active && this.active !== lane) return;
    if (!this.active) this.active = lane;
    this.#finish(lane);
    // Hand the screen to the remaining lanes in order, flushing finished ones whole.
    this.active = null;
    for (const next of this.lanes) {
      if (next.started) continue;
      if (next.buf || next.done) {
        this.#header(next);
        this.out.write(next.buf);
        next.buf = '';
        if (next.done) { this.#finish(next); continue; }
        this.active = next;
        return;
      }
    }
  }

  #finish(lane) {
    if (!lane.started) this.#header(lane);
    this.out.write(`\n${lane.footer ? color('dim', lane.footer, this.colors) + '\n' : ''}`);
    lane.finished = true;
  }
}
