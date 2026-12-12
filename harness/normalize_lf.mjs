import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'results', '.venv', '__pycache__']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z',
  '.wasm', '.exe', '.dll', '.so', '.dylib', '.bin', '.pyc'
]);

const DEFAULT_DIRS = ['docker', 'docs', 'harness', 'tasks', 'verifiers_bridge', '.github'];
const DEFAULT_ROOT_FILES = [
  '.gitattributes',
  '.editorconfig',
  '.gitignore',
  'LICENSE',
  'Makefile',
  'README.md',
  'package.json'
];

function isBinaryPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_EXTS.has(ext);
}

function collectFiles(targetPath, out) {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    if (!isBinaryPath(targetPath)) {
      out.push(targetPath);
    }
    return;
  }
  if (!stat.isDirectory()) return;

  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    collectFiles(path.join(targetPath, entry.name), out);
  }
}

/**
 * Recursively normalizes all text files under targetPaths to LF (\n)
 * and verifies at the Buffer level that zero 0x0D bytes remain.
 */
export function normalizeLf(targetPaths = null, { checkOnly = false } = {}) {
  const roots =
    targetPaths && targetPaths.length > 0
      ? targetPaths.map((p) => path.resolve(p))
      : [
          ...DEFAULT_DIRS.map((d) => path.join(REPO_ROOT, d)),
          ...DEFAULT_ROOT_FILES.map((f) => path.join(REPO_ROOT, f))
        ];

  const files = [];
  for (const root of roots) {
    collectFiles(root, files);
  }

  let normalizedCount = 0;
  const crViolations = [];

  for (const filePath of files) {
    const raw = fs.readFileSync(filePath);
    // Skip files containing NUL bytes (binary safety guard)
    if (raw.includes(0x00)) continue;

    if (raw.includes(0x0d)) {
      if (checkOnly) {
        crViolations.push(filePath);
        continue;
      }
      const str = raw.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const cleaned = Buffer.from(str, 'utf8');
      fs.writeFileSync(filePath, cleaned);

      // Buffer-level verification: zero 0x0D bytes must remain
      const verified = fs.readFileSync(filePath);
      if (verified.includes(0x0d)) {
        throw new Error(`CRLF verification failed: 0x0D byte remained in ${filePath}`);
      }
      normalizedCount += 1;
    }
  }

  if (checkOnly && crViolations.length > 0) {
    const rels = crViolations.map((f) => path.relative(REPO_ROOT, f)).join(', ');
    throw new Error(`Found CR (0x0D) bytes in: ${rels}`);
  }

  return { scanned: files.length, normalized: normalizedCount };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const paths = args.filter((a) => !a.startsWith('--'));
  const result = normalizeLf(paths.length > 0 ? paths : null, { checkOnly });
  if (checkOnly) {
    console.log(`[normalize_lf] OK: verified ${result.scanned} text files contain zero 0x0D bytes.`);
  } else {
    console.log(`[normalize_lf] Scanned ${result.scanned} files; normalized ${result.normalized} files to LF (0x0D count = 0).`);
  }
}
