import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLf, REPO_ROOT } from './normalize_lf.mjs';

const __filename = fileURLToPath(import.meta.url);

export function buildBaseImage() {
  const dockerDir = path.resolve(REPO_ROOT, 'docker');
  const dockerfile = path.resolve(dockerDir, 'base.Dockerfile');

  console.log('[build-base] Normalizing LF in docker/...');
  normalizeLf([dockerDir]);

  console.log('[build-base] Building ts-eval-base:local...');
  const res = spawnSync(
    'docker',
    ['build', '-t', 'ts-eval-base:local', '-f', dockerfile, dockerDir],
    { stdio: 'inherit', cwd: REPO_ROOT }
  );

  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`docker build failed with exit code ${res.status}`);
  }
  console.log('[build-base] Built ts-eval-base:local successfully.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  buildBaseImage();
}
