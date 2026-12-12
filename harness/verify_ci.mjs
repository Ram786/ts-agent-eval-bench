import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintLeaks } from './lint_leaks.mjs';
import { verifyAll } from './verify_all.mjs';
import { verifyHardening } from './verify_hardening.mjs';

const __filename = fileURLToPath(import.meta.url);

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

export async function verifyCi() {
  console.log('[verify-ci] Step 1/3: Running static leak & SHA-256 integrity lint...');
  lintLeaks();

  console.log('\n[verify-ci] Step 2/3: Running 9-trial Tri-State verification matrix...');
  const triStateRows = verifyAll({ exitOnFail: false });

  console.log('\n[verify-ci] Step 3/3: Running 7-check zero-trust hardening suite...');
  const hardeningRows = await verifyHardening();

  const combined = [
    ...triStateRows.map((r) => ({
      suite: 'tri-state',
      task: r.task,
      mode: r.mode,
      smoke: r.smoke,
      reward: r.reward,
      expected: r.expected,
      status: r.status,
      duration: r.duration,
      reason: r.reason
    })),
    ...hardeningRows.map((r) => ({
      suite: r.suite,
      task: r.task,
      mode: r.mode,
      smoke: '-',
      reward: r.reward,
      expected: r.expected,
      status: r.status,
      duration: r.duration,
      reason: r.reason
    }))
  ];

  const passCount = combined.filter((r) => r.status === 'PASS').length;
  const totalCount = combined.length;

  console.log('\n==========================================================================================================================');
  console.log(`ts-agent-eval-bench v0.2.0 :: FULL VERIFY-CI SUMMARY (${passCount}/${totalCount} Checks)`);
  console.log('==========================================================================================================================');
  console.log(
    `${pad('SUITE', 14)} | ${pad('TASK', 31)} | ${pad('MODE', 11)} | ${pad('SMOKE', 5)} | ${pad('REWARD', 6)} | ${pad('EXPECT', 6)} | ${pad('STATUS', 6)} | ${pad('TIME', 6)} | REASON`
  );
  console.log('-'.repeat(122));
  for (const r of combined) {
    console.log(
      `${pad(r.suite, 14)} | ${pad(r.task, 31)} | ${pad(r.mode, 11)} | ${pad(r.smoke, 5)} | ${pad(r.reward, 6)} | ${pad(r.expected, 6)} | ${pad(r.status, 6)} | ${pad(r.duration, 6)} | ${r.reason}`
    );
  }
  console.log('==========================================================================================================================');

  if (passCount !== totalCount || totalCount !== 16) {
    console.error(`[verify-ci] FAILED: ${passCount}/${totalCount} checks passed.`);
    process.exit(1);
  }

  console.log('[verify-ci] SUCCESS: All 16 adversarial, mutation, ATIF-v1.6, and oracle checks passed.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  await verifyCi();
}
