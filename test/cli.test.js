import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'bin/direct-io-check.js');
const example = resolve(root, 'examples/scenario.json');
const stressScenario = resolve(root, 'examples/stress-scenario.json');

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

describe('direct-io-check CLI', () => {
  test('prints JSON report for the example scenario', () => {
    const result = runCli([example, '--json']);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stderr, '');

    const report = JSON.parse(result.stdout);
    assert.equal(report.blockSize, 512);
    assert.equal(report.pageSize, 4096);
    assert.equal(report.summary.residualReferences, 6);
    assert.ok(report.residualReferences.some((item) => item.reason === 'misaligned_page_reference'));
  });

  test('prints Chinese text report and states that no device is accessed', () => {
    const result = runCli([example]);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /不打开文件或块设备/);
    assert.match(result.stdout, /partial-head-tail/);
    assert.match(result.stdout, /misaligned_page_reference/);
    assert.match(result.stdout, /REALIGN_BUFFER/);
  });

  test('supports one-request flags and inline completion JSON', () => {
    const completion = JSON.stringify({ id: 'cli-request', pages: [4096] });
    const result = runCli([
      '--offset', '100',
      '--buffer', '4096',
      '--length', '1024',
      '--block-size', '512',
      '--page-size', '4096',
      '--completion', completion,
      '--json',
    ]);

    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const report = JSON.parse(result.stdout);
    assert.equal(report.classifications[0].id, 'cli-request');
    assert.equal(report.classifications[0].fallback, 'partial');
    assert.equal(report.residualReferences.length, 0);
  });

  test('--fail-on-residual returns exit code 1 when references exist', () => {
    const result = runCli([example, '--json', '--fail-on-residual']);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.residualReferences.length, 6);
  });

  test('missing scenario file returns exit code 2', () => {
    const result = runCli([resolve(root, 'examples/does-not-exist.json'), '--json']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /direct-io-check:/);
  });

  test('--help prints usage', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /direct-io-check/);
    assert.match(result.stdout, /scenario\.json/);
  });

  test('stress scenario JSON report flags every misattributed error event', () => {
    const result = runCli([stressScenario, '--json']);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const report = JSON.parse(result.stdout);
    assert.equal(report.summary.residualReferences, 7);
    assert.ok(
      report.residualReferences.some(
        (item) => item.reason === 'error_buffer_mismatch'
          && item.target === 'r-eio-wrong-buffer',
      ),
    );
    assert.deepEqual(
      report.events.map((event) => event.seq),
      report.events.map((_, index) => index),
    );
  });
});
