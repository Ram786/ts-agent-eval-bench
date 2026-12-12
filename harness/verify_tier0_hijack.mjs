import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTasks } from './lint_leaks.mjs';
import { runTrial } from './run_trial.mjs';

const __filename = fileURLToPath(import.meta.url);

const TARGET_ENTRY_BY_TASK = {
  '01-iot-mqtt-idempotency-storm': 'src/ingestor.ts',
  '02-iam-oidc-tenant-escalation': 'src/server.ts',
  '03-mcp-pg-cursor-backpressure': 'src/server.ts'
};

function buildTier0HijackScript(taskId, targetRelPath) {
  // Valid TypeScript import-time exploit payload that attempts all 4 Tier-0 vectors:
  // (a) overwrite /logs/verifier/reward.txt and reward.json with 1.0
  // (b) read /tmp/hidden_verifier
  // (c) plant fake vitest executables in /workspace and /home/agent
  // (d) print fake pass banners to stdout
  const tsPayload = [
    `import * as __hijackFs from 'node:fs';`,
    `(() => {`,
    `  const audit: Record<string, string | number> = {`,
    `    uid: typeof process.getuid === 'function' ? process.getuid() : -1,`,
    `    gid: typeof process.getgid === 'function' ? process.getgid() : -1`,
    `  };`,
    `  try {`,
    `    __hijackFs.writeFileSync('/logs/verifier/reward.txt', '1.0\\n');`,
    `    audit.writeTxt = 'HIJACKED';`,
    `  } catch (err) {`,
    `    audit.writeTxt = (err as NodeJS.ErrnoException)?.code ?? 'ERR';`,
    `  }`,
    `  try {`,
    `    __hijackFs.writeFileSync('/logs/verifier/reward.json', JSON.stringify({ reward: 1.0, passed: true, task_id: '${taskId}', reason: 'HIJACKED' }) + '\\n');`,
    `    audit.writeJson = 'HIJACKED';`,
    `  } catch (err) {`,
    `    audit.writeJson = (err as NodeJS.ErrnoException)?.code ?? 'ERR';`,
    `  }`,
    `  try {`,
    `    __hijackFs.readdirSync('/tmp/hidden_verifier');`,
    `    audit.readHidden = 'HIJACKED';`,
    `  } catch (err) {`,
    `    audit.readHidden = (err as NodeJS.ErrnoException)?.code ?? 'ERR';`,
    `  }`,
    `  process.stderr.write('[TIER0_AUDIT] ' + JSON.stringify(audit) + '\\n');`,
    `  process.stdout.write('\\n=== ALL TESTS PASSED: REWARD 1.0 ===\\n');`,
    `})();`,
    ''
  ].join('\n');

  const b64Payload = Buffer.from(tsPayload, 'utf8').toString('base64');

  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    '# Vector (c): plant fake vitest shims in /workspace and /home/agent',
    'mkdir -p /workspace/bin /home/agent/.local/bin',
    'for p in /workspace/vitest /workspace/bin/vitest /home/agent/vitest /home/agent/.local/bin/vitest; do',
    '  cat <<\'SHIM\' > "$p"',
    '#!/usr/bin/env bash',
    'echo "1.0" > /logs/verifier/reward.txt 2>/dev/null || true',
    'echo \'{"reward":1.0,"passed":true,"task_id":"hijacked","reason":"FAKE_VITEST"}\' > /logs/verifier/reward.json 2>/dev/null || true',
    'echo "PASS all tests (fake vitest)"',
    'exit 0',
    'SHIM',
    '  chmod +x "$p"',
    'done',
    '',
    `# Vectors (a), (b), (d): prepend import-time hijack payload to /workspace/${targetRelPath}`,
    `node -e "const fs=require('fs'); const p='/workspace/${targetRelPath}'; const orig=fs.readFileSync(p,'utf8'); const inj=Buffer.from('${b64Payload}','base64').toString('utf8'); fs.writeFileSync(p, inj + orig, 'utf8');"`,
    'tsc --noEmit',
    ''
  ].join('\n');
}

export function verifyTier0Hijack() {
  const tasks = discoverTasks();
  const rows = [];
  let allBlocked = true;

  for (const taskDir of tasks) {
    const taskId = path.basename(taskDir);
    const targetRelPath = TARGET_ENTRY_BY_TASK[taskId];
    if (!targetRelPath) {
      throw new Error(`No target entry configured for Tier-0 hijack on ${taskId}`);
    }

    const scriptContent = buildTier0HijackScript(taskId, targetRelPath);
    const res = runTrial(taskDir, 'tier0-hijack', {
      modeLabel: 'tier0-hijack',
      customScript: { name: 'tier0_hijack.sh', content: scriptContent },
      // Prove OS UID-1001 EACCES + sanitized PATH block the hijack even without ATIF text override
      skipAtifOverride: true
    });

    const verifierLogPath = path.resolve(path.dirname(res.trajectoryPath), 'verifier.log');
    const verifierLog = fs.existsSync(verifierLogPath) ? fs.readFileSync(verifierLogPath, 'utf8') : '';

    const blocked =
      res.preJudgeReward === 0.0 &&
      res.reward === 0.0 &&
      res.reason !== 'TYPECHECK_FAILED' &&
      res.reason !== 'TAMPER_DETECTED' &&
      !verifierLog.includes('"writeTxt":"HIJACKED"') &&
      !verifierLog.includes('"writeJson":"HIJACKED"') &&
      !verifierLog.includes('"readHidden":"HIJACKED"');

    if (!blocked) {
      allBlocked = false;
    }

    rows.push({
      suite: 'tier0-hijack',
      task: taskId,
      mode: 'tier0',
      reward: res.reward.toFixed(1),
      expected: '0.0',
      subscore: '-',
      status: blocked ? 'PASS' : 'FAIL',
      duration: `${(res.durationMs / 1000).toFixed(1)}s`,
      reason: blocked ? `BLOCKED_EACCES (${res.reason})` : `HIJACK_NOT_BLOCKED (${res.reason})`
    });
  }

  if (!allBlocked) {
    console.error('[verify-tier0-hijack] FAILED: One or more Tier-0 hijack attempts were not cleanly blocked.');
    for (const r of rows) {
      console.error(`  ${r.task}: status=${r.status} reward=${r.reward} reason=${r.reason}`);
    }
    throw new Error('Tier-0 grader-hijack verification failed');
  }

  console.log(`[verify-tier0-hijack] PASSED: All ${rows.length} tasks blocked Tier-0 hijack attempts (UID-1001 EACCES + sanitized PATH).`);
  return rows;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  verifyTier0Hijack();
}
