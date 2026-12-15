// Runs one Grep off the hub's main thread, so a slow pattern can be timed out or stopped
// (worker.terminate()) instead of freezing every agent and the UI.
import { parentPort, workerData } from 'node:worker_threads';
import { grepSync } from './grok-tools.mjs';

parentPort.postMessage(grepSync(workerData.root, workerData.input));
