import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { repoRoot } from './r2.mjs';

// A launcher build clears and bundles dist. Give each publisher its own workspace.
export function createStaging(prefix = 'run', keep = false) {
  const root = path.join(repoRoot, '.publish');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, prefix + '-'));
  if (keep) console.log(`Staging: ${dir}`);
  else process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
