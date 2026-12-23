import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * The hub's approval queue: every permission prompt an agent would show in a terminal waits here
 * until the user answers it. An allow always returns the exact input the agent asked about; the
 * hub never changes what is approved.
 */
export class Approvals extends EventEmitter {
  #open = new Map(); // id -> { item, resolve }

  /** Queue a request; `decision` settles when the user (or a shutdown) answers it. */
  request({ agentKey, tool, input, toolUseId = null, why = null, outside = false }) {
    const id = crypto.randomUUID();
    const item = { id, agentKey, tool, input, toolUseId, ...(why ? { why } : {}), ...(outside ? { outside } : {}), ts: Date.now() };
    const decision = new Promise((resolve) => this.#open.set(id, { item, resolve }));
    this.emit('request', item);
    return { id, decision };
  }

  /** Answer a pending request. False if the id is unknown or already answered. */
  answer(id, choice) {
    const open = this.#open.get(id);
    if (!open || (choice !== 'allow' && choice !== 'deny')) return false;
    this.#settle(open, choice === 'allow'
      ? { behavior: 'allow', updatedInput: open.item.input }
      : { behavior: 'deny', message: 'The user denied this in the hub.' });
    return true;
  }

  /** Deny one pending request with a reason (its bridge request went away). False if not pending. */
  cancel(id, message) {
    const open = this.#open.get(id);
    if (!open) return false;
    this.#settle(open, { behavior: 'deny', message });
    return true;
  }

  /** The pending item with this id, or null. */
  item(id) { return this.#open.get(id)?.item ?? null; }

  pending(agentKey) {
    return [...this.#open.values()].map((o) => o.item).filter((i) => agentKey === undefined || i.agentKey === agentKey);
  }

  /** Deny every pending request of one agent run (it stopped, crashed, or the app is closing). */
  denyAll(agentKey, message) {
    for (const open of [...this.#open.values()]) {
      if (open.item.agentKey === agentKey) this.#settle(open, { behavior: 'deny', message });
    }
  }

  #settle(open, decision) {
    this.#open.delete(open.item.id);
    open.resolve(decision);
    this.emit('answer', { id: open.item.id, agentKey: open.item.agentKey, decision });
  }
}
