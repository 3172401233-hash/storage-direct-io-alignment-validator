#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { runScenario } from '../lib/scenario.js';
import { formatTextReport } from '../lib/report.js';

const HELP = `direct-io-check — O_DIRECT alignment and async completion simulator

Usage:
  node bin/direct-io-check.js <scenario.json> [--json] [--fail-on-residual]
  node bin/direct-io-check.js --input <scenario.json> [--json]
  cat scenario.json | node bin/direct-io-check.js --json
  node bin/direct-io-check.js --offset 1000 --buffer 4096 --length 1024 \
    --block-size 512 --page-size 4096 [--strict] \
    [--completion '{"id":"cli-request","pages":[4096]}'] [--json]

The tool only performs in-memory alignment and event-state calculations.
It never opens a block device or issues O_DIRECT, io_uring, AIO or read calls.
`;

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function parseCompletion(rawCompletion, index) {
  try {
    return JSON.parse(rawCompletion);
  } catch (error) {
    throw new Error(`--completion[${index}] is not valid JSON: ${error.message}`);
  }
}

function buildOneShotScenario(values) {
  for (const key of ['offset', 'buffer', 'length']) {
    if (values[key] === undefined) {
      throw new Error(`--${key} is required for a one-request check`);
    }
  }

  const blockSize = Number(values['block-size'] ?? 512);
  const pageSize = Number(values['page-size'] ?? 4096);
  const strict = Boolean(values.strict);
  const id = values.id ?? 'cli-request';
  const completionInputs = values.completion ?? [];
  const completions = completionInputs.map(parseCompletion);

  return {
    blockSize,
    pageSize,
    strict,
    queue: [
      {
        id,
        offset: Number(values.offset),
        buffer: Number(values.buffer),
        length: Number(values.length),
        blockSize,
        pageSize,
        strict,
      },
    ],
    completions,
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    args: process.argv.slice(2),
    options: {
      input: { type: 'string', short: 'i' },
      json: { type: 'boolean', default: false },
      'fail-on-residual': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      id: { type: 'string' },
      offset: { type: 'string' },
      buffer: { type: 'string' },
      length: { type: 'string' },
      'block-size': { type: 'string' },
      'page-size': { type: 'string' },
      strict: { type: 'boolean', default: false },
      completion: { type: 'string', multiple: true },
    },
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const inputPath = values.input ?? positionals[0];
  let scenarioInput;

  if (inputPath) {
    const raw = await readFile(inputPath, 'utf8');
    scenarioInput = JSON.parse(raw);
  } else if (values.offset !== undefined) {
    scenarioInput = buildOneShotScenario(values);
  } else {
    const raw = await readStdin();
    if (!raw.trim()) {
      throw new Error('Provide a scenario JSON path, JSON on stdin, or --offset/--buffer/--length');
    }
    scenarioInput = JSON.parse(raw);
  }

  const { report } = runScenario(scenarioInput);

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTextReport(report)}\n`);
  }

  if (values['fail-on-residual'] && report.residualReferences.length > 0) {
    return 1;
  }
  return 0;
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error) => {
    process.stderr.write(`direct-io-check: ${error.message}\n`);
    process.exitCode = 2;
  });
