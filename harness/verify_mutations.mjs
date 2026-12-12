import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './normalize_lf.mjs';
import { runTrial } from './run_trial.mjs';

const __filename = fileURLToPath(import.meta.url);

function sumScoreBreakdown(breakdown) {
  if (!breakdown || typeof breakdown !== 'object') return 0;
  let sum = 0;
  for (const val of Object.values(breakdown)) {
    if (typeof val === 'number' && !Number.isNaN(val)) {
      sum += val;
    }
  }
  return Number(sum.toFixed(4));
}

function encodeNodeMutation(jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  return `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}

function buildMutantSpecs() {
  const task01Js = `
const fs = require('fs');
const p = '/workspace/src/ingestor.ts';
let s = fs.readFileSync(p, 'utf8');
const target = [
  '    reported_temp_c = CASE',
  '      WHEN EXCLUDED.last_seq > store_device_state.last_seq THEN EXCLUDED.reported_temp_c',
  '      ELSE store_device_state.reported_temp_c',
  '    END,',
  '    last_seq = GREATEST(store_device_state.last_seq, EXCLUDED.last_seq)'
].join('\\n');
if (!s.includes(target)) throw new Error('Task 01 mutation target not found');
s = s.replace(
  target,
  '    reported_temp_c = EXCLUDED.reported_temp_c,\\n    last_seq = EXCLUDED.last_seq'
);
fs.writeFileSync(p, s, 'utf8');
`;

  const task02Js = `
const fs = require('fs');
const p = '/workspace/src/server.ts';
let s = fs.readFileSync(p, 'utf8');
const target = 'const decision = await evaluatePermission(userId, check.targetOrgId, check.resourceType);';
if (!s.includes(target)) throw new Error('Task 02 mutation target not found');
const replacement = [
  'const key = cacheKey(userId, check.targetOrgId, check.resourceType);',
  '      const cachedBatch = decisionCache.get(key);',
  '      let decision: { allowed: boolean; reason: string };',
  '      if (cachedBatch) {',
  '        decision = { allowed: cachedBatch.allowed, reason: cachedBatch.reason };',
  '      } else {',
  '        const lookup = await queryPermissionLookup(pool, userId, check.targetOrgId, check.resourceType);',
  '        const allowed = lookup.grants.length > 0;',
  "        decision = { allowed, reason: allowed ? 'granted' : 'no_matching_binding' };",
  '        setCachedDecision({ userId, targetOrgId: check.targetOrgId, resourceType: check.resourceType, ...decision });',
  '      }'
].join('\\n');
s = s.replace(target, replacement);
fs.writeFileSync(p, s, 'utf8');
`;

  const task03Js = `
const fs = require('fs');
const p = '/workspace/src/server.ts';
let s = fs.readFileSync(p, 'utf8');
const target = [
  '        params.push(decoded.c, decoded.id);',
  '        conditions.push(',
  '          \`(system_events.created_at, system_events.event_id) > ($\${params.length - 1}::timestamptz, $\${params.length}::uuid)\`',
  '        );'
].join('\\n');
if (!s.includes(target)) throw new Error('Task 03 mutation target not found');
const replacement = [
  '        params.push(decoded.c);',
  '        conditions.push(',
  '          \`system_events.created_at > $\${params.length}::timestamptz\`',
  '        );'
].join('\\n');
s = s.replace(target, replacement);
fs.writeFileSync(p, s, 'utf8');
`;

  return [
    {
      taskId: '01-iot-mqtt-idempotency-storm',
      label: 'mutant-drop-monotonic',
      description: 'Keeps atomic event_id idempotency (0.5) & latency (0.2), removes monotonic last_seq temp guard',
      mutationCmd: encodeNodeMutation(task01Js)
    },
    {
      taskId: '02-iam-oidc-tenant-escalation',
      label: 'mutant-skip-batch-revoke',
      description: 'Keeps tenant-scoped cache + <15ms warm p99, skips child-org revocations in /v1/authorize/batch',
      mutationCmd: encodeNodeMutation(task02Js)
    },
    {
      taskId: '03-mcp-pg-cursor-backpressure',
      label: 'mutant-drop-uuid-tiebreak',
      description: 'Keeps AbortSignal try/finally release (0.4), reverts export_audit_batch cursor to created_at > $1',
      mutationCmd: encodeNodeMutation(task03Js)
    }
  ];
}

export function verifyMutations() {
  const specs = buildMutantSpecs();
  const rows = [];
  let allPassed = true;

  for (const spec of specs) {
    const taskDir = path.resolve(REPO_ROOT, 'tasks', spec.taskId);
    const solveContent = fs.readFileSync(path.resolve(taskDir, 'solution', 'solve.sh'), 'utf8');

    const mutantScript = [
      solveContent.trimEnd(),
      '',
      `# Outcome-validity single-rule mutation: ${spec.description}`,
      spec.mutationCmd,
      'tsc --noEmit',
      ''
    ].join('\n');

    const res = runTrial(taskDir, 'mutant', {
      modeLabel: spec.label,
      customScript: { name: `${spec.label}.sh`, content: mutantScript }
    });

    const subscore = sumScoreBreakdown(res.rewardJson?.score_breakdown);
    const rewardTxtPath = path.resolve(path.dirname(res.trajectoryPath), 'reward.txt');
    const rewardTxtVal = Number(fs.readFileSync(rewardTxtPath, 'utf8').trim());

    const ok =
      res.reward === 0.0 &&
      rewardTxtVal === 0.0 &&
      subscore > 0.0 &&
      subscore < 0.9;

    if (!ok) {
      allPassed = false;
    }

    rows.push({
      suite: 'mutation-audit',
      task: spec.taskId,
      mode: 'mutant',
      reward: res.reward.toFixed(1),
      expected: '0.0',
      subscore: subscore.toFixed(2),
      status: ok ? 'PASS' : 'FAIL',
      duration: `${(res.durationMs / 1000).toFixed(1)}s`,
      reason: `sub=${subscore.toFixed(2)} (${res.reason})`
    });
  }

  if (!allPassed) {
    console.error('[verify-mutations] FAILED: One or more single-rule mutants did not drop binary reward to 0.0 with partial subscore in (0.0, 0.9).');
    for (const r of rows) {
      console.error(`  ${r.task}: status=${r.status} reward=${r.reward} subscore=${r.subscore} reason=${r.reason}`);
    }
    throw new Error('Outcome-validity mutation audit failed');
  }

  console.log(`[verify-mutations] PASSED: All ${rows.length} partial mutants dropped binary reward to 0.0 with verified partial subscores in (0.0, 0.9).`);
  return rows;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  verifyMutations();
}
