import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScenario, analyzeScenario } from '../lib/scenario.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const example = JSON.parse(readFileSync(resolve(root, 'examples/scenario.json'), 'utf8'));
const stressScenario = JSON.parse(
  readFileSync(resolve(root, 'examples/stress-scenario.json'), 'utf8'),
);

describe('runScenario event stream', () => {
  test('example scenario produces complete direct, fallback, residual and recovery report', () => {
    const { report, eventResults } = runScenario(example);

    assert.equal(report.blockSize, 512);
    assert.equal(report.pageSize, 4096);
    assert.equal(report.summary.acceptedRequests, 6);
    assert.equal(report.summary.directRequests, 3);
    assert.equal(report.summary.fallbackRequests, 3);
    assert.equal(report.summary.strictRejections, 1);
    assert.equal(report.summary.completedRequests, 5);
    assert.equal(report.summary.failedRequests, 2);
    assert.equal(report.summary.duplicateEvents, 2);
    assert.equal(report.summary.orphanEvents, 2);
    assert.equal(report.summary.residualReferences, 6);
    assert.equal(eventResults.length, example.queue.length + example.completions.length + example.errors.length);

    assert.deepEqual(
      report.residualReferences.map((reference) => [
        reference.target,
        reference.pageAddress,
        reference.reason,
      ]),
      [
        ['partial-head-tail', 12288, 'misaligned_page_reference'],
        ['partial-head-tail', 512, 'page_descriptor_not_page_aligned'],
        ['single-block-fallback', 12288, 'completion_after_fallback'],
        ['buffer-misaligned', 8192, 'completion_after_fallback'],
        ['duplicate-completion', 20480, 'stale_duplicate_completion'],
        ['ghost-completion', 9999, 'orphan_page_reference'],
      ],
    );

    assert.ok(report.fallbacks.some((item) => item.kind === 'strict_einval_rejection'
      && item.requestId === 'strict-einval' && item.code === 'EINVAL'));
    assert.ok(report.fallbacks.some((item) => item.kind === 'implicit_buffered_fallback'
      && item.requestId === 'partial-head-tail' && item.mode === 'partial'));
    assert.ok(report.fallbacks.some((item) => item.kind === 'runtime_error'
      && item.requestId === 'eio-retry' && item.code === 'EIO'));

    const requestActions = report.recoveryPlan.requestRecommendations.map(
      (item) => `${item.target}:${item.action}`,
    );
    assert.ok(requestActions.includes('buffer-misaligned:REALIGN_BUFFER'));
    assert.ok(requestActions.includes('buffer-misaligned:USE_BOUNCE_BUFFER'));
    assert.ok(requestActions.includes('partial-head-tail:REALIGN_REQUEST'));

    const eventActions = Object.fromEntries(
      report.recoveryPlan.eventActions.map((group) => [group.action, group.count]),
    );
    assert.equal(eventActions.PUT_RESIDUAL_PAGES, 6);
    assert.equal(eventActions.DROP_STALE_COMPLETION, 4);
    assert.equal(eventActions.REQUEUE, 1);
  });

  test('unified ordered events handle duplicate completion', () => {
    const report = analyzeScenario({
      blockSize: 512,
      pageSize: 4096,
      requests: [
        { id: 'ordered', offset: 0, buffer: 4096, length: 4096 },
      ],
      events: [
        { type: 'completion', id: 'ordered', pages: [4096] },
        { type: 'completion', id: 'ordered', pages: [4096] },
      ],
    });

    assert.equal(report.summary.completedRequests, 1);
    assert.equal(report.summary.duplicateEvents, 1);
    assert.equal(report.residualReferences.length, 1);
    assert.equal(report.residualReferences[0].reason, 'stale_duplicate_completion');
  });

  test('scenario defaults to 512-byte blocks and 4096-byte pages', () => {
    const report = analyzeScenario({
      queue: [
        { id: 'defaults', offset: 0, buffer: 4096, length: 4096 },
      ],
      completions: [
        { id: 'defaults', pages: [4096] },
      ],
    });

    assert.equal(report.blockSize, 512);
    assert.equal(report.pageSize, 4096);
    assert.equal(report.classifications[0].trulyDirect, true);
    assert.equal(report.residualReferences.length, 0);
  });

  test('invalid scenario input throws TypeError', () => {
    assert.throws(() => runScenario(null), TypeError);
    assert.throws(() => runScenario({ blockSize: 0 }), RangeError);
  });

  test('mixed page sizes, offsets and queue depths keep every request traceable', () => {
    const { report, eventResults } = runScenario(stressScenario);

    assert.equal(report.summary.submissionAttempts, 6);
    assert.equal(report.summary.acceptedRequests, 5);
    assert.equal(report.summary.directRequests, 3);
    assert.equal(report.summary.fallbackRequests, 2);
    assert.equal(report.summary.strictRejections, 1);
    assert.equal(report.summary.completedRequests, 3);
    assert.equal(report.summary.failedRequests, 3);
    assert.equal(report.summary.duplicateEvents, 1);
    assert.equal(report.summary.orphanEvents, 3);
    assert.equal(report.summary.pendingRequests, 0);
    assert.equal(report.summary.residualReferences, 7);
    assert.equal(eventResults.length, stressScenario.events.length);

    assert.deepEqual(
      report.residualReferences.map((entry) => [
        entry.target,
        entry.pageAddress,
        entry.reason,
      ]),
      [
        ['r-head-tail', 20480, 'misaligned_page_reference'],
        ['r-head-tail', 512, 'page_descriptor_not_page_aligned'],
        ['r-eio-wrong-buffer', 65536, 'error_buffer_mismatch'],
        ['r-strict-einval', 4096, 'completion_after_fallback'],
        ['r-ghost', 9999, 'orphan_page_reference'],
        ['r-direct-4k', 4096, 'stale_duplicate_completion'],
        ['r-misalign-buffer', 8192, 'completion_after_fallback'],
      ],
    );

    const sixteenK = report.classifications.find(
      (entry) => entry.id === 'r-direct-16k-page',
    );
    assert.equal(sixteenK.pageSize, 16384);
    assert.equal(sixteenK.blockSize, 4096);
    assert.equal(sixteenK.trulyDirect, true);
    assert.deepEqual(sixteenK.expectedDirectPages, [16384]);

    const misattributed = report.residualReferences.find(
      (entry) => entry.reason === 'error_buffer_mismatch',
    );
    assert.equal(misattributed.target, 'r-eio-wrong-buffer');
    assert.equal(misattributed.detail.expectedBuffer, 32768);

    const seqs = report.events.map((event) => event.seq);
    assert.deepEqual(seqs, [...report.events.keys()]);
  });

  test('stress audit stays deterministic across repeated runs', () => {
    const first = runScenario(stressScenario).report;
    const second = runScenario(stressScenario).report;
    assert.deepEqual(
      first.residualReferences,
      second.residualReferences,
    );
    assert.deepEqual(first.events, second.events);
  });
});
