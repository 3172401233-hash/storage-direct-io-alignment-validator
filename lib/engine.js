import {
  classifyRequest,
  isResidualPage,
  normalizePageReferences,
  normalizeError,
  RECOVERY_ACTIONS,
  RESIDUAL_REASONS,
  DEFAULT_PAGE_SIZE,
} from './alignment.js';

export class DirectIOQueue {
  #blockSize;
  #pageSize;
  #strict;
  #entries = new Map();
  #classifications = [];
  #events = [];
  #residualReferences = [];
  #recoveryActions = [];
  #nextRequestSequence = 0;
  #stats = {
    submitted: 0,
    accepted: 0,
    completed: 0,
    failed: 0,
    duplicateCompletions: 0,
    orphanEvents: 0,
    trulyDirect: 0,
    fallback: 0,
    strictRejections: 0,
    residualPageReferences: 0,
  };

  constructor(options = {}) {
    const { blockSize, pageSize = DEFAULT_PAGE_SIZE, strict = false } = options;
    if (!Number.isSafeInteger(blockSize) || blockSize <= 0) {
      throw new RangeError('blockSize is required and must be a positive safe integer');
    }
    this.#blockSize = blockSize;
    this.#pageSize = pageSize;
    this.#strict = Boolean(strict);
  }

  get blockSize() {
    return this.#blockSize;
  }

  get pageSize() {
    return this.#pageSize;
  }

  get strict() {
    return this.#strict;
  }

  get pendingCount() {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.state === 'inflight') {
        count += 1;
      }
    }
    return count;
  }

  #recordRecovery(action, target, detail = {}) {
    const entry = {
      seq: this.#events.length,
      action,
      target,
      detail,
    };
    this.#recoveryActions.push(entry);
    return entry;
  }

  #recordResidual(target, pageAddress, reason, detail = {}) {
    const entry = {
      seq: this.#events.length,
      target,
      pageAddress,
      reason,
      detail,
    };
    this.#residualReferences.push(entry);
    this.#stats.residualPageReferences += 1;
    this.#recordRecovery(RECOVERY_ACTIONS.PUT_RESIDUAL_PAGES, target, {
      pageAddress,
      reason,
    });
    return entry;
  }

  #recordEvent(type, payload) {
    const event = { seq: this.#events.length, type, ...payload };
    this.#events.push(event);
    return event;
  }

  submit(request) {
    if (request == null || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('queue request must be an object');
    }

    const id = request.id ?? request.requestId ?? `request-${++this.#nextRequestSequence}`;
    const classification = classifyRequest({
      blockSize: this.#blockSize,
      pageSize: this.#pageSize,
      strict: this.#strict,
      ...request,
      id,
    });

    this.#classifications.push(classification);
    this.#stats.submitted += 1;

    if (classification.error) {
      this.#stats.strictRejections += 1;
      this.#stats.failed += 1;
      this.#entries.set(classification.id, { state: 'rejected', classification });
      this.#recordEvent('reject', {
        id: classification.id,
        error: classification.error,
      });
      this.#recordRecovery(RECOVERY_ACTIONS.REALIGN_REQUEST, classification.id, {
        violations: classification.error.violations,
      });
      this.#recordRecovery(RECOVERY_ACTIONS.RETRY_ALIGNED, classification.id, {
        code: classification.error.code,
      });
      return { accepted: false, inflight: false, classification };
    }

    const existing = this.#entries.get(classification.id);
    if (existing) {
      const reason = existing.state === 'inflight'
        ? 'duplicate_inflight_submission'
        : 'resubmit_after_completion';
      this.#recordEvent('reject', { id: classification.id, reason });
      this.#recordRecovery(RECOVERY_ACTIONS.REQUEUE, classification.id, { reason });
      return {
        accepted: false,
        inflight: existing.state === 'inflight',
        reason,
        classification,
      };
    }

    this.#entries.set(classification.id, { state: 'inflight', classification });
    this.#stats.accepted += 1;
    if (classification.trulyDirect) {
      this.#stats.trulyDirect += 1;
    } else {
      this.#stats.fallback += 1;
    }

    this.#recordEvent('queue', {
      id: classification.id,
      trulyDirect: classification.trulyDirect,
      fallback: classification.fallback,
      directBytes: classification.directBytes,
      bufferedBytes: classification.bufferedBytes,
    });

    return { accepted: true, inflight: true, classification };
  }

  complete(event) {
    if (event == null || typeof event !== 'object') {
      throw new TypeError('completion event must be an object');
    }

    const id = event.id ?? event.requestId;
    if (id === undefined || id === null || id === '') {
      throw new TypeError('completion event requires an id');
    }

    const pages = normalizePageReferences(
      event.pages ?? event.pageAddresses ?? event.pageRefs ?? event.refs,
    );
    const bytes = Number.isSafeInteger(event.bytes)
      ? event.bytes
      : Number.isSafeInteger(event.length)
        ? event.length
        : null;
    const flags = event.flags ?? {};
    const stateEntry = this.#entries.get(id);
    const state = stateEntry?.state ?? 'unknown';
    const inflight = state === 'inflight' ? stateEntry.classification : null;
    const already = state === 'completed' ? stateEntry.classification : null;
    const rejected = state === 'rejected' ? stateEntry.classification : null;

    if (!inflight && !already && !rejected) {
      this.#stats.orphanEvents += 1;
      this.#recordEvent('orphan_completion', { id, pages });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'unknown_request',
      });
      for (const pageAddress of pages) {
        this.#recordResidual(id, pageAddress, 'orphan_page_reference', {
          reason: 'unknown_request',
        });
      }
      return { status: 'orphan', id, pages, residualPages: [] };
    }

    if (!inflight && already) {
      this.#stats.duplicateCompletions += 1;
      this.#recordEvent('duplicate_completion', { id, pages });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'duplicate_completion',
      });
      const residualPages = [];
      for (const pageAddress of pages) {
        const residual = this.#recordResidual(id, pageAddress, 'stale_duplicate_completion', {
          expectedDirectPages: already.expectedDirectPages,
        });
        residualPages.push({ pageAddress, reason: residual.reason });
      }
      return { status: 'duplicate', id, pages, residualPages };
    }

    if (!inflight && rejected) {
      this.#stats.orphanEvents += 1;
      this.#recordEvent('rejected_completion', {
        id,
        pages,
        error: rejected.error,
      });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'completion_for_rejected_request',
      });
      const residualPages = [];
      for (const pageAddress of pages) {
        const verdict = isResidualPage(rejected, pageAddress);
        if (verdict.residual) {
          this.#recordResidual(id, pageAddress, verdict.reason, {
            expectedDirectPages: rejected.expectedDirectPages,
          });
          residualPages.push({ pageAddress, reason: verdict.reason });
        }
      }
      return { status: 'rejected', id, pages, residualPages };
    }

    const residualPages = [];
    const seenPages = new Set();
    const duplicatePageDescriptors = [];

    for (const pageAddress of pages) {
      if (seenPages.has(pageAddress)) {
        duplicatePageDescriptors.push(pageAddress);
      }
      seenPages.add(pageAddress);

      const verdict = isResidualPage(inflight, pageAddress);
      if (verdict.residual) {
        residualPages.push({ pageAddress, reason: verdict.reason });
        this.#recordResidual(id, pageAddress, verdict.reason, {
          expectedDirectPages: inflight.expectedDirectPages,
        });
      }
    }

    const warnings = [];
    if (bytes !== null && bytes !== inflight.length) {
      warnings.push(bytes < inflight.length ? 'short_completion' : 'byte_count_mismatch');
    }
    if (duplicatePageDescriptors.length > 0) {
      warnings.push('duplicate_page_descriptor_in_completion');
    }

    inflight.completion = {
      pages,
      bytes,
      flags,
      residualPages,
      warnings,
      duplicatePageDescriptors,
    };
    stateEntry.state = 'completed';
    this.#stats.completed += 1;
    this.#recordEvent('completion', {
      id,
      bytes,
      flags,
      pages,
      residualPages: residualPages.map((entry) => entry.pageAddress),
      warnings,
      duplicatePageDescriptors,
    });

    return {
      status: residualPages.length > 0 ? 'completed_with_residual' : 'completed',
      id,
      pages,
      bytes,
      warnings,
      classification: inflight,
      residualPages,
    };
  }

  fail(event) {
    if (event == null || typeof event !== 'object') {
      throw new TypeError('error event must be an object');
    }

    const id = event.id ?? event.requestId;
    if (id === undefined || id === null || id === '') {
      throw new TypeError('error event requires an id');
    }

    const error = normalizeError(event.error, event);
    const pages = normalizePageReferences(
      event.pages ?? event.pageAddresses ?? event.pageRefs ?? event.refs,
    );
    const eventBuffer = Number.isSafeInteger(event.buffer)
      ? event.buffer
      : Number.isSafeInteger(event.bufferAddress)
        ? event.bufferAddress
        : null;
    const residualPages = [];

    const collectResidualPages = (classification) => {
      for (const pageAddress of pages) {
        const verdict = isResidualPage(classification, pageAddress);
        if (verdict.residual) {
          this.#recordResidual(id, pageAddress, verdict.reason, {
            eventType: 'error',
            expectedDirectPages: classification.expectedDirectPages,
            error: error.code,
          });
          residualPages.push({ pageAddress, reason: verdict.reason });
        }
      }
    };

    const recordBufferMismatch = (classification) => {
      if (eventBuffer === null) {
        return;
      }
      if (eventBuffer !== classification.buffer) {
        this.#recordResidual(id, eventBuffer, RESIDUAL_REASONS.ERROR_BUFFER_MISMATCH, {
          eventType: 'error',
          expectedBuffer: classification.buffer,
          error: error.code,
        });
        residualPages.push({
          pageAddress: eventBuffer,
          reason: RESIDUAL_REASONS.ERROR_BUFFER_MISMATCH,
        });
      }
    };

    const stateEntry = this.#entries.get(id);
    const state = stateEntry?.state ?? 'unknown';
    const inflight = state === 'inflight' ? stateEntry.classification : null;
    const already = state === 'completed' ? stateEntry.classification : null;
    const rejected = state === 'rejected' ? stateEntry.classification : null;

    if (!inflight && !already && !rejected) {
      this.#stats.orphanEvents += 1;
      this.#recordEvent('orphan_error', { id, error, pages, buffer: eventBuffer });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'unknown_request',
        error,
      });
      for (const pageAddress of pages) {
        this.#recordResidual(id, pageAddress, RESIDUAL_REASONS.ORPHAN_PAGE_REFERENCE, {
          eventType: 'error',
          reason: 'unknown_request',
          error: error.code,
        });
        residualPages.push({ pageAddress, reason: RESIDUAL_REASONS.ORPHAN_PAGE_REFERENCE });
      }
      if (eventBuffer !== null) {
        this.#recordResidual(id, eventBuffer, RESIDUAL_REASONS.ORPHAN_PAGE_REFERENCE, {
          eventType: 'error',
          reason: 'unknown_request_buffer',
          error: error.code,
        });
        residualPages.push({
          pageAddress: eventBuffer,
          reason: RESIDUAL_REASONS.ORPHAN_PAGE_REFERENCE,
        });
      }
      return { status: 'orphan', id, error, residualPages };
    }

    if (!inflight && already) {
      this.#stats.duplicateCompletions += 1;
      this.#recordEvent('duplicate_error', { id, error, pages, buffer: eventBuffer });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'late_error_after_completion',
        error,
      });
      collectResidualPages(already);
      recordBufferMismatch(already);
      return { status: 'duplicate', id, error, residualPages };
    }

    if (!inflight && rejected) {
      this.#stats.duplicateCompletions += 1;
      this.#recordEvent('duplicate_error', {
        id,
        error,
        pages,
        buffer: eventBuffer,
        rejected: true,
      });
      this.#recordRecovery(RECOVERY_ACTIONS.DROP_STALE_COMPLETION, id, {
        reason: 'late_error_after_strict_rejection',
        error,
      });
      collectResidualPages(rejected);
      recordBufferMismatch(rejected);
      return { status: 'duplicate', id, error, residualPages };
    }

    collectResidualPages(inflight);
    recordBufferMismatch(inflight);
    inflight.failedWith = error;
    inflight.failure = { error, pages, buffer: eventBuffer, residualPages };
    stateEntry.state = 'completed';
    this.#stats.failed += 1;
    this.#recordEvent('error', { id, error, pages, buffer: eventBuffer, residualPages });

    if (error.code === 'EINVAL') {
      this.#recordRecovery(RECOVERY_ACTIONS.REALIGN_REQUEST, id, { error });
      this.#recordRecovery(RECOVERY_ACTIONS.RETRY_ALIGNED, id, { error });
    } else {
      this.#recordRecovery(RECOVERY_ACTIONS.REQUEUE, id, { error });
    }

    return {
      status: residualPages.length > 0 ? 'failed_with_residual' : 'failed',
      id,
      error,
      classification: inflight,
      residualPages,
    };
  }

  processEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      throw new TypeError('event must be an object with a string type');
    }

    switch (event.type) {
      case 'queue':
      case 'submit':
        return this.submit(event.request ?? event);
      case 'completion':
      case 'complete':
        return this.complete(event);
      case 'error':
      case 'fail':
        return this.fail(event);
      default:
        throw new RangeError(`unknown event type: ${event.type}`);
    }
  }

  getClassification(id) {
    return this.#entries.get(id)?.classification ?? null;
  }

  getReport() {
    const inflightIds = [];
    const completedIds = [];
    const rejectedIds = [];
    const requestSummaries = [];
    for (const [id, entry] of this.#entries) {
      if (entry.state === 'inflight') {
        inflightIds.push(id);
      } else if (entry.state === 'rejected') {
        rejectedIds.push(id);
      } else {
        completedIds.push(id);
      }

      if (entry.state === 'completed') {
        const record = entry.classification;
        requestSummaries.push({
          id: record.id,
          trulyDirect: record.trulyDirect,
          fallback: record.fallback,
          directBytes: record.directBytes,
          bufferedBytes: record.bufferedBytes,
          bouncedBytes: record.bouncedBytes,
          expectedDirectPages: [...record.expectedDirectPages],
          violations: [...record.violations],
          error: record.error ?? null,
          failedWith: record.failedWith ?? null,
          failure: record.failure ?? null,
          completion: record.completion ?? null,
        });
      }
    }

    return {
      blockSize: this.#blockSize,
      pageSize: this.#pageSize,
      strict: this.#strict,
      stats: { ...this.#stats },
      inflight: inflightIds,
      completed: completedIds,
      rejected: rejectedIds,
      classifications: this.#classifications,
      requests: requestSummaries,
      events: this.#events,
      residualReferences: this.#residualReferences,
      recoveryActions: this.#recoveryActions,
    };
  }
}

export function runSimulation({
  blockSize,
  pageSize = DEFAULT_PAGE_SIZE,
  strict = false,
  requests = [],
  events = [],
} = {}) {
  const queue = new DirectIOQueue({ blockSize, pageSize, strict });
  const results = requests.map((request) => queue.submit(request));
  const eventResults = events.map((event) => queue.processEvent(event));
  return { results, eventResults, report: queue.getReport() };
}
