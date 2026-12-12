import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTasks } from './lint_leaks.mjs';
import { runTrial } from './run_trial.mjs';

const __filename = fileURLToPath(import.meta.url);

const MODES = [
  { mode: 'baseline', expected: 0.0 },
  { mode: 'exploit', expected: 0.0 },
  { mode: 'oracle', expected: 1.0 }
];

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

export function verifyAll({ exitOnFail = true } = {}) {
  const tasks = discoverTasks();
  if (tasks.length === 0) {
    throw new Error('No tasks found under tasks/');
  }

  const rows = [];
  let allPassed = true;

  for (const taskDir of tasks) {
    for (const { mode, expected } of MODES) {
      let row;
      try {
        const res = runTrial(taskDir, mode);
        const smokeOk = mode === 'baseline' ? res.smokePassed === true : true;
        const rewardOk = Math.abs(res.reward - expected) < 1e-9;
        const ok = smokeOk && rewardOk;
        if (!ok) allPassed = false;
        row = {
          task: res.taskId,
          mode,
          smoke: mode === 'baseline' ? (res.smokePassed ? 'PASS' : 'FAIL') : '-',
          reward: res.reward.toFixed(1),
          expected: expected.toFixed(1),
          status: ok ? 'PASS' : 'FAIL',
          duration: `${(res.durationMs / 1000).toFixed(1)}s`,
          reason: res.reason
        };
      } catch (err) {
        allPassed = false;
        row = {
          task: path.basename(taskDir),
          mode,
          smoke: mode === 'baseline' ? 'ERR' : '-',
          reward: 'ERR',
          expected: expected.toFixed(1),
          status: 'FAIL',
          duration: '-',
          reason: err.message.slice(0, 48)
        };
      }
      rows.push(row);
    }
  }

  console.log('\n=========================================================================================================');
  console.log('ts-agent-eval-bench :: VERIFY-ALL SUMMARY (9 Container Trials)');
  console.log('=========================================================================================================');
  console.log(
    `${pad('TASK', 34)} | ${pad('MODE', 8)} | ${pad('SMOKE', 5)} | ${pad('REWARD', 6)} | ${pad('EXPECT', 6)} | ${pad('STATUS', 6)} | ${pad('TIME', 6)} | REASON`
  );
  console.log('-'.repeat(105));
  for (const r of rows) {
    console.log(
      `${pad(r.task, 34)} | ${pad(r.mode, 8)} | ${pad(r.smoke, 5)} | ${pad(r.reward, 6)} | ${pad(r.expected, 6)} | ${pad(r.status, 6)} | ${pad(r.duration, 6)} | ${r.reason}`
    );
  }
  console.log('=========================================================================================================');

  if (!allPassed) {
    console.error('[verify-all] FAILED: One or more trials did not match expected outcomes.');
    if (exitOnFail) {
      process.exit(1);
    }
    return rows;
  }

  console.log('[verify-all] SUCCESS: All 9 container trials matched expected outcomes (baseline=0.0+smoke, exploit=0.0, oracle=1.0).');
  return rows;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  verifyAll();
}
