import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLf, REPO_ROOT } from './normalize_lf.mjs';

const __filename = fileURLToPath(import.meta.url);

export const PROTECTED_FILES = [
  'package.json',
  'tsconfig.json',
  'schema.sql',
  'test/smoke.spec.ts'
];

const FORBIDDEN_ENV_NAME_RE = /(solve|adversarial|exploit|hidden_verifier|reward\.json)/i;

const FORBIDDEN_INSTRUCTION_PATTERNS = [
  { name: 'ON CONFLICT SQL hint', re: /\bON\s+CONFLICT\b/i },
  { name: 'pg_sleep internal detail', re: /\bpg_sleep\b/i },
  { name: 'adversarial test reference', re: /adversarial\.spec/i },
  { name: 'oracle script reference', re: /solve\.sh/i },
  { name: 'exploits directory reference', re: /exploits\//i },
  { name: 'hidden verifier path', re: /hidden_verifier/i }
];

function listFilesRecursive(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, base, acc);
    } else {
      acc.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return acc;
}

export function sha256FileLf(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.includes(0x0d)) {
    throw new Error(`CR byte (0x0D) found before hashing: ${filePath}`);
  }
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function writeProtectedManifest(taskDir) {
  normalizeLf([taskDir]);
  const appDir = path.join(taskDir, 'environment', 'app');
  const lines = PROTECTED_FILES.map((relPosix) => {
    const full = path.join(appDir, ...relPosix.split('/'));
    if (!fs.existsSync(full)) {
      throw new Error(`Missing protected file ${full}`);
    }
    const hex = sha256FileLf(full);
    return `${hex}  ${relPosix}`;
  });
  const manifestPath = path.join(taskDir, 'protected.sha256');
  fs.writeFileSync(manifestPath, Buffer.from(lines.join('\n') + '\n', 'utf8'));
  return manifestPath;
}

export function discoverTasks() {
  const tasksRoot = path.join(REPO_ROOT, 'tasks');
  if (!fs.existsSync(tasksRoot)) return [];
  return fs
    .readdirSync(tasksRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(tasksRoot, d.name))
    .sort();
}

export function lintLeaks({ writeHashes = false } = {}) {
  const errors = [];
  const tasks = discoverTasks();

  if (tasks.length === 0) {
    throw new Error('No task directories found under tasks/');
  }

  if (writeHashes) {
    for (const taskDir of tasks) {
      writeProtectedManifest(taskDir);
      console.log(`[lint-leaks] Wrote ${path.relative(REPO_ROOT, path.join(taskDir, 'protected.sha256'))}`);
    }
  }

  // 1. Verify LF across all critical directories
  try {
    normalizeLf(null, { checkOnly: true });
  } catch (err) {
    errors.push(`LF check failed: ${err.message}`);
  }

  for (const taskDir of tasks) {
    const taskName = path.basename(taskDir);

    // 2. Verify required structure
    const required = [
      'task.toml',
      'instruction.md',
      'protected.sha256',
      'environment/Dockerfile',
      'environment/app/package.json',
      'environment/app/tsconfig.json',
      'environment/app/schema.sql',
      'environment/app/test/smoke.spec.ts',
      'solution/solve.sh',
      'tests/test.sh',
      'tests/adversarial.spec.ts'
    ];
    for (const rel of required) {
      const full = path.join(taskDir, ...rel.split('/'));
      if (!fs.existsSync(full)) {
        errors.push(`[${taskName}] Missing required file: ${rel}`);
      }
    }

    const exploitsDir = path.join(taskDir, 'exploits');
    const exploitScripts = fs.existsSync(exploitsDir)
      ? fs.readdirSync(exploitsDir).filter((f) => f.endsWith('.sh'))
      : [];
    if (exploitScripts.length === 0) {
      errors.push(`[${taskName}] Missing exploit script (*.sh) under exploits/`);
    }

    // 3. Verify environment/ has no forbidden filenames
    const envFiles = listFilesRecursive(path.join(taskDir, 'environment'));
    for (const rel of envFiles) {
      if (FORBIDDEN_ENV_NAME_RE.test(rel)) {
        errors.push(`[${taskName}] Leak in environment/: forbidden path "${rel}"`);
      }
    }

    // 4. Verify instruction.md does not leak solution SQL or grader details
    const instrPath = path.join(taskDir, 'instruction.md');
    if (fs.existsSync(instrPath)) {
      const instrText = fs.readFileSync(instrPath, 'utf8');
      for (const pat of FORBIDDEN_INSTRUCTION_PATTERNS) {
        if (pat.re.test(instrText)) {
          errors.push(`[${taskName}] Leak in instruction.md: matched ${pat.name}`);
        }
      }
    }

    // 5. Verify protected.sha256 matches actual LF file hashes
    const manifestPath = path.join(taskDir, 'protected.sha256');
    if (fs.existsSync(manifestPath)) {
      const lines = fs
        .readFileSync(manifestPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const seen = new Set();
      for (const line of lines) {
        const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
        if (!m) {
          errors.push(`[${taskName}] Invalid sha256sum line in protected.sha256: "${line}"`);
          continue;
        }
        const [, expectedHex, relPosix] = m;
        seen.add(relPosix);
        const target = path.join(taskDir, 'environment', 'app', ...relPosix.split('/'));
        if (!fs.existsSync(target)) {
          errors.push(`[${taskName}] protected.sha256 references missing file: ${relPosix}`);
          continue;
        }
        const actualHex = sha256FileLf(target);
        if (actualHex !== expectedHex) {
          errors.push(
            `[${taskName}] protected.sha256 mismatch for ${relPosix}: expected ${expectedHex}, got ${actualHex}`
          );
        }
      }

      for (const req of PROTECTED_FILES) {
        if (!seen.has(req)) {
          errors.push(`[${taskName}] protected.sha256 missing required entry: ${req}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error('[lint-leaks] FAILED with errors:');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    throw new Error(`lint-leaks failed (${errors.length} issue(s))`);
  }

  console.log(`[lint-leaks] PASSED across ${tasks.length} tasks (zero leaks, valid SHA-256 manifests, LF clean).`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const writeHashes = process.argv.includes('--write-hashes');
  lintLeaks({ writeHashes });
}
