import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DirectIOQueue, runSimulation } from '../lib/engine.js';
import { RECOVERY_ACTIONS } from '../lib/alignment.js';

const BLOCK = 512;
const PAGE = 4096;

describe('DirectIOQueue submissions and completions', () => {
  test('aligned request completes without residual references', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    const submission = queue.submit({
      id: 'q1',
      offset: 0,
      buffer: 4096,
      length: 4096,
    });

    assert.equal(submission.accepted, true);
    assert.equal(submission.classification.trulyDirect, true);
    assert.equal(queue.pendingCount, 1);

    const completion = queue.complete({ id: 'q1', pages: [4096], bytes: 4096 });
    assert.equal(completion.status, 'completed');
    assert.equal(queue.pendingCount, 0);

    const report = queue.getReport();
    assert.equal(report.stats.trulyDirect, 1);
    assert.equal(report.stats.completed, 1);
    assert.equal(report.residualReferences.length, 0);
  });

  test('fallback completion referencing a bounce page records residual and recovery', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'q2', offset: 100, buffer: 4096, length: 8500 });

    const completion = queue.complete({
      id: 'q2',
      pages: [4096, 8192, 12288],
    });

    assert.equal(completion.status, 'completed_with_residual');
    assert.deepEqual(completion.residualPages, [
      { pageAddress: 12288, reason: 'misaligned_page_reference' },
    ]);

    const report = queue.getReport();
    assert.equal(report.stats.fallback, 1);
    assert.equal(report.residualReferences.length, 1);
    assert.equal(report.residualReferences[0].pageAddress, 12288);
    assert.ok(
      report.recoveryActions.some(
        (entry) => entry.action === RECOVERY_ACTIONS.PUT_RESIDUAL_PAGES
          && entry.target === 'q2',
      ),
    );
  });

  test('duplicate completion is dropped and repeated pages become stale residuals', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'q3', offset: 0, buffer: 4096, length: 4096 });
    queue.complete({ id: 'q3', pages: [4096] });

    const duplicate = queue.complete({ id: 'q3', pages: [4096] });
    assert.equal(duplicate.status, 'duplicate');

    const report = queue.getReport();
    assert.equal(report.stats.duplicateCompletions, 1);
    assert.equal(report.stats.completed, 1);
    assert.equal(report.residualReferences.length, 1);
    assert.equal(report.residualReferences[0].reason, 'stale_duplicate_completion');
    assert.ok(
      report.recoveryActions.some(
        (entry) => entry.action === RECOVERY_ACTIONS.DROP_STALE_COMPLETION,
      ),
    );
  });

  test('duplicate completion with new wrong pages records every stale reference', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'd2', offset: 0, buffer: 4096, length: 4096 });
    queue.complete({ id: 'd2', pages: [4096] });

    const duplicate = queue.complete({ id: 'd2', pages: [8192, 512] });
    assert.equal(duplicate.status, 'duplicate');
    assert.deepEqual(duplicate.residualPages, [
      { pageAddress: 8192, reason: 'stale_duplicate_completion' },
      { pageAddress: 512, reason: 'stale_duplicate_completion' },
    ]);

    const stale = queue.getReport().residualReferences.filter((item) => item.target === 'd2');
    assert.equal(stale.length, 2);
    assert.ok(stale.every((item) => item.reason === 'stale_duplicate_completion'));
  });

  test('strict rejection returns EINVAL and never enters inflight', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE, strict: true });
    const submission = queue.submit({ id: 'q4', offset: 333, buffer: 4096, length: 4096 });

    assert.equal(submission.accepted, false);
    assert.equal(submission.inflight, false);
    assert.equal(submission.classification.error.code, 'EINVAL');
    assert.equal(queue.pendingCount, 0);

    const report = queue.getReport();
    assert.equal(report.stats.strictRejections, 1);
    assert.equal(report.stats.failed, 1);
    assert.deepEqual(
      report.recoveryActions.map((entry) => entry.action),
      ['REALIGN_REQUEST', 'RETRY_ALIGNED'],
    );
  });

  test('completion for a strict-rejected request is rejected as stale', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE, strict: true });
    queue.submit({ id: 'rejected-complete', offset: 333, buffer: 4096, length: 4096 });

    const completion = queue.complete({ id: 'rejected-complete', pages: [4096] });
    assert.equal(completion.status, 'rejected');
    assert.equal(queue.getReport().stats.orphanEvents, 1);
    assert.equal(
      queue.getReport().residualReferences[0].reason,
      'completion_after_fallback',
    );
  });

  test('inflight EIO error triggers REQUEUE', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'q5', offset: 0, buffer: 4096, length: 4096 });

    const failure = queue.fail({ id: 'q5', error: { code: 'EIO', errno: 5 } });
    assert.equal(failure.status, 'failed');

    const report = queue.getReport();
    assert.equal(report.stats.failed, 1);
    assert.equal(queue.pendingCount, 0);
    assert.ok(
      report.recoveryActions.some((entry) => entry.action === RECOVERY_ACTIONS.REQUEUE),
    );
    assert.equal(report.requests[0].failedWith.code, 'EIO');
  });

  test('inflight EINVAL error triggers realign and retry', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'einval-runtime', offset: 0, buffer: 4096, length: 4096 });

    const failure = queue.fail({ id: 'einval-runtime', error: { code: 'EINVAL', errno: 22 } });
    assert.equal(failure.status, 'failed');
    assert.deepEqual(
      queue.getReport().recoveryActions.map((entry) => entry.action),
      ['REALIGN_REQUEST', 'RETRY_ALIGNED'],
    );
  });

  test('unknown completion and error events are orphans', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    assert.equal(queue.complete({ id: 'ghost', pages: [] }).status, 'orphan');
    assert.equal(queue.fail({ id: 'ghost', error: { code: 'EIO' } }).status, 'orphan');

    const report = queue.getReport();
    assert.equal(report.stats.orphanEvents, 2);
    assert.equal(
      report.recoveryActions.filter(
        (entry) => entry.action === RECOVERY_ACTIONS.DROP_STALE_COMPLETION,
      ).length,
      2,
    );
  });

  test('orphan completion pages are recorded as orphan references', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    const result = queue.complete({ id: 'ghost-page', pages: [9999] });
    assert.equal(result.status, 'orphan');
    const reference = queue.getReport().residualReferences[0];
    assert.equal(reference.target, 'ghost-page');
    assert.equal(reference.pageAddress, 9999);
    assert.equal(reference.reason, 'orphan_page_reference');
  });

  test('duplicate submission requests requeue', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'q6', offset: 0, buffer: 4096, length: 512 });
    const duplicate = queue.submit({ id: 'q6', offset: 0, buffer: 4096, length: 512 });

    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'duplicate_inflight_submission');
    assert.ok(
      queue.getReport().recoveryActions.some(
        (entry) => entry.action === RECOVERY_ACTIONS.REQUEUE,
      ),
    );
  });

  test('runSimulation aggregates fallback, residual and recovery', () => {
    const { report, eventResults } = runSimulation({
      blockSize: BLOCK,
      pageSize: PAGE,
      requests: [
        { id: 'r1', offset: 0, buffer: 4096, length: 4096 },
        { id: 'r2', offset: 100, buffer: 8192, length: 8500 },
      ],
      events: [
        { type: 'completion', id: 'r1', pages: [4096] },
        { type: 'completion', id: 'r2', pages: [8192, 12288, 16384] },
        { type: 'completion', id: 'r1', pages: [4096] },
      ],
    });

    assert.equal(report.stats.submitted, 2);
    assert.equal(report.stats.trulyDirect, 1);
    assert.equal(report.stats.fallback, 1);
    assert.equal(eventResults[2].status, 'duplicate');
    assert.ok(report.residualReferences.length >= 2);
    assert.ok(report.events.some((event) => event.type === 'duplicate_completion'));
  });

  test('extra page in a cross-page direct completion is outside buffer', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'r3', offset: 0, buffer: 4096, length: 12288 });
    const completion = queue.complete({
      id: 'r3',
      pages: [4096, 8192, 12288, 16384],
    });

    assert.deepEqual(completion.residualPages, [
      { pageAddress: 16384, reason: 'page_outside_buffer' },
    ]);
  });

  test('late error after completion is a duplicate event', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'r4', offset: 0, buffer: 4096, length: 512 });
    queue.complete({ id: 'r4', pages: [4096] });

    const late = queue.fail({ id: 'r4', error: { code: 'ETIMEDOUT' } });
    assert.equal(late.status, 'duplicate');
    assert.equal(queue.getReport().stats.duplicateCompletions, 1);
  });

  test('completion accepts page descriptor objects and numeric strings', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'pages', offset: 0, buffer: 4096, length: 4096 });
    const completion = queue.complete({
      id: 'pages',
      pages: [{ address: 4096 }],
    });
    assert.equal(completion.status, 'completed');

    const second = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    second.submit({ id: 'pages-string', offset: 0, buffer: 4096, length: 4096 });
    const stringCompletion = second.complete({ id: 'pages-string', pages: ['4096'] });
    assert.equal(stringCompletion.status, 'completed');
  });

  test('short completion and repeated page descriptors produce warnings', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'warnings', offset: 0, buffer: 4096, length: 4096 });
    const completion = queue.complete({
      id: 'warnings',
      bytes: 3000,
      pages: [4096, 4096],
    });

    assert.equal(completion.status, 'completed');
    assert.deepEqual(completion.warnings, [
      'short_completion',
      'duplicate_page_descriptor_in_completion',
    ]);
  });

  test('processEvent dispatches queue, completion and error events', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    const queued = queue.processEvent({
      type: 'queue',
      request: { id: 'r5', offset: 0, buffer: 4096, length: 512 },
    });
    assert.equal(queued.accepted, true);
    const done = queue.processEvent({ type: 'completion', id: 'r5', pages: [4096] });
    assert.equal(done.status, 'completed');
    const failed = queue.processEvent({
      type: 'error',
      id: 'r5-late',
      error: { code: 'EIO' },
    });
    assert.equal(failed.status, 'orphan');
    assert.throws(() => queue.processEvent({ type: 'nope' }), RangeError);
  });

  test('constructor requires a positive block size', () => {
    assert.throws(() => new DirectIOQueue(), RangeError);
    assert.throws(() => new DirectIOQueue({ blockSize: 0 }), RangeError);
  });

  test('inflight error referencing another buffer is traced as a residual mismatch', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'err-1', offset: 0, buffer: 4096, length: 4096 });

    const failure = queue.fail({
      id: 'err-1',
      error: { code: 'EIO', errno: 5 },
      buffer: 16384,
    });

    assert.equal(failure.status, 'failed_with_residual');
    assert.deepEqual(failure.residualPages, [
      { pageAddress: 16384, reason: 'error_buffer_mismatch' },
    ]);

    const report = queue.getReport();
    const mismatch = report.residualReferences.find(
      (entry) => entry.reason === 'error_buffer_mismatch',
    );
    assert.ok(mismatch);
    assert.equal(mismatch.target, 'err-1');
    assert.equal(mismatch.detail.expectedBuffer, 4096);
    assert.ok(
      report.recoveryActions.some(
        (entry) => entry.action === RECOVERY_ACTIONS.PUT_RESIDUAL_PAGES
          && entry.target === 'err-1',
      ),
    );
    assert.equal(report.requests[0].failure.error.code, 'EIO');
  });

  test('inflight error whose pages belong to a different buffer is fully audited', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'err-2', offset: 0, buffer: 4096, length: 4096 });

    const failure = queue.fail({
      id: 'err-2',
      error: { code: 'EIO' },
      pages: [16384, 512],
    });

    assert.equal(failure.status, 'failed_with_residual');
    assert.deepEqual(failure.residualPages, [
      { pageAddress: 16384, reason: 'page_outside_buffer' },
      { pageAddress: 512, reason: 'page_descriptor_not_page_aligned' },
    ]);
    assert.equal(queue.getReport().residualReferences.length, 2);
  });

  test('inflight error matching its own aligned buffer leaves no residual reference', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'err-3', offset: 0, buffer: 4096, length: 4096 });

    const failure = queue.fail({
      id: 'err-3',
      error: { code: 'EIO' },
      buffer: 4096,
      pages: [4096],
    });

    assert.equal(failure.status, 'failed');
    assert.deepEqual(failure.residualPages, []);
    assert.equal(queue.getReport().residualReferences.length, 0);
  });

  test('orphan error carrying page and buffer references is recorded as orphan residual', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    const failure = queue.fail({
      id: 'ghost-error',
      error: { code: 'EIO' },
      buffer: 20480,
      pages: [20480],
    });

    assert.equal(failure.status, 'orphan');
    const references = queue.getReport().residualReferences;
    assert.equal(references.length, 2);
    assert.ok(references.every((entry) => entry.reason === 'orphan_page_reference'));
  });

  test('late error after completion with a foreign buffer is traced as stale residual', () => {
    const queue = new DirectIOQueue({ blockSize: BLOCK, pageSize: PAGE });
    queue.submit({ id: 'err-late', offset: 0, buffer: 4096, length: 4096 });
    queue.complete({ id: 'err-late', pages: [4096] });

    const late = queue.fail({
      id: 'err-late',
      error: { code: 'ETIMEDOUT' },
      buffer: 8192,
    });

    assert.equal(late.status, 'duplicate');
    assert.deepEqual(late.residualPages, [
      { pageAddress: 8192, reason: 'error_buffer_mismatch' },
    ]);
  });
});
