// The CHANGELOG section of one version, for its release page: node scripts/release-notes.mjs 0.2.0-beta.2
import fs from 'node:fs';

const version = process.argv[2] ?? '';
const sections = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split(/^## /m).slice(1);
const mine = sections.find((s) => s.split('\n')[0].trim() === version);
if (!mine) { console.error(`CHANGELOG.md has no section for ${version || 'an empty version'}`); process.exit(1); }
console.log(mine.split('\n').slice(1).join('\n').trim());
