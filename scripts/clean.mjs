// Removes build output directories: node scripts/clean.mjs dist [other ...]. No dependencies.
import { rmSync } from 'node:fs';
for (const dir of process.argv.slice(2)) rmSync(dir, { recursive: true, force: true });
