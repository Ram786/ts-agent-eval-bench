import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ATIF_SCHEMA_VERSION = 'ATIF-v1.6';

function approxTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function truncateText(text, maxChars = 8000) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`;
}

/**
 * Harbor RFC-0001 ATIF-v1.6 trajectory builder.
 */
export function createTrajectoryBuilder({
  taskId,
  mode,
  prompt = '',
  agentName = `ts-bench-${mode}`,
  agentVersion = '0.2.0',
  modelName = process.env.AGENT_MODEL || `harness/${mode}`
}) {
  const trajectoryId = crypto.randomUUID();
  const sessionId = `${taskId}-${mode}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const steps = [];
  let nextStepId = 1;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;

  if (prompt) {
    const pTokens = approxTokens(prompt);
    totalPromptTokens += pTokens;
    steps.push({
      step_id: nextStepId++,
      timestamp: new Date().toISOString(),
      source: 'user',
      message: prompt,
      metrics: {
        prompt_tokens: pTokens,
        completion_tokens: 0,
        duration_ms: 0
      }
    });
  }

  return {
    trajectoryId,
    sessionId,

    addAgentStep({
      message,
      toolName = 'bash',
      command = '',
      argumentsObj = null,
      exitCode = 0,
      stdout = '',
      stderr = '',
      durationMs = 0
    }) {
      const callId = `call_${nextStepId}_${crypto.randomBytes(3).toString('hex')}`;
      const args = argumentsObj ?? { command };
      const outputText = truncateText(
        [stdout, stderr].filter((s) => typeof s === 'string' && s.length > 0).join('\n')
      );
      const cTokens = approxTokens(`${message}\n${JSON.stringify(args)}`);
      const pTokens = approxTokens(outputText);
      totalCompletionTokens += cTokens;
      totalPromptTokens += pTokens;

      steps.push({
        step_id: nextStepId++,
        timestamp: new Date().toISOString(),
        source: 'agent',
        message: message || `Execute ${toolName}`,
        tool_calls: [
          {
            tool_call_id: callId,
            function_name: toolName,
            arguments: args
          }
        ],
        observation: {
          results: [
            {
              source_call_id: callId,
              content: outputText,
              exit_code: exitCode
            }
          ]
        },
        metrics: {
          prompt_tokens: pTokens,
          completion_tokens: cTokens,
          duration_ms: Math.max(0, Math.round(durationMs))
        }
      });
    },

    addSystemStep({ message, observation = '', durationMs = 0 }) {
      const obsText = truncateText(observation);
      const pTokens = approxTokens(`${message}\n${obsText}`);
      totalPromptTokens += pTokens;
      steps.push({
        step_id: nextStepId++,
        timestamp: new Date().toISOString(),
        source: 'system',
        message,
        observation: obsText
          ? {
              results: [
                {
                  source_call_id: null,
                  content: obsText
                }
              ]
            }
          : undefined,
        metrics: {
          prompt_tokens: pTokens,
          completion_tokens: 0,
          duration_ms: Math.max(0, Math.round(durationMs))
        }
      });
    },

    finalize({ reward, passed, reason, totalDurationMs, extra = {} }) {
      const doc = {
        schema_version: ATIF_SCHEMA_VERSION,
        trajectory_id: trajectoryId,
        session_id: sessionId,
        agent: {
          name: agentName,
          version: agentVersion,
          model_name: modelName
        },
        steps,
        final_metrics: {
          total_steps: steps.length,
          total_prompt_tokens: totalPromptTokens,
          total_completion_tokens: totalCompletionTokens,
          total_duration_ms: Math.max(0, Math.round(totalDurationMs)),
          extra: {
            task_id: taskId,
            mode,
            reward,
            passed,
            reason,
            ...extra
          }
        }
      };
      validateAtifTrajectory(doc);
      return doc;
    }
  };
}

/**
 * Validates that a document conforms to Harbor RFC-0001 ATIF-v1.6 structure.
 */
export function validateAtifTrajectory(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('ATIF trajectory must be a JSON object');
  }
  if (doc.schema_version !== ATIF_SCHEMA_VERSION) {
    throw new Error(`Invalid ATIF schema_version: expected "${ATIF_SCHEMA_VERSION}", got "${doc.schema_version}"`);
  }
  for (const field of ['trajectory_id', 'session_id']) {
    if (typeof doc[field] !== 'string' || doc[field].trim().length === 0) {
      throw new Error(`ATIF missing required non-empty string "${field}"`);
    }
  }
  if (!doc.agent || typeof doc.agent !== 'object') {
    throw new Error('ATIF missing required "agent" object');
  }
  for (const field of ['name', 'version', 'model_name']) {
    if (typeof doc.agent[field] !== 'string' || doc.agent[field].trim().length === 0) {
      throw new Error(`ATIF missing required agent.${field}`);
    }
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    throw new Error('ATIF "steps" must be a non-empty array');
  }

  const validSources = new Set(['user', 'agent', 'system']);
  for (let i = 0; i < doc.steps.length; i += 1) {
    const step = doc.steps[i];
    if (!step || typeof step !== 'object') {
      throw new Error(`ATIF steps[${i}] must be an object`);
    }
    if (typeof step.step_id !== 'number' || !Number.isInteger(step.step_id) || step.step_id < 1) {
      throw new Error(`ATIF steps[${i}].step_id must be a positive integer`);
    }
    if (typeof step.timestamp !== 'string' || Number.isNaN(Date.parse(step.timestamp))) {
      throw new Error(`ATIF steps[${i}].timestamp must be a valid ISO timestamp`);
    }
    if (!validSources.has(step.source)) {
      throw new Error(`ATIF steps[${i}].source invalid: "${step.source}"`);
    }
    if (typeof step.message !== 'string') {
      throw new Error(`ATIF steps[${i}].message must be a string`);
    }
    if (!step.metrics || typeof step.metrics !== 'object') {
      throw new Error(`ATIF steps[${i}].metrics must be an object`);
    }
  }

  if (!doc.final_metrics || typeof doc.final_metrics !== 'object') {
    throw new Error('ATIF missing required "final_metrics" object');
  }
  if (doc.final_metrics.total_steps !== doc.steps.length) {
    throw new Error(
      `ATIF final_metrics.total_steps (${doc.final_metrics.total_steps}) !== steps.length (${doc.steps.length})`
    );
  }
  for (const field of ['total_prompt_tokens', 'total_completion_tokens', 'total_duration_ms']) {
    if (typeof doc.final_metrics[field] !== 'number' || Number.isNaN(doc.final_metrics[field])) {
      throw new Error(`ATIF final_metrics.${field} must be a number`);
    }
  }

  return { valid: true };
}

export function writeAtifTrajectory(filePath, doc) {
  validateAtifTrajectory(doc);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
}
