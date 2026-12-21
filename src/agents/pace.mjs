// Notices an agent going in circles. There is no step limit on useful work: a run pauses for the
// user when it makes the same call with the same result over and over while changing nothing, or
// after very many steps. The spending cap is the other guard.
import crypto from 'node:crypto';

export const SAME_CALLS = 4;
export const MAX_STEPS = 200;
export const CONTINUE = 'Continue the task from where you stopped. If you were repeating yourself, try a different approach, or say what is blocking you.';

export class Pace {
  #seen = new Map();
  #steps = 0;

  constructor({ same = SAME_CALLS, maxSteps = MAX_STEPS } = {}) { Object.assign(this, { same, maxSteps }); }

  /** One finished call. `changed`: it edited a file, so repeating an earlier call is fair. Returns why to pause, or null. */
  step({ name, input, text, changed = false }) {
    this.#steps++;
    if (changed) this.#seen.clear();
    const key = crypto.createHash('sha256').update(JSON.stringify([name, input, text])).digest('hex');
    const n = (this.#seen.get(key) ?? 0) + 1;
    this.#seen.set(key, n);
    if (n >= this.same) return `it made the same ${name} call ${n} times with the same result`;
    if (this.#steps >= this.maxSteps) return `it has taken ${this.#steps} steps on this task`;
    return null;
  }
}
