import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runScenario } from '../lib/scenario.js';

const BLOCK = 512;
const PAGE = 4096;
const REQUESTS = 20000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;

function buildMixedScenario() {
  const events = [];

  for (let index = 0; index < REQUESTS; index += 1) {
    const pageSize = index % 4 === 0 ? 16384 : PAGE;
    const offset = index % 3 === 0 ? (index % 9) * 7 : (index * PAGE) % (1024 * 1024);
    const buffer = 4096 + index * pageSize;
    const length = pageSize * (1 + (index % 3));
    const request = {
      id: `req-${index}`,
      offset,
      buffer,
      length,
      blockSize: BLOCK,
      pageSize,
      strict: index % 11 === 0,
    };
    events.push({ type: 'queue', request });

    if (index % 7 === 0) {
      events.push({
        type: 'error',
        id: request.id,
        buffer: buffer + pageSize,
        error: { code: 'EIO', errno: 5 },
      });
    } else if (index % 5 === 0) {
      events.push({
        type: 'completion',
        id: request.id,
        pages: [buffer, buffer + pageSize],
      });
      events.push({
        type: 'completion',
        id: request.id,
        pages: [buffer],
      });
    } else {
      const pages = [];
      for (let address = buffer; address < buffer + length; address += pageSize) {
        pages.push(address);
      }
      events.push({ type: 'completion', id: request.id, pages });
    }
  }

  return { blockSize: BLOCK, pageSize: PAGE, events };
}

describe('audit resource budget', () => {
  test('large interleaved load stays within the latency and 64 MiB memory budget', () => {
    if (global.gc) {
      global.gc();
    }
    const baseline = process.memoryUsage().heapUsed;
    const scenario = buildMixedScenario();
    const started = process.hrtime.bigint();
    const { report } = runScenario(scenario);
    const elapsedMicros = Number(process.hrtime.bigint() - started) / 1000;

    assert.equal(report.summary.submissionAttempts, REQUESTS);
    assert.equal(report.summary.pendingRequests, 0);
    assert.ok(report.summary.residualReferences > 0);

    const perEventMicros = elapsedMicros / scenario.events.length;
    assert.ok(
      perEventMicros < 100,
      `per-event processing ${perEventMicros.toFixed(2)}us exceeds 100us budget`,
    );

    if (global.gc) {
      global.gc();
    }
    const retained = process.memoryUsage().heapUsed - baseline;
    assert.ok(
      retained < MEMORY_LIMIT_BYTES,
      `retained heap ${retained} bytes exceeds 64 MiB budget`,
    );
  });
});
