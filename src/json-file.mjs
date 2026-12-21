// Small JSON files the app owns (settings, the project list, an undo manifest).
import fs from 'node:fs';
import path from 'node:path';

/** The parsed file. A byte order mark, which Notepad adds, is not part of the JSON. Throws as readFileSync and JSON.parse do. */
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

/** Write all of it or nothing: a crash or a full disk midway leaves the old file as it was. */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.tmp`;
  fs.writeFileSync(part, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(part, file);
}
