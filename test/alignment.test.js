import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyRequest,
  isResidualPage,
  normalizePageReferences,
  alignUp,
  alignDown,
  isPowerOfTwo,
  RECOVERY_ACTIONS,
} from '../lib/alignment.js';

const BLOCK = 512;
const PAGE = 4096;
const base = { blockSize: BLOCK, pageSize: PAGE };

function assertSegmentsAreContiguous(result) {
  assert.equal(
    result.segments.reduce((total, segment) => total + segment.length, 0),
    result.length,
  );
  for (const segment of result.segments) {
    assert.equal(segment.fileEnd - segment.fileOffset, segment.length);
    assert.equal(segment.bufferEndAddress - segment.bufferAddress, segment.length);
  }
}

describe('classifyRequest alignment boundaries', () => {
  test('aligned request is truly direct', () => {
    const result = classifyRequest({
      ...base,
      id: 'a1',
      offset: 1024,
      buffer: 8192,
      length: 2048,
    });

    assert.equal(result.trulyDirect, true);
    assert.equal(result.fallback, 'none');
    assert.equal(result.directBytes, 2048);
    assert.equal(result.bufferedBytes, 0);
    assert.equal(result.bouncedBytes, 0);
    assert.equal(result.headBounceBytes, 0);
    assert.equal(result.tailBounceBytes, 0);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.expectedDirectPages, [8192]);
    assert.deepEqual(result.recoveryActions, []);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0].mode, 'direct');
    assertSegmentsAreContiguous(result);
  });

  test('unaligned offset creates head bounce while aligned middle stays direct', () => {
    const result = classifyRequest({
      ...base,
      id: 'a2',
      offset: 1000,
      buffer: 4096,
      length: 1024,
    });

    assert.equal(result.trulyDirect, false);
    assert.equal(result.partialFallback, true);
    assert.equal(result.fallback, 'partial');
    assert.equal(result.headBounceBytes, 24);
    assert.equal(result.tailBounceBytes, 488);
    assert.equal(result.directBytes, 512);
    assert.equal(result.bufferedBytes, 512);
    assert.deepEqual(result.violations, ['offset_not_block_aligned']);
    assert.equal(result.alignment.offsetAligned, false);
    assert.equal(result.alignment.lengthAligned, true);
    assert.equal(result.segments[0].mode, 'bounce');
    assert.equal(result.segments[0].reason, 'head_unaligned');
    assert.equal(result.segments[1].mode, 'direct');
    assert.equal(result.segments[1].length, 512);
    assert.equal(result.directRange.fileOffset, 1024);
    assert.equal(result.directRange.fileEnd, 1536);
    assert.deepEqual(result.recoveryActions, [RECOVERY_ACTIONS.REALIGN_REQUEST]);
    assertSegmentsAreContiguous(result);
  });

  test('unaligned length at a page boundary marks page-tail bounce', () => {
    const result = classifyRequest({
      ...base,
      id: 'a3',
      offset: 0,
      buffer: 4096,
      length: 4200,
    });

    assert.equal(result.trulyDirect, false);
    assert.equal(result.fallback, 'partial');
    assert.equal(result.directBytes, 4096);
    assert.equal(result.tailBounceBytes, 104);
    assert.equal(result.bouncedBytes, 104);
    const tail = result.segments.find((segment) => segment.reason === 'tail_unaligned');
    assert.ok(tail);
    assert.equal(tail.pageTailBounce, true);
    assert.equal(tail.bufferOffset, 4096);
    assert.equal(tail.fileOffset, 4096);
    assert.deepEqual(result.expectedDirectPages, [4096]);
    assertSegmentsAreContiguous(result);
  });

  test('head and tail across pages expose only direct-core page descriptors', () => {
    const result = classifyRequest({
      ...base,
      id: 'a4',
      offset: 4000,
      buffer: 4096,
      length: 8500,
    });

    assert.equal(result.headBounceBytes, 96);
    assert.equal(result.tailBounceBytes, 212);
    assert.equal(result.directBytes, 8192);
    assert.equal(result.bufferedBytes, 308);
    assert.equal(result.directRange.fileOffset, 4096);
    assert.equal(result.directRange.fileEnd, 12288);
    assert.deepEqual(result.expectedDirectPages, [4096, 8192, 12288]);
    assert.equal(result.alignment.spansPageBoundary, true);
    assert.equal(result.segments[0].pageTailBounce, true);
    assert.equal(result.segments.at(-1).pageTailBounce, true);
    assertSegmentsAreContiguous(result);
  });

  test('transfer contained in one block fully falls back', () => {
    const result = classifyRequest({
      ...base,
      id: 'a5',
      offset: 100,
      buffer: 4096,
      length: 300,
    });

    assert.equal(result.fullyBuffered, true);
    assert.equal(result.fallback, 'full');
    assert.equal(result.directBytes, 0);
    assert.equal(result.bufferedBytes, 300);
    assert.equal(result.directRange, null);
    assert.deepEqual(result.expectedDirectPages, []);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0].reason, 'unaligned_single_block');
    assertSegmentsAreContiguous(result);
  });

  test('block-aligned but not page-aligned buffer is valid under block rule', () => {
    const result = classifyRequest({
      ...base,
      id: 'a6-page-block',
      offset: 0,
      buffer: 512,
      length: 4096,
    });

    assert.equal(result.alignment.bufferBlockAligned, true);
    assert.equal(result.alignment.bufferPageAligned, false);
    assert.equal(result.trulyDirect, true);
    assert.deepEqual(result.expectedDirectPages, [0, 4096]);
    assert.equal(isResidualPage(result, 0).residual, false);
    assert.equal(isResidualPage(result, 4096).residual, false);
  });

  test('unaligned buffer forces whole transfer fallback and bounce recovery', () => {
    const result = classifyRequest({
      ...base,
      id: 'a6',
      offset: 0,
      buffer: 8192 + 7,
      length: 1024,
    });

    assert.equal(result.alignment.bufferBlockAligned, false);
    assert.equal(result.alignment.bufferPageAligned, false);
    assert.equal(result.fullyBuffered, true);
    assert.equal(result.fallback, 'full');
    assert.equal(result.directBytes, 0);
    assert.equal(result.bufferedBytes, 1024);
    assert.deepEqual(result.expectedDirectPages, []);
    assert.deepEqual(result.violations, ['buffer_not_block_aligned']);
    assert.deepEqual(result.recoveryActions, [
      RECOVERY_ACTIONS.REALIGN_BUFFER,
      RECOVERY_ACTIONS.USE_BOUNCE_BUFFER,
    ]);
    assert.ok(result.segments.every((segment) => segment.mode === 'bounce'));
  });

  test('combined offset and buffer misalignment returns all relevant recovery actions', () => {
    const result = classifyRequest({
      ...base,
      id: 'a6-combined',
      offset: 1,
      buffer: 4097,
      length: 512,
    });

    assert.deepEqual(result.violations, [
      'offset_not_block_aligned',
      'buffer_not_block_aligned',
    ]);
    assert.deepEqual(result.recoveryActions, [
      RECOVERY_ACTIONS.REALIGN_BUFFER,
      RECOVERY_ACTIONS.USE_BOUNCE_BUFFER,
      RECOVERY_ACTIONS.REALIGN_REQUEST,
    ]);
  });

  test('strict mode rejects any unaligned dimension with simulated EINVAL', () => {
    const result = classifyRequest({
      ...base,
      id: 'a7',
      offset: 100,
      buffer: 4096,
      length: 4096,
      strict: true,
    });

    assert.equal(result.fallback, 'error');
    assert.equal(result.trulyDirect, false);
    assert.equal(result.error.code, 'EINVAL');
    assert.equal(result.error.errno, 22);
    assert.deepEqual(result.error.violations, ['offset_not_block_aligned']);
    assert.deepEqual(result.recoveryActions, [
      RECOVERY_ACTIONS.REALIGN_REQUEST,
      RECOVERY_ACTIONS.RETRY_ALIGNED,
    ]);
  });

  test('blockSize equals pageSize keeps page-tail detection', () => {
    const result = classifyRequest({
      blockSize: 4096,
      pageSize: 4096,
      id: 'a8',
      offset: 4096,
      buffer: 0,
      length: 5000,
    });

    assert.equal(result.directBytes, 4096);
    assert.equal(result.tailBounceBytes, 904);
    assert.equal(result.segments.at(-1).pageTailBounce, true);
    assertSegmentsAreContiguous(result);
  });

  test('addresses above 32 bits are not truncated', () => {
    const bigBuffer = 4 * 2 ** 30 + 512;
    const result = classifyRequest({
      ...base,
      id: 'a9',
      offset: 0,
      buffer: bigBuffer,
      length: 4096,
    });

    assert.equal(result.alignment.bufferBlockAligned, true);
    assert.equal(result.trulyDirect, true);
    assert.deepEqual(result.expectedDirectPages, [
      4 * 2 ** 30,
      bigBuffer + 4096 - 512,
    ]);
  });

  test('invalid input throws TypeError or RangeError', () => {
    assert.throws(
      () => classifyRequest({ ...base, id: 'x', offset: -1, buffer: 0, length: 512 }),
      RangeError,
    );
    assert.throws(
      () => classifyRequest({ ...base, id: 'x', offset: 0, buffer: 0, length: 0 }),
      RangeError,
    );
    assert.throws(
      () => classifyRequest({ ...base, id: 'x', offset: 0, buffer: 0, length: 512, blockSize: 1000 }),
      RangeError,
    );
    assert.throws(
      () => classifyRequest({ blockSize: 512, pageSize: 700, id: 'x', offset: 0, buffer: 0, length: 512 }),
      RangeError,
    );
    assert.throws(
      () => classifyRequest({ ...base, offset: 0, buffer: 0, length: 512 }),
      TypeError,
    );
  });
});

describe('page residual verdicts and normalization', () => {
  test('pages inside the direct core are allowed', () => {
    const result = classifyRequest({
      ...base,
      id: 'p1',
      offset: 0,
      buffer: 4096,
      length: 8192,
    });
    assert.equal(isResidualPage(result, 4096).residual, false);
    assert.equal(isResidualPage(result, 8192).reason, 'expected_direct_page');
  });

  test('page covering a tail bounce region is a misaligned reference', () => {
    const result = classifyRequest({
      ...base,
      id: 'p2',
      offset: 100,
      buffer: 4096,
      length: 8500,
    });
    const verdict = isResidualPage(result, 12288);
    assert.equal(verdict.residual, true);
    assert.equal(verdict.reason, 'misaligned_page_reference');
  });

  test('outside-buffer and non-page-aligned descriptors are residual', () => {
    const result = classifyRequest({
      ...base,
      id: 'p3',
      offset: 0,
      buffer: 4096,
      length: 4096,
    });
    assert.equal(isResidualPage(result, 16384).reason, 'page_outside_buffer');
    assert.equal(isResidualPage(result, 512).reason, 'page_descriptor_not_page_aligned');
  });

  test('any page after a full fallback is residual', () => {
    const result = classifyRequest({
      ...base,
      id: 'p4',
      offset: 100,
      buffer: 4096,
      length: 300,
    });
    assert.equal(isResidualPage(result, 4096).reason, 'completion_after_fallback');
  });

  test('page references accept numbers, numeric strings and address objects', () => {
    assert.deepEqual(normalizePageReferences([4096, '8192', { address: 12288 }]), [
      4096,
      8192,
      12288,
    ]);
    assert.throws(() => normalizePageReferences(['not-a-number']), TypeError);
    assert.throws(() => normalizePageReferences({ pages: [] }), TypeError);
  });

  test('alignment helpers use exact granularity arithmetic', () => {
    assert.equal(alignUp(1000, 512), 1024);
    assert.equal(alignDown(1000, 512), 512);
    assert.equal(isPowerOfTwo(4096), true);
    assert.equal(isPowerOfTwo(4097), false);
  });

  test('isPowerOfTwo stays exact for large safe integers without floating point error', () => {
    const largePower = 2 ** 50;
    const justBelow = largePower - 1;
    const justAbove = largePower + 1;
    assert.equal(isPowerOfTwo(largePower), true);
    assert.equal(isPowerOfTwo(justBelow), false);
    assert.equal(isPowerOfTwo(justAbove), false);
    assert.equal(isPowerOfTwo(Number.MAX_SAFE_INTEGER), false);
    assert.equal(isPowerOfTwo(0), false);
    assert.equal(isPowerOfTwo(-4096), false);
    assert.equal(isPowerOfTwo(2 ** 52), true);
  });
});
