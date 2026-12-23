import { Renderer, color } from './render.mjs';
import { PaneRenderer } from './panes.mjs';

/**
 * The terminal as one view of the engine: subscribes to Orchestrator events and draws them with
 * the side-by-side panes (wide terminals) or the status-line renderer (narrow ones, Tab to swap).
 */
export class TerminalView {
  constructor(orch, out, { tty = out.isTTY, panes = true } = {}) {
    this.out = out;
    this.tty = Boolean(tty);
    this.panes = panes;
    this.renderer = null;
    this.lanes = new Map();
    orch.on('lanes:start', ({ lanes, quiet }) => {
      const usePanes = this.panes && this.tty && !quiet && PaneRenderer.fits(lanes.length, out.columns ?? 80);
      this.renderer = usePanes ? new PaneRenderer(out, { colors: this.tty }) : new Renderer(out, { quiet, tty: this.tty, colors: this.tty });
      this.lanes = new Map(lanes.map((l) => [l.name, this.renderer.lane(l.name, l.label)]));
    });
    orch.on('lane:delta', ({ name, text }) => this.lanes.get(name)?.write(text));
    orch.on('lane:retry', ({ name, message }) => this.lanes.get(name)?.write(`\n[${message}]\n`));
    orch.on('lane:error', ({ name, message }) => this.lanes.get(name)?.error(message));
    orch.on('lane:end', ({ name, footer }) => this.lanes.get(name)?.end(footer));
    orch.on('lanes:end', () => {
      this.renderer?.close();
      this.renderer = null;
      this.lanes.clear();
    });
    orch.on('note', ({ text }) => out.write(`${color('dim', text, this.tty)}\n`));
    orch.on('output', ({ text }) => out.write(`\n${text}\n`));
  }

  swap(name) { return this.renderer?.swap(name) ?? false; }
}
