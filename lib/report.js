export function buildSummary(report) {
  const stats = report.stats ?? {};
  const residualCompletions = (report.events ?? [])
    .filter((event) => event.type === 'completion')
    .filter((event) => Array.isArray(event.residualPages) && event.residualPages.length > 0)
    .length;

  return {
    submissionAttempts: stats.submitted ?? 0,
    acceptedRequests: stats.accepted ?? 0,
    directRequests: stats.trulyDirect ?? 0,
    fallbackRequests: stats.fallback ?? 0,
    strictRejections: stats.strictRejections ?? 0,
    completedRequests: stats.completed ?? 0,
    completionsWithResidual: residualCompletions,
    failedRequests: stats.failed ?? 0,
    duplicateEvents: stats.duplicateCompletions ?? 0,
    orphanEvents: stats.orphanEvents ?? 0,
    residualReferences: (report.residualReferences ?? []).length,
    recoveryActionEvents: (report.recoveryActions ?? []).length,
    pendingRequests: (report.inflight ?? []).length,
  };
}

export function buildFallbacks(report) {
  const fallbacks = [];

  for (const classification of report.classifications ?? []) {
    if (classification.fallback === 'error') {
      fallbacks.push({
        kind: 'strict_einval_rejection',
        requestId: classification.id,
        mode: 'error',
        causes: classification.error?.violations ?? classification.violations,
        code: classification.error?.code ?? 'EINVAL',
        errno: classification.error?.errno ?? 22,
        offset: classification.offset,
        buffer: classification.buffer,
        length: classification.length,
        blockSize: classification.blockSize,
        pageSize: classification.pageSize,
        directBytes: 0,
        bufferedBytes: 0,
        recoveryActions: classification.recoveryActions,
      });
      continue;
    }

    if (classification.fallback === 'partial' || classification.fallback === 'full') {
      fallbacks.push({
        kind: 'implicit_buffered_fallback',
        requestId: classification.id,
        mode: classification.fallback,
        causes: classification.violations,
        offset: classification.offset,
        buffer: classification.buffer,
        length: classification.length,
        blockSize: classification.blockSize,
        pageSize: classification.pageSize,
        headBytes: classification.headBounceBytes,
        tailBytes: classification.tailBounceBytes,
        directBytes: classification.directBytes,
        bufferedBytes: classification.bufferedBytes,
        bounceSegments: (classification.segments ?? [])
          .filter((segment) => segment.mode === 'bounce')
          .map((segment) => ({
            reason: segment.reason,
            region: segment.region ?? null,
            fileOffset: segment.fileOffset,
            fileEnd: segment.fileEnd,
            bufferOffset: segment.bufferOffset,
            length: segment.length,
            pageTailBounce: Boolean(segment.pageTailBounce),
          })),
        recoveryActions: classification.recoveryActions,
      });
    }
  }

  for (const event of report.events ?? []) {
    if (event.type === 'error' && event.error) {
      fallbacks.push({
        kind: 'runtime_error',
        requestId: event.id,
        mode: 'runtime_error',
        code: event.error.code,
        errno: event.error.errno,
        message: event.error.message,
        recoveryActions: event.error.code === 'EINVAL'
          ? ['REALIGN_REQUEST', 'RETRY_ALIGNED']
          : ['REQUEUE'],
      });
    }
  }

  return fallbacks;
}

export function buildRecoveryPlan(report) {
  const eventGroups = new Map();

  for (const action of report.recoveryActions ?? []) {
    let group = eventGroups.get(action.action);
    if (!group) {
      group = { action: action.action, count: 0, targets: [], reasons: [] };
      eventGroups.set(action.action, group);
    }
    group.count += 1;
    if (action.target !== undefined && action.target !== null && !group.targets.includes(action.target)) {
      group.targets.push(action.target);
    }
    const reason = action.detail?.reason ?? action.detail?.code;
    if (reason !== undefined && reason !== null && !group.reasons.includes(String(reason))) {
      group.reasons.push(String(reason));
    }
  }

  const requestRecommendations = [];
  const seenRecommendations = new Set();
  for (const classification of report.classifications ?? []) {
    for (const action of classification.recoveryActions ?? []) {
      const key = `${classification.id}\0${action}`;
      if (seenRecommendations.has(key)) continue;
      seenRecommendations.add(key);
      requestRecommendations.push({
        target: classification.id,
        action,
        source: 'classification',
      });
    }
  }

  return {
    eventActions: [...eventGroups.values()],
    requestRecommendations,
  };
}

export function formatTextReport(report) {
  const summary = report.summary ?? buildSummary(report);
  const fallbacks = report.fallbacks ?? buildFallbacks(report);
  const recoveryPlan = report.recoveryPlan ?? buildRecoveryPlan(report);
  const lines = [];

  lines.push('O_DIRECT 对齐与异步完成报告');
  lines.push('纯内存建模：不打开文件或块设备，不调用 read/io_uring/AIO。');
  lines.push(
    `配置: blockSize=${report.blockSize} pageSize=${report.pageSize} strict=${report.strict ? 'true' : 'false'}`,
  );
  lines.push(
    [
      `提交尝试=${summary.submissionAttempts}`,
      `受理=${summary.acceptedRequests}`,
      `真正direct=${summary.directRequests}`,
      `回退=${summary.fallbackRequests}`,
      `strict拒绝=${summary.strictRejections}`,
      `完成=${summary.completedRequests}`,
      `残留完成=${summary.completionsWithResidual}`,
      `失败=${summary.failedRequests}`,
      `重复事件=${summary.duplicateEvents}`,
      `孤儿=${summary.orphanEvents}`,
      `残留引用=${summary.residualReferences}`,
      `待处理=${summary.pendingRequests}`,
    ].join('  '),
  );

  lines.push('');
  lines.push('请求判定:');
  if ((report.classifications ?? []).length === 0) {
    lines.push('- 无请求');
  }
  for (const request of report.classifications ?? []) {
    const state = request.error
      ? `REJECTED ${request.error.code}`
      : request.trulyDirect
        ? 'DIRECT'
        : `FALLBACK ${request.fallback}`;
    const pages = request.expectedDirectPages.length > 0
      ? request.expectedDirectPages.join(',')
      : '-';
    lines.push(
      `- ${request.id}: ${state} | offset=${request.offset} buffer=${request.buffer} length=${request.length} direct=${request.directBytes} buffered=${request.bufferedBytes} expectedPages=${pages}`,
    );
    if (request.violations.length > 0) {
      lines.push(`  violations: ${request.violations.join(', ')}`);
    }
  }

  lines.push('');
  lines.push('错误回退:');
  if (fallbacks.length === 0) {
    lines.push('- 无');
  }
  for (const item of fallbacks) {
    const details = [
      `kind=${item.kind}`,
      `mode=${item.mode}`,
      item.code ? `code=${item.code}` : null,
      item.causes?.length ? `causes=${item.causes.join(',')}` : null,
      item.directBytes !== undefined ? `direct=${item.directBytes}` : null,
      item.bufferedBytes !== undefined ? `buffered=${item.bufferedBytes}` : null,
    ].filter(Boolean).join(' ');
    lines.push(`- ${item.requestId}: ${details}`);
  }

  lines.push('');
  lines.push('残留引用:');
  if ((report.residualReferences ?? []).length === 0) {
    lines.push('- 无');
  }
  for (const reference of report.residualReferences ?? []) {
    lines.push(
      `- seq=${reference.seq} target=${reference.target} page=${reference.pageAddress} reason=${reference.reason}`,
    );
  }

  lines.push('');
  lines.push('恢复动作:');
  if (recoveryPlan.eventActions.length === 0 && recoveryPlan.requestRecommendations.length === 0) {
    lines.push('- 无');
  }
  for (const group of recoveryPlan.eventActions) {
    lines.push(
      `- ${group.action}: count=${group.count} targets=${group.targets.join(',') || '-'} reasons=${group.reasons.join(',') || '-'}`,
    );
  }
  for (const recommendation of recoveryPlan.requestRecommendations) {
    lines.push(`- request ${recommendation.target}: ${recommendation.action}`);
  }

  lines.push('');
  lines.push('事件审计:');
  for (const event of report.events ?? []) {
    const suffix = event.reason ?? event.status ?? event.error?.code ?? '';
    lines.push(`#${event.seq} ${event.type}${event.id ? ` id=${event.id}` : ''}${suffix ? ` ${suffix}` : ''}`);
  }

  return lines.join('\n');
}
