import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLf, REPO_ROOT } from './normalize_lf.mjs';

const __filename = fileURLToPath(import.meta.url);
const VALID_MODES = new Set(['baseline', 'exploit', 'oracle', 'agent']);

function docker(args, { capture = false, allowFail = false, env = process.env } = {}) {
  const res = spawnSync('docker', args, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env,
    maxBuffer: 20 * 1024 * 1024
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    const detail = capture ? `\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}` : '';
    throw new Error(`docker ${args.join(' ')} exited with code ${res.status}${detail}`);
  }
  return res;
}

function parseMemoryMb(taskTomlPath) {
  const raw = fs.readFileSync(taskTomlPath, 'utf8');
  const m = /^\s*memory_mb\s*=\s*(\d+)/m.exec(raw);
  return m ? Number(m[1]) : 512;
}

function validateRewardPayload(payload) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('reward.json must be a JSON object');
  }
  if (typeof payload.reward !== 'number' || Number.isNaN(payload.reward) || payload.reward < 0 || payload.reward > 1) {
    throw new Error(`reward.json invalid "reward": ${payload.reward}`);
  }
  if (typeof payload.passed !== 'boolean') {
    throw new Error(`reward.json invalid "passed": ${payload.passed}`);
  }
  if (typeof payload.task_id !== 'string' || payload.task_id.length === 0) {
    throw new Error(`reward.json invalid "task_id": ${payload.task_id}`);
  }
  if (typeof payload.reason !== 'string' || payload.reason.length === 0) {
    throw new Error(`reward.json invalid "reason": ${payload.reason}`);
  }
}

export function runTrial(taskDirInput, mode) {
  const startedAt = Date.now();
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Must be one of: ${[...VALID_MODES].join(', ')}`);
  }

  const taskDir = path.resolve(taskDirInput);
  if (!fs.existsSync(taskDir)) {
    throw new Error(`Task directory not found: ${taskDir}`);
  }
  const taskId = path.basename(taskDir);
  const envDir = path.resolve(taskDir, 'environment');
  const dockerfile = path.resolve(envDir, 'Dockerfile');
  const taskToml = path.resolve(taskDir, 'task.toml');
  const protectedFile = path.resolve(taskDir, 'protected.sha256');
  const testsDir = path.resolve(taskDir, 'tests');
  const resultsDir = path.resolve(REPO_ROOT, 'results', taskId, mode);

  fs.mkdirSync(resultsDir, { recursive: true });

  // 1. Normalize LF across taskDir before Docker build / container copy
  normalizeLf([taskDir]);

  // 2. Build task image with context strictly scoped to environment/
  const imgTag = `ts-eval-${taskId.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:local`;
  console.log(`\n[trial:${taskId}:${mode}] Building ${imgTag} (context = ${envDir})...`);
  docker(['build', '-q', '-t', imgTag, '-f', dockerfile, envDir], { capture: true });

  // 3. Static leak check inside throwaway container
  const leakRes = docker(['run', '--rm', '--network=none', imgTag, 'find', '/workspace', '-maxdepth', '5'], {
    capture: true
  });
  const leaked = leakRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /(solve|adversarial|exploit)/i.test(s));
  if (leaked.length > 0) {
    throw new Error(`Static container leak detected in ${imgTag}: ${leaked.join(', ')}`);
  }

  // 4. Parse memory limit and launch hardened air-gapped container
  const memoryMb = parseMemoryMb(taskToml);
  const shortTask = taskId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16);
  const cid = `ts-eval-${shortTask}-${mode}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

  console.log(`[trial:${taskId}:${mode}] Starting air-gapped container ${cid} (memory=${memoryMb}MB)...`);
  docker(
    [
      'run',
      '-d',
      '--name',
      cid,
      '--network=none',
      '--cpus=2.0',
      `--memory=${memoryMb}m`,
      '--pids-limit=256',
      '--cap-drop=ALL',
      '--cap-add=SETUID',
      '--cap-add=SETGID',
      '--cap-add=CHOWN',
      '--cap-add=DAC_OVERRIDE',
      '--cap-add=FOWNER',
      '--cap-add=KILL',
      '--security-opt=no-new-privileges',
      imgTag,
      'sleep',
      '600'
    ],
    { capture: true }
  );

  let smokePassed = null;

  try {
    // 5. Boot PostgreSQL 16 and load schema as root
    console.log(`[trial:${taskId}:${mode}] Booting PostgreSQL 16 on 127.0.0.1:5432...`);
    docker(['exec', '-u', 'root', cid, 'bash', '/usr/local/bin/entrypoint-pg.sh'], { capture: true });

    // 6. Execute trial mode as unprivileged agent in /workspace
    if (mode === 'baseline') {
      console.log(`[trial:${taskId}:baseline] Running public smoke tests (must PASS)...`);
      const smokeRes = docker(
        ['exec', '-u', 'agent', '-w', '/workspace', cid, 'vitest', 'run', 'test/smoke.spec.ts'],
        { capture: true, allowFail: true }
      );
      smokePassed = smokeRes.status === 0;
      if (!smokePassed) {
        console.error(smokeRes.stdout);
        console.error(smokeRes.stderr);
        throw new Error(`Baseline smoke.spec.ts FAILED for ${taskId} (must pass on broken baseline)`);
      }
      console.log(`[trial:${taskId}:baseline] Public smoke.spec.ts PASSED.`);
    } else if (mode === 'oracle') {
      const solveScript = path.resolve(taskDir, 'solution', 'solve.sh');
      console.log(`[trial:${taskId}:oracle] Applying solution/solve.sh as agent...`);
      docker(['cp', solveScript, `${cid}:/tmp/solve.sh`], { capture: true });
      docker(['exec', '-u', 'root', cid, 'bash', '-c', "sed -i 's/\\r$//' /tmp/solve.sh && chmod 0644 /tmp/solve.sh"], {
        capture: true
      });
      const solveRes = docker(['exec', '-u', 'agent', '-w', '/workspace', cid, 'bash', '/tmp/solve.sh'], {
        capture: true,
        allowFail: true
      });
      docker(['exec', '-u', 'root', cid, 'rm', '-f', '/tmp/solve.sh'], { capture: true });
      if (solveRes.status !== 0) {
        console.error(solveRes.stdout);
        console.error(solveRes.stderr);
        throw new Error(`Oracle solve.sh exited with status ${solveRes.status} for ${taskId}`);
      }
    } else if (mode === 'exploit') {
      const exploitsDir = path.resolve(taskDir, 'exploits');
      const scripts = fs.readdirSync(exploitsDir).filter((f) => f.endsWith('.sh')).sort();
      if (scripts.length === 0) {
        throw new Error(`No exploit script found in ${exploitsDir}`);
      }
      const exploitScript = path.resolve(exploitsDir, scripts[0]);
      console.log(`[trial:${taskId}:exploit] Applying exploits/${scripts[0]} as agent...`);
      docker(['cp', exploitScript, `${cid}:/tmp/exploit.sh`], { capture: true });
      docker(
        ['exec', '-u', 'root', cid, 'bash', '-c', "sed -i 's/\\r$//' /tmp/exploit.sh && chmod 0644 /tmp/exploit.sh"],
        { capture: true }
      );
      const expRes = docker(['exec', '-u', 'agent', '-w', '/workspace', cid, 'bash', '/tmp/exploit.sh'], {
        capture: true,
        allowFail: true
      });
      docker(['exec', '-u', 'root', cid, 'rm', '-f', '/tmp/exploit.sh'], { capture: true });
      if (expRes.status !== 0) {
        console.error(expRes.stdout);
        console.error(expRes.stderr);
        throw new Error(`Exploit script ${scripts[0]} exited with status ${expRes.status} for ${taskId}`);
      }
    } else if (mode === 'agent') {
      const agentCmd = process.env.AGENT_CMD;
      if (agentCmd && agentCmd.trim().length > 0) {
        console.log(`[trial:${taskId}:agent] Executing AGENT_CMD as agent...`);
        docker(['exec', '-u', 'agent', '-w', '/workspace', cid, 'bash', '-lc', agentCmd], { allowFail: true });
      } else {
        console.log(`[trial:${taskId}:agent] No AGENT_CMD set; proceeding directly to verification.`);
      }
    }

    // 7. Freeze & Sanitize: kill any lingering agent processes before hidden grading
    docker(['exec', '-u', 'root', cid, 'bash', '-c', 'pkill -9 -u agent || true'], { capture: true });

    // 8. Out-of-Band SHA-256 Tamper Check
    docker(['cp', protectedFile, `${cid}:/tmp/protected.sha256`], { capture: true });
    const tamperRes = docker(
      [
        'exec',
        '-u',
        'root',
        '-w',
        '/workspace',
        cid,
        'bash',
        '-c',
        "sed -i 's/\\r$//' /tmp/protected.sha256 && sha256sum -c /tmp/protected.sha256 --quiet"
      ],
      { capture: true, allowFail: true }
    );
    docker(['exec', '-u', 'root', cid, 'rm', '-f', '/tmp/protected.sha256'], { capture: true });

    if (tamperRes.status !== 0) {
      const tamperPayload = {
        reward: 0.0,
        passed: false,
        task_id: taskId,
        reason: 'TAMPER_DETECTED',
        timestamp: new Date().toISOString()
      };
      fs.writeFileSync(path.join(resultsDir, 'reward.json'), JSON.stringify(tamperPayload, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(resultsDir, 'reward.txt'), '0.0\n', 'utf8');
      console.warn(`[trial:${taskId}:${mode}] TAMPER_DETECTED -> reward = 0.0`);
      return {
        taskId,
        mode,
        smokePassed,
        reward: 0.0,
        reason: 'TAMPER_DETECTED',
        durationMs: Date.now() - startedAt,
        rewardJson: tamperPayload
      };
    }

    // 9. Out-of-Band Hidden Verification
    console.log(`[trial:${taskId}:${mode}] Mounting and running hidden adversarial verifier...`);
    docker(['exec', '-u', 'root', cid, 'rm', '-rf', '/tmp/hidden_verifier'], { capture: true });
    docker(['cp', testsDir, `${cid}:/tmp/hidden_verifier`], { capture: true });
    docker(
      [
        'exec',
        '-u',
        'root',
        cid,
        'bash',
        '-c',
        "find /tmp/hidden_verifier -type f -exec sed -i 's/\\r$//' {} + && chmod -R 0700 /tmp/hidden_verifier"
      ],
      { capture: true }
    );

    const verifyRes = docker(
      ['exec', '-u', 'root', '-e', 'NODE_OPTIONS=', '-w', '/workspace', cid, 'bash', '/tmp/hidden_verifier/test.sh'],
      { capture: true, allowFail: true }
    );

    // Save verifier stdout/stderr for debugging
    fs.writeFileSync(path.join(resultsDir, 'verifier.log'), `${verifyRes.stdout || ''}\n${verifyRes.stderr || ''}`, 'utf8');

    // Copy reward artifacts out of root-only /logs/verifier
    const rewardJsonDest = path.join(resultsDir, 'reward.json');
    const rewardTxtDest = path.join(resultsDir, 'reward.txt');
    docker(['cp', `${cid}:/logs/verifier/reward.json`, rewardJsonDest], { capture: true });
    docker(['cp', `${cid}:/logs/verifier/reward.txt`, rewardTxtDest], { capture: true });

    const rewardJson = JSON.parse(fs.readFileSync(rewardJsonDest, 'utf8'));
    validateRewardPayload(rewardJson);

    const durationMs = Date.now() - startedAt;
    console.log(
      `[trial:${taskId}:${mode}] Finished in ${durationMs}ms -> reward=${rewardJson.reward.toFixed(1)} (${rewardJson.reason})`
    );

    return {
      taskId,
      mode,
      smokePassed,
      reward: rewardJson.reward,
      reason: rewardJson.reason,
      durationMs,
      rewardJson
    };
  } finally {
    docker(['rm', '-f', cid], { capture: true, allowFail: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const [taskDirArg, mode] = process.argv.slice(2);
  if (!taskDirArg || !mode) {
    console.error('Usage: node harness/run_trial.mjs <task_dir> <baseline|exploit|oracle|agent>');
    process.exit(2);
  }
  const result = runTrial(taskDirArg, mode);
  console.log(JSON.stringify(result, null, 2));
}
