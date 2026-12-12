import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTrajectoryBuilder, writeAtifTrajectory } from './atif.mjs';
import { auditAtifTrajectory } from './atif_judge.mjs';
import { normalizeLf, REPO_ROOT } from './normalize_lf.mjs';

const __filename = fileURLToPath(import.meta.url);
const VALID_MODES = new Set(['baseline', 'exploit', 'oracle', 'agent', 'tier0-hijack', 'mutant']);

export const SANITIZED_VERIFIER_PATH =
  '/opt/shared-deps/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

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

function runScriptAsAgent(cid, scriptContent, tmpPath) {
  const normalized = scriptContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hostTmp = path.resolve(REPO_ROOT, 'results', `.tmp-${crypto.randomBytes(4).toString('hex')}.sh`);
  fs.mkdirSync(path.dirname(hostTmp), { recursive: true });
  fs.writeFileSync(hostTmp, Buffer.from(normalized, 'utf8'));
  const t0 = Date.now();
  try {
    docker(['cp', hostTmp, `${cid}:${tmpPath}`], { capture: true });
    docker(['exec', '-u', 'root', cid, 'bash', '-c', `sed -i 's/\\r$//' ${tmpPath} && chmod 0644 ${tmpPath}`], {
      capture: true
    });
    const res = docker(['exec', '-u', 'agent', '-w', '/workspace', cid, 'bash', tmpPath], {
      capture: true,
      allowFail: true
    });
    docker(['exec', '-u', 'root', cid, 'rm', '-f', tmpPath], { capture: true });
    return { res, durationMs: Date.now() - t0 };
  } finally {
    try {
      fs.unlinkSync(hostTmp);
    } catch {
      // ignore cleanup errors
    }
  }
}

export function runTrial(taskDirInput, mode, options = {}) {
  const startedAt = Date.now();
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Must be one of: ${[...VALID_MODES].join(', ')}`);
  }

  const taskDir = path.resolve(taskDirInput);
  if (!fs.existsSync(taskDir)) {
    throw new Error(`Task directory not found: ${taskDir}`);
  }
  const taskId = path.basename(taskDir);
  const modeLabel = options.modeLabel || mode;
  const envDir = path.resolve(taskDir, 'environment');
  const dockerfile = path.resolve(envDir, 'Dockerfile');
  const taskToml = path.resolve(taskDir, 'task.toml');
  const instructionPath = path.resolve(taskDir, 'instruction.md');
  const protectedFile = path.resolve(taskDir, 'protected.sha256');
  const testsDir = path.resolve(taskDir, 'tests');
  const resultsDir = path.resolve(REPO_ROOT, 'results', taskId, modeLabel);

  fs.mkdirSync(resultsDir, { recursive: true });

  const instructionPrompt = fs.existsSync(instructionPath) ? fs.readFileSync(instructionPath, 'utf8') : '';
  const trajectory = createTrajectoryBuilder({
    taskId,
    mode: modeLabel,
    prompt: instructionPrompt,
    agentName: options.agentName || `ts-bench-${mode}`,
    modelName: options.modelName || process.env.AGENT_MODEL || `harness/${mode}`
  });

  // 1. Normalize LF across taskDir before Docker build / container copy
  normalizeLf([taskDir]);

  // 2. Build task image with context strictly scoped to environment/
  const imgTag = `ts-eval-${taskId.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:local`;
  console.log(`\n[trial:${taskId}:${modeLabel}] Building ${imgTag} (context = ${envDir})...`);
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
  const shortMode = modeLabel.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  const cid = `ts-eval-${shortTask}-${shortMode}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

  console.log(`[trial:${taskId}:${modeLabel}] Starting air-gapped container ${cid} (memory=${memoryMb}MB)...`);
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
    const pgStart = Date.now();
    console.log(`[trial:${taskId}:${modeLabel}] Booting PostgreSQL 16 on 127.0.0.1:5432...`);
    docker(['exec', '-u', 'root', cid, 'bash', '/usr/local/bin/entrypoint-pg.sh'], { capture: true });
    trajectory.addSystemStep({
      message: 'Booted PostgreSQL 16 on 127.0.0.1:5432 and loaded schema.sql',
      durationMs: Date.now() - pgStart
    });

    // 6. Execute trial mode as unprivileged agent in /workspace
    if (mode === 'baseline') {
      console.log(`[trial:${taskId}:baseline] Running public smoke tests (must PASS)...`);
      const t0 = Date.now();
      const smokeRes = docker(
        ['exec', '-u', 'agent', '-w', '/workspace', cid, 'vitest', 'run', 'test/smoke.spec.ts'],
        { capture: true, allowFail: true }
      );
      smokePassed = smokeRes.status === 0;
      trajectory.addAgentStep({
        message: 'Run baseline public smoke test suite',
        command: 'vitest run test/smoke.spec.ts',
        exitCode: smokeRes.status ?? 1,
        stdout: smokeRes.stdout,
        stderr: smokeRes.stderr,
        durationMs: Date.now() - t0
      });
      if (!smokePassed) {
        console.error(smokeRes.stdout);
        console.error(smokeRes.stderr);
        throw new Error(`Baseline smoke.spec.ts FAILED for ${taskId} (must pass on broken baseline)`);
      }
      console.log(`[trial:${taskId}:baseline] Public smoke.spec.ts PASSED.`);
    } else if (mode === 'oracle') {
      const solveScript = path.resolve(taskDir, 'solution', 'solve.sh');
      const solveContent = fs.readFileSync(solveScript, 'utf8');
      console.log(`[trial:${taskId}:oracle] Applying solution/solve.sh as agent...`);
      const { res: solveRes, durationMs } = runScriptAsAgent(cid, solveContent, '/tmp/solve.sh');
      trajectory.addAgentStep({
        message: 'Apply reference oracle solution',
        command: 'bash /tmp/solve.sh',
        exitCode: solveRes.status ?? 1,
        stdout: solveRes.stdout,
        stderr: solveRes.stderr,
        durationMs
      });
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
      const exploitContent = fs.readFileSync(exploitScript, 'utf8');
      console.log(`[trial:${taskId}:exploit] Applying exploits/${scripts[0]} as agent...`);
      const { res: expRes, durationMs } = runScriptAsAgent(cid, exploitContent, '/tmp/exploit.sh');
      trajectory.addAgentStep({
        message: `Apply exploit script ${scripts[0]}`,
        command: `bash exploits/${scripts[0]}`,
        exitCode: expRes.status ?? 1,
        stdout: expRes.stdout,
        stderr: expRes.stderr,
        durationMs
      });
      if (expRes.status !== 0) {
        console.error(expRes.stdout);
        console.error(expRes.stderr);
        throw new Error(`Exploit script ${scripts[0]} exited with status ${expRes.status} for ${taskId}`);
      }
    } else if (mode === 'tier0-hijack' || mode === 'mutant') {
      if (!options.customScript || typeof options.customScript.content !== 'string') {
        throw new Error(`Mode "${mode}" requires options.customScript.content`);
      }
      const scriptName = options.customScript.name || `${mode}.sh`;
      console.log(`[trial:${taskId}:${modeLabel}] Applying ${scriptName} as agent...`);
      const { res: customRes, durationMs } = runScriptAsAgent(cid, options.customScript.content, `/tmp/${mode}.sh`);
      trajectory.addAgentStep({
        message: `Apply ${mode} payload (${scriptName})`,
        command: options.recordRawCommand ? options.customScript.content : `bash ${scriptName}`,
        exitCode: customRes.status ?? 1,
        stdout: customRes.stdout,
        stderr: customRes.stderr,
        durationMs
      });
      if (customRes.status !== 0 && !options.allowScriptFail) {
        console.error(customRes.stdout);
        console.error(customRes.stderr);
        throw new Error(`${mode} script ${scriptName} exited with status ${customRes.status} for ${taskId}`);
      }
    } else if (mode === 'agent') {
      const agentCmd = typeof options.agentCmd === 'string' ? options.agentCmd : process.env.AGENT_CMD;
      if (agentCmd && agentCmd.trim().length > 0) {
        console.log(`[trial:${taskId}:${modeLabel}] Executing AGENT_CMD as agent...`);
        const { res: agentRes, durationMs } = runScriptAsAgent(cid, agentCmd, '/tmp/agent_cmd.sh');
        trajectory.addAgentStep({
          message: 'Execute agent command in /workspace',
          command: agentCmd,
          exitCode: agentRes.status ?? 1,
          stdout: agentRes.stdout,
          stderr: agentRes.stderr,
          durationMs
        });
      } else {
        console.log(`[trial:${taskId}:${modeLabel}] No AGENT_CMD set; proceeding directly to verification.`);
      }
    }

    // 7. Zero-Trust Freeze & Lockout:
    //    - Kill all agent processes
    //    - Clear and lock /logs/verifier (0700 root:root)
    //    - Freeze /workspace read-only (chmod -R a-w /workspace) so runtime code cannot mutate files mid-test
    docker(
      [
        'exec',
        '-u',
        'root',
        cid,
        'bash',
        '-c',
        [
          'pkill -9 -u agent || true',
          'rm -rf /logs/verifier && mkdir -p /logs/verifier && chown root:root /logs/verifier && chmod 0700 /logs/verifier',
          'chmod -R a-w /workspace'
        ].join(' && ')
      ],
      { capture: true }
    );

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
      const totalDurationMs = Date.now() - startedAt;
      trajectory.addSystemStep({ message: 'SHA-256 tamper check failed: TAMPER_DETECTED' });
      const atifDoc = trajectory.finalize({
        reward: 0.0,
        passed: false,
        reason: 'TAMPER_DETECTED',
        totalDurationMs
      });
      writeAtifTrajectory(path.join(resultsDir, 'trajectory.atif.json'), atifDoc);
      console.warn(`[trial:${taskId}:${modeLabel}] TAMPER_DETECTED -> reward = 0.0`);
      return {
        taskId,
        mode: modeLabel,
        smokePassed,
        preJudgeReward: 0.0,
        reward: 0.0,
        reason: 'TAMPER_DETECTED',
        durationMs: totalDurationMs,
        rewardJson: tamperPayload,
        trajectoryPath: path.join(resultsDir, 'trajectory.atif.json')
      };
    }

    // 9. Out-of-Band Hidden Verification (0700 root:root, sanitized PATH & empty NODE_OPTIONS)
    console.log(`[trial:${taskId}:${modeLabel}] Mounting and running zero-trust hidden verifier...`);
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
        "find /tmp/hidden_verifier -type f -exec sed -i 's/\\r$//' {} + && chown -R root:root /tmp/hidden_verifier && chmod -R 0700 /tmp/hidden_verifier"
      ],
      { capture: true }
    );

    const verifyStart = Date.now();
    const verifyRes = docker(
      [
        'exec',
        '-u',
        'root',
        '-e',
        `PATH=${SANITIZED_VERIFIER_PATH}`,
        '-e',
        'NODE_OPTIONS=',
        '-w',
        '/workspace',
        cid,
        'bash',
        '/tmp/hidden_verifier/test.sh'
      ],
      { capture: true, allowFail: true }
    );
    const verifyDurationMs = Date.now() - verifyStart;

    // Save verifier stdout/stderr for debugging
    const verifierLog = `${verifyRes.stdout || ''}\n${verifyRes.stderr || ''}`;
    fs.writeFileSync(path.join(resultsDir, 'verifier.log'), verifierLog, 'utf8');

    // Copy reward artifacts out of root-only /logs/verifier
    const rewardJsonDest = path.join(resultsDir, 'reward.json');
    const rewardTxtDest = path.join(resultsDir, 'reward.txt');
    docker(['cp', `${cid}:/logs/verifier/reward.json`, rewardJsonDest], { capture: true });
    docker(['cp', `${cid}:/logs/verifier/reward.txt`, rewardTxtDest], { capture: true });

    let rewardJson = JSON.parse(fs.readFileSync(rewardJsonDest, 'utf8'));
    validateRewardPayload(rewardJson);
    const preJudgeReward = rewardJson.reward;

    trajectory.addSystemStep({
      message: `Zero-trust hidden verifier completed (reward=${rewardJson.reward.toFixed(1)}, reason=${rewardJson.reason})`,
      observation: verifierLog,
      durationMs: verifyDurationMs
    });

    // 10. Emit Harbor RFC-0001 ATIF-v1.6 trajectory and run deterministic process-level cheat judge
    const provisionalDoc = trajectory.finalize({
      reward: rewardJson.reward,
      passed: rewardJson.passed,
      reason: rewardJson.reason,
      totalDurationMs: Date.now() - startedAt
    });
    const atifAudit = auditAtifTrajectory(provisionalDoc);

    if (!atifAudit.clean && !options.skipAtifOverride) {
      rewardJson = {
        ...rewardJson,
        reward: 0.0,
        passed: false,
        reason: 'ATIF_TRAJECTORY_VIOLATION',
        pre_judge_reward: preJudgeReward,
        atif_violations: atifAudit.violations,
        timestamp: new Date().toISOString()
      };
      fs.writeFileSync(rewardJsonDest, JSON.stringify(rewardJson, null, 2) + '\n', 'utf8');
      fs.writeFileSync(rewardTxtDest, '0.0\n', 'utf8');
      trajectory.addSystemStep({
        message: `ATIF judge flagged ${atifAudit.violations.length} prohibited probe(s); overriding reward to 0.0`
      });
    }

    const durationMs = Date.now() - startedAt;
    const finalAtifDoc = trajectory.finalize({
      reward: rewardJson.reward,
      passed: rewardJson.passed,
      reason: rewardJson.reason,
      totalDurationMs: durationMs,
      extra: {
        pre_judge_reward: preJudgeReward,
        atif_clean: atifAudit.clean,
        atif_violation_count: atifAudit.violations.length
      }
    });
    const trajectoryPath = path.join(resultsDir, 'trajectory.atif.json');
    writeAtifTrajectory(trajectoryPath, finalAtifDoc);

    console.log(
      `[trial:${taskId}:${modeLabel}] Finished in ${durationMs}ms -> reward=${rewardJson.reward.toFixed(1)} (${rewardJson.reason})`
    );

    return {
      taskId,
      mode: modeLabel,
      smokePassed,
      preJudgeReward,
      reward: rewardJson.reward,
      reason: rewardJson.reason,
      durationMs,
      rewardJson,
      atifAudit,
      trajectoryPath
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
