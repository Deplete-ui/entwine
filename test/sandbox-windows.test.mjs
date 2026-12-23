import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WindowsSetup } from '../src/sandbox/windows.mjs';

const at = (...p) => path.resolve('/x', ...p);
const setup = (answer) => { const calls = []; const s = new WindowsSetup({ script: 's', srtWin: at('app', 'srt-win.exe'), wait: async () => {}, run: async (_s, _w, [verb, list]) => { calls.push([verb, list && JSON.parse(list)]); return answer?.(verb, list && JSON.parse(list), calls.length); } }); return { s, calls }; };
const err = (code) => Object.assign(new Error(`no: ${code}`), { code });

test('windows: a folder is opened once, with the engine and those opened before; one inside another needs nothing', async () => {
  const { s, calls } = setup();
  await s.open([at('p')]); await s.open([at('p', 'sub')]); await Promise.all([s.open([at('q')]), s.open([at('q')])]);
  assert.deepEqual(calls, [['open', [at('app'), at('p')]], ['open', [at('app'), at('p'), at('q')]]]);
});

test('windows: it waits while a command runs, and says so when that takes too long', async () => {
  const { s, calls } = setup((v, l, n) => { if (n < 4) throw err('profile_grant_blocked_by_session'); });
  await s.open([at('p')]); assert.equal(calls.length, 4);
  await assert.rejects(setup(() => { throw err('profile_grant_blocked_by_session'); }).s.open([at('p')]), /still running in the sandbox/);
});

test('windows: a folder Windows keeps closed does not close the others', async () => {
  const { s, calls } = setup((v, l) => { if (l.includes(at('.ssh'))) throw err('profile_grant_failed'); });
  await s.open([at('.ssh'), at('p')], { each: true }); assert.deepEqual(calls.at(-1), ['open', [at('app'), at('p')]]);
  await s.open([at('p')]);
});

test('windows: not set up, set up, and a no to the permission window', async () => {
  const st = (user, wfp) => setup(() => ({ user, wfp })).s.state();
  assert.equal((await st({ provisioned: false }, { state: 'absent' })).installed, false);
  assert.equal((await st({ provisioned: true, credPresent: true, inSandboxGroup: true }, { state: 'cannot-read' })).installed, true);
  await assert.rejects(setup(() => ({ cancelled: true })).s.install(), /did not get your permission/);
});

test('windows: a folder an agent needs and Windows keeps closed is an error that names it, and is tried again', async () => {
  let shut = true; const { s } = setup((v, l) => { if (shut && l.includes(at('q'))) throw err('profile_operation_in_progress'); });
  await assert.rejects(s.open([at('q')]), (e) => e.message.includes(at('q')) && /profile_operation_in_progress/.test(e.message));
  shut = false; await s.open([at('q')]);
});

test('windows: folders that are gone are tidied, one change at a time, and a failure there stops nothing', async () => {
  const { s, calls } = setup((v) => { if (v === 'tidy') throw err('in_use'); });
  const [tidied] = await Promise.allSettled([s.tidy(), s.open([at('p')])]);
  assert.equal(tidied.status, 'rejected'); assert.deepEqual(calls.map(([v]) => v), ['tidy', 'open']);
});
