// Loaded first by `npm test`: every temporary folder the tests make goes in one folder, which is
// removed when they are done. (A full run makes hundreds, and nothing else cleans them up.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.ENTWINE_TEST_TMP) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'entwine-tests-'));
  for (const name of ['ENTWINE_TEST_TMP', 'TEMP', 'TMP', 'TMPDIR']) process.env[name] = dir; // the test processes inherit these
  process.env.ENTWINE_GROK_BIN = path.join(dir, 'no-grok'); // never the Grok Build, or the sign-in, of whoever runs the tests
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* something still holds a file: leave it */ } });
  process.on('SIGINT', () => process.exit(130));
}
