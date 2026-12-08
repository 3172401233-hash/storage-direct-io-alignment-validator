export const DEFAULT_PAGE_SIZE = 4096;
export const DEFAULT_BLOCK_SIZE = 512;

export const RECOVERY_ACTIONS = Object.freeze({
  REALIGN_REQUEST: 'REALIGN_REQUEST',
  REALIGN_BUFFER: 'REALIGN_BUFFER',
  USE_BOUNCE_BUFFER: 'USE_BOUNCE_BUFFER',
  RETRY_ALIGNED: 'RETRY_ALIGNED',
  PUT_RESIDUAL_PAGES: 'PUT_RESIDUAL_PAGES',
  DROP_STALE_COMPLETION: 'DROP_STALE_COMPLETION',
  REQUEUE: 'REQUEUE',
});

export const RESIDUAL_REASONS = Object.freeze({
  EXPECTED_DIRECT_PAGE: 'expected_direct_page',
  MISALIGNED_PAGE_REFERENCE: 'misaligned_page_reference',
  PAGE_OUTSIDE_BUFFER: 'page_outside_buffer',
  PAGE_DESCRIPTOR_NOT_PAGE_ALIGNED: 'page_descriptor_not_page_aligned',
  COMPLETION_AFTER_FALLBACK: 'completion_after_fallback',
  STALE_DUPLICATE_COMPLETION: 'stale_duplicate_completion',
  ORPHAN_PAGE_REFERENCE: 'orphan_page_reference',
  ERROR_BUFFER_MISMATCH: 'error_buffer_mismatch',
});

export function isPowerOfTwo(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    return false;
  }
  const exact = BigInt(value);
  return (exact & (exact - 1n)) === 0n;
}

export function assertSafeNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
}

export function alignUp(value, granularity) {
  return Math.ceil(value / granularity) * granularity;
}

export function alignDown(value, granularity) {
  return Math.floor(value / granularity) * granularity;
}

export function roundUp(value, granularity) {
  return value + ((granularity - (value % granularity)) % granularity);
}

export function roundDown(value, granularity) {
  return value - (value % granularity);
}

function normalizeRequest(input) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('request must be an object');
  }

  const id = input.id ?? input.requestId;
  if (id === undefined || id === null || id === '') {
    throw new TypeError('request.id is required');
  }

  const {
    offset,
    buffer,
    length,
    blockSize,
    pageSize = DEFAULT_PAGE_SIZE,
    strict = false,
  } = input;

  assertSafeNonNegativeInteger(offset, 'request.offset');
  assertSafeNonNegativeInteger(buffer, 'request.buffer');
  assertSafeNonNegativeInteger(length, 'request.length');
  assertSafeNonNegativeInteger(blockSize, 'request.blockSize');
  assertSafeNonNegativeInteger(pageSize, 'request.pageSize');

  if (!isPowerOfTwo(blockSize)) {
    throw new RangeError(`blockSize must be a power of two, got ${String(blockSize)}`);
  }
  if (!isPowerOfTwo(pageSize)) {
    throw new RangeError(`pageSize must be a power of two, got ${String(pageSize)}`);
  }
  if (pageSize % blockSize !== 0) {
    throw new RangeError(
      `pageSize (${pageSize}) must be a multiple of blockSize (${blockSize})`,
    );
  }
  if (length === 0) {
    throw new RangeError('request.length must be greater than zero');
  }
  if (!Number.isSafeInteger(offset + length) || !Number.isSafeInteger(buffer + length)) {
    throw new RangeError('offset + length and buffer + length must remain safe integers');
  }

  return {
    id,
    offset,
    buffer,
    length,
    blockSize,
    pageSize,
    strict: Boolean(strict),
  };
}

function pageListForRange(start, end, pageSize) {
  const first = alignDown(start, pageSize);
  const last = alignUp(end, pageSize) - pageSize;
  const pages = [];

  for (let address = first; address <= last; address += pageSize) {
    if (!Number.isSafeInteger(address)) {
      throw new RangeError('page range exceeds safe integer range');
    }
    pages.push(address);
  }
  return pages;
}

function buildTransferSegments(offset, buffer, length, blockSize, pageSize) {
  const end = offset + length;
  const headBounce = blockSize - (offset % blockSize) === blockSize
    ? 0
    : blockSize - (offset % blockSize);
  const tailBounce = end % blockSize === 0 ? 0 : end % blockSize;
  const directStart = offset + headBounce;
  const directEnd = end - tailBounce;
  const directLength = Math.max(0, directEnd - directStart);

  const withAddresses = (segment) => ({
    ...segment,
    bufferAddress: buffer + segment.bufferOffset,
    bufferEndAddress: buffer + segment.bufferOffset + segment.length,
  });

  if (directLength === 0) {
    return {
      segments: [
        withAddresses({
          mode: 'bounce',
          reason: 'unaligned_single_block',
          region: 'whole',
          fileOffset: offset,
          fileEnd: end,
          bufferOffset: 0,
          length,
          alignedBlockBoundary: false,
          pageTailBounce: false,
        }),
      ],
      headBounce,
      tailBounce,
      directStart,
      directEnd,
      directLength,
    };
  }

  const segments = [];
  if (headBounce > 0) {
    segments.push(withAddresses({
      mode: 'bounce',
      reason: 'head_unaligned',
      region: 'head',
      fileOffset: offset,
      fileEnd: directStart,
      bufferOffset: 0,
      length: headBounce,
      alignedBlockBoundary: false,
      pageTailBounce: directStart % pageSize === 0,
    }));
  }

  segments.push(withAddresses({
    mode: 'direct',
    reason: 'aligned',
    region: 'middle',
    fileOffset: directStart,
    fileEnd: directEnd,
    bufferOffset: headBounce,
    length: directLength,
    alignedBlockBoundary: true,
    pageTailBounce: false,
  }));

  if (tailBounce > 0) {
    segments.push(withAddresses({
      mode: 'bounce',
      reason: 'tail_unaligned',
      region: 'tail',
      fileOffset: directEnd,
      fileEnd: end,
      bufferOffset: headBounce + directLength,
      length: tailBounce,
      alignedBlockBoundary: false,
      pageTailBounce: directEnd > 0 && directEnd % pageSize === 0,
    }));
  }

  return { segments, headBounce, tailBounce, directStart, directEnd, directLength };
}

export function normalizePageReferences(value) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError('completion pages must be an array');
  }

  return value.map((item, index) => {
    let address;
    if (typeof item === 'number') {
      address = item;
    } else if (typeof item === 'bigint') {
      if (item > BigInt(Number.MAX_SAFE_INTEGER) || item < BigInt(0)) {
        throw new RangeError(`completion page[${index}] is outside safe integer range`);
      }
      address = Number(item);
    } else if (typeof item === 'string' && item.trim() !== '') {
      address = Number(item.trim());
    } else if (item !== null && typeof item === 'object') {
      address = item.address ?? item.pageAddress ?? item.page ?? item.value;
    }

    if (!Number.isSafeInteger(address) || address < 0) {
      throw new TypeError(`completion page[${index}] must be a non-negative safe integer address`);
    }
    return address;
  });
}

export function normalizeError(error, event = {}) {
  if (error !== undefined && error !== null && typeof error === 'object') {
    return {
      code: error.code ?? event.code ?? 'EIO',
      errno: error.errno ?? event.errno ?? null,
      message: error.message ?? event.message ?? 'simulated asynchronous I/O error',
    };
  }
  if (typeof error === 'string') {
    return { code: error, errno: event.errno ?? null, message: error };
  }
  if (event.code !== undefined) {
    return {
      code: event.code,
      errno: event.errno ?? null,
      message: event.message ?? 'simulated asynchronous I/O error',
    };
  }
  return { code: 'EIO', errno: 5, message: 'simulated asynchronous I/O error' };
}

export function classifyRequest(request) {
  const req = normalizeRequest(request);
  const { id, offset, buffer, length, blockSize, pageSize, strict } = req;
  const end = offset + length;

  const offsetAligned = offset % blockSize === 0;
  const lengthAligned = length % blockSize === 0;
  const endAligned = end % blockSize === 0;
  const bufferBlockAligned = buffer % blockSize === 0;
  const bufferPageAligned = buffer % pageSize === 0;
  const bufferEndPageAligned = (buffer + length) % pageSize === 0;
  const spansPageBoundary = alignDown(buffer, pageSize)
    !== alignDown(buffer + length - 1, pageSize);

  const split = buildTransferSegments(offset, buffer, length, blockSize, pageSize);
  const {
    segments: geometricSegments,
    headBounce,
    tailBounce,
    directStart,
    directEnd,
    directLength,
  } = split;

  const violations = [];
  if (!offsetAligned) violations.push('offset_not_block_aligned');
  if (!lengthAligned) violations.push('length_not_block_aligned');
  if (!bufferBlockAligned) violations.push('buffer_not_block_aligned');

  const segments = bufferBlockAligned
    ? geometricSegments
    : geometricSegments.map((segment) => ({
      ...segment,
      mode: 'bounce',
      fallbackCause: segment.mode === 'direct'
        ? 'buffer_not_block_aligned'
        : segment.reason,
    }));

  const fallbackSegments = segments.filter((segment) => segment.mode === 'bounce');
  const fullyBuffered = !bufferBlockAligned || directLength === 0;
  const partialFallback = bufferBlockAligned
    && directLength > 0
    && fallbackSegments.length > 0;
  const trulyDirect = violations.length === 0;

  let fallback;
  if (bufferBlockAligned && fallbackSegments.length === 0) {
    fallback = 'none';
  } else if (!bufferBlockAligned || fullyBuffered) {
    fallback = 'full';
  } else {
    fallback = 'partial';
  }

  const recoveryActions = [];
  if (!bufferBlockAligned) {
    recoveryActions.push(RECOVERY_ACTIONS.REALIGN_BUFFER);
    recoveryActions.push(RECOVERY_ACTIONS.USE_BOUNCE_BUFFER);
    if (!offsetAligned || !lengthAligned) {
      recoveryActions.push(RECOVERY_ACTIONS.REALIGN_REQUEST);
    }
  } else if (fallbackSegments.length > 0) {
    recoveryActions.push(RECOVERY_ACTIONS.REALIGN_REQUEST);
  }

  const expectedDirectPages = bufferBlockAligned && directLength > 0
    ? pageListForRange(
      buffer + headBounce,
      buffer + headBounce + directLength,
      pageSize,
    )
    : [];

  const result = {
    id,
    offset,
    buffer,
    length,
    end,
    blockSize,
    pageSize,
    alignment: {
      offsetAligned,
      lengthAligned,
      endAligned,
      bufferBlockAligned,
      bufferPageAligned,
      bufferEndPageAligned,
      spansPageBoundary,
    },
    fallback,
    fullyBuffered,
    partialFallback,
    trulyDirect,
    strict,
    bouncedBytes: bufferBlockAligned
      ? (directLength === 0 ? length : headBounce + tailBounce)
      : length,
    directBytes: bufferBlockAligned ? directLength : 0,
    bufferedBytes: length - (bufferBlockAligned ? directLength : 0),
    headBounceBytes: headBounce,
    tailBounceBytes: tailBounce,
    directRange: directLength > 0
      ? { fileOffset: directStart, fileEnd: directEnd, length: directLength }
      : null,
    expectedDirectPages,
    segments,
    violations,
    error: null,
    recoveryActions,
  };

  if (strict && violations.length > 0) {
    result.fallback = 'error';
    result.fullyBuffered = false;
    result.partialFallback = false;
    result.trulyDirect = false;
    result.directBytes = 0;
    result.bufferedBytes = 0;
    result.bouncedBytes = 0;
    result.expectedDirectPages = [];
    result.error = {
      code: 'EINVAL',
      errno: 22,
      syscall: 'O_DIRECT read model',
      message: `unaligned O_DIRECT request rejected in strict mode: ${violations.join(', ')}`,
      violations,
    };
    result.recoveryActions = [
      RECOVERY_ACTIONS.REALIGN_REQUEST,
      RECOVERY_ACTIONS.RETRY_ALIGNED,
    ];
  }

  return result;
}

export function isResidualPage(classification, pageAddress) {
  if (!classification || typeof classification !== 'object') {
    throw new TypeError('classification is required');
  }
  assertSafeNonNegativeInteger(pageAddress, 'pageAddress');

  if (pageAddress % classification.pageSize !== 0) {
    return {
      residual: true,
      reason: RESIDUAL_REASONS.PAGE_DESCRIPTOR_NOT_PAGE_ALIGNED,
      pageAddress,
    };
  }

  if (classification.error || classification.expectedDirectPages.length === 0) {
    return {
      residual: true,
      reason: RESIDUAL_REASONS.COMPLETION_AFTER_FALLBACK,
      pageAddress,
    };
  }

  if (classification.expectedDirectPages.includes(pageAddress)) {
    return {
      residual: false,
      reason: RESIDUAL_REASONS.EXPECTED_DIRECT_PAGE,
      pageAddress,
    };
  }

  if (pageAddress < classification.buffer
    || pageAddress >= classification.buffer + classification.length) {
    return {
      residual: true,
      reason: RESIDUAL_REASONS.PAGE_OUTSIDE_BUFFER,
      pageAddress,
    };
  }

  return {
    residual: true,
    reason: RESIDUAL_REASONS.MISALIGNED_PAGE_REFERENCE,
    pageAddress,
  };
}
