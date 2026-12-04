import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const releaseDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export function releaseRuntime() {
  const target = JSON.parse(readFileSync(join(releaseDirectory, 'target.json'), 'utf8'));
  const current = process.platform + '-' + process.arch;
  const platforms = Array.isArray(target.platforms) ? target.platforms : [target.platform];
  if (!platforms.includes(current)) throw new Error('This Claude plugin package targets ' + platforms.join(', ') + '.');
  const lock = readFileSync(join(releaseDirectory, 'package-lock.json'));
  const dependencyKey = sha256(lock);
  const parent = join(homedir(), '.cache', 'desirecore', 'claude-subscription');
  return { parent, directory:join(parent, current + '-' + dependencyKey), dependencyKey };
}
