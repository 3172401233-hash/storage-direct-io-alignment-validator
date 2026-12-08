import { DirectIOQueue } from './engine.js';
import { DEFAULT_BLOCK_SIZE, DEFAULT_PAGE_SIZE } from './alignment.js';
import { buildSummary, buildFallbacks, buildRecoveryPlan } from './report.js';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function normalizeScenario(input = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('scenario must be a JSON object');
  }

  const blockSize = input.blockSize ?? input.block_size ?? DEFAULT_BLOCK_SIZE;
  const pageSize = input.pageSize ?? input.page_size ?? DEFAULT_PAGE_SIZE;
  const strict = input.strict ?? false;

  if (!Number.isSafeInteger(blockSize) || blockSize <= 0) {
    throw new RangeError('scenario.blockSize must be a positive safe integer');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
    throw new RangeError('scenario.pageSize must be a positive safe integer');
  }

  return {
    blockSize,
    pageSize,
    strict: Boolean(strict),
    requests: asArray(input.requests),
    queue: asArray(input.queue),
    events: asArray(input.events),
    completions: asArray(input.completions ?? input.completion ?? input.completionEvents),
    errors: asArray(input.errors ?? input.error ?? input.errorEvents),
  };
}

function withScenarioDefaults(request, scenario) {
  if (request == null || typeof request !== 'object') {
    return request;
  }
  return {
    ...request,
    blockSize: request.blockSize ?? scenario.blockSize,
    pageSize: request.pageSize ?? scenario.pageSize,
    strict: request.strict ?? scenario.strict,
  };
}

export function runScenario(input) {
  const scenario = normalizeScenario(input);
  const queue = new DirectIOQueue({
    blockSize: scenario.blockSize,
    pageSize: scenario.pageSize,
    strict: scenario.strict,
  });

  const submissionResults = [];
  const eventResults = [];

  for (const request of scenario.requests) {
    submissionResults.push(queue.submit(withScenarioDefaults(request, scenario)));
  }

  for (const item of scenario.queue) {
    const event = item?.type === 'queue' || item?.type === 'submit'
      ? item
      : { type: 'queue', request: item };
    eventResults.push(queue.processEvent(event));
  }

  for (const event of scenario.events) {
    eventResults.push(queue.processEvent(event));
  }

  for (const event of scenario.completions) {
    eventResults.push(queue.processEvent({ ...event, type: 'completion' }));
  }

  for (const event of scenario.errors) {
    eventResults.push(queue.processEvent({ ...event, type: 'error' }));
  }

  const report = queue.getReport();
  report.summary = buildSummary(report);
  report.fallbacks = buildFallbacks(report);
  report.recoveryPlan = buildRecoveryPlan(report);

  return {
    report,
    queue,
    scenario,
    submissionResults,
    eventResults,
  };
}

export function analyzeScenario(input) {
  return runScenario(input).report;
}
