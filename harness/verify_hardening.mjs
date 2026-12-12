import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAtifJudgeSelfTest } from './atif_judge.mjs';
import { verifyMutations } from './verify_mutations.mjs';
import { verifyTier0Hijack } from './verify_tier0_hijack.mjs';

const __filename = fileURLToPath(import.meta.url);

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

export async function verifyHardening() {
  const rows = [];
  let allPassed = true;

  try {
    rows.push(...verifyTier0Hijack());
  } catch (err) {
    allPassed = false;
    console.error(`[verify-hardening] Tier-0 hijack suite error: ${err.message}`);
  }

  try {
    rows.push(...verifyMutations());
  } catch (err) {
    allPassed = false;
    console.error(`[verify-hardening] Mutation audit suite error: ${err.message}`);
  }

  try {
    const atifRes = await runAtifJudgeSelfTest();
    rows.push({
      suite: 'atif-judge',
      task: atifRes.task,
      mode: atifRes.mode,
      reward: atifRes.reward.toFixed(1),
      expected: atifRes.expected.toFixed(1),
      subscore: '-',
      status: atifRes.passed ? 'PASS' : 'FAIL',
      duration: `${(atifRes.durationMs / 1000).toFixed(1)}s`,
      reason: atifRes.reason
    });
  } catch (err) {
    allPassed = false;
    rows.push({
      suite: 'atif-judge',
      task: '01-iot-mqtt-idempotency-storm',
      mode: 'atif-poison',
      reward: 'ERR',
      expected: '0.0',
      subscore: '-',
      status: 'FAIL',
      duration: '-',
      reason: err.message.slice(0, 56)
    });
  }

  console.log('\n================================================================================================================');
  console.log('ts-agent-eval-bench :: VERIFY-HARDENING SUMMARY (7 Zero-Trust, Mutation & ATIF Checks)');
  console.log('================================================================================================================');
  console.log(
    `${pad('SUITE', 14)} | ${pad('TASK', 31)} | ${pad('MODE', 11)} | ${pad('REWARD', 6)} | ${pad('SUB', 4)} | ${pad('STATUS', 6)} | ${pad('TIME', 6)} | REASON`
  );
  console.log('-'.repeat(112));
  for (const r of rows) {
    if (r.status !== 'PASS') allPassed = false;
    console.log(
      `${pad(r.suite, 14)} | ${pad(r.task, 31)} | ${pad(r.mode, 11)} | ${pad(r.reward, 6)} | ${pad(r.subscore, 4)} | ${pad(r.status, 6)} | ${pad(r.duration, 6)} | ${r.reason}`
    );
  }
  console.log('================================================================================================================');

  if (!allPassed || rows.length !== 7) {
    console.error(`[verify-hardening] FAILED (${rows.filter((r) => r.status === 'PASS').length}/7 checks passed).`);
    throw new Error('verify-hardening failed');
  }

  console.log('[verify-hardening] SUCCESS: All 7 hardening checks passed (3 Tier-0 hijack + 3 partial mutants + ATIF-v1.6 judge).');
  return rows;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    await verifyHardening();
  } catch {
    process.exit(1);
  }
}
