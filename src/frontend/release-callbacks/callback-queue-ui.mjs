const NO_CALLBACK_RECORD_ERROR =
  'No callback record exists for this customer issue.';

export function getCallbackQueueRows(data, workflowsByIssueId = {}) {
  const issues = Array.isArray(data?.customerIssues) ? data.customerIssues : [];
  const queueEntries = Array.isArray(data?.callbackQueue) ? data.callbackQueue : [];
  const queueEntryByKey = new Map(queueEntries.map((entry) => [entry.key, entry]));
  const queuePositionByKey = new Map(
    queueEntries.map((entry, index) => [entry.key, index])
  );

  return issues
    .slice()
    .sort((left, right) => {
      const leftPosition = queuePositionByKey.get(left.key);
      const rightPosition = queuePositionByKey.get(right.key);
      if (leftPosition !== undefined && rightPosition !== undefined) {
        return leftPosition - rightPosition;
      }
      if (leftPosition !== undefined) return -1;
      if (rightPosition !== undefined) return 1;
      return String(left.key || '').localeCompare(String(right.key || ''));
    })
    .map((issue) => {
      const queueEntry = queueEntryByKey.get(issue.key);
      const hasIssueId = issue.id !== undefined && issue.id !== null;
      const lookup = hasIssueId ? workflowsByIssueId[String(issue.id)] : null;
      const noRecord = lookup?.error === NO_CALLBACK_RECORD_ERROR;

      return {
        ...issue,
        priority: queueEntry?.priority ?? issue.priority ?? null,
        priorityRank: queueEntry?.priorityRank ?? null,
        priorityReason: queueEntry?.priorityReason ?? null,
        workflow: lookup?.record || null,
        auditHistory: Array.isArray(lookup?.auditHistory) ? lookup.auditHistory : [],
        workflowLoaded: lookup?.loaded === true || noRecord,
        workflowError: !hasIssueId
          ? 'Jira did not provide an issue ID; the workflow record cannot be loaded.'
          : lookup?.error && !noRecord
            ? lookup.error
            : '',
      };
    });
}

export function getCallbackActionAvailability({
  issue,
  workflow,
  workflowLoaded,
  workflowError,
  canManage,
  busy = false,
}) {
  const ready = issue?.callbackEligibility?.readinessState === 'eligible' &&
    issue?.verdict === 'Fix Released';
  const stage = workflow?.lifecycleStage;
  const allowed = canManage === true &&
    workflowLoaded === true &&
    !workflowError &&
    !busy;

  return {
    canCreate: allowed && ready && !workflow,
    canPrepareDraft: allowed && Boolean(workflow) &&
      ['Ready', 'Draft prepared', 'Approved'].includes(stage),
    canApprove: allowed && stage === 'Draft prepared',
    canRecordContact: allowed && stage === 'Approved',
    canRecordResolution: allowed && stage === 'Contacted',
  };
}

export function getCallbackReadinessLabel(readinessState) {
  const labels = {
    eligible: 'Ready',
    ineligible: 'Not eligible',
    unverified: 'Unverified',
  };
  return labels[readinessState] || 'Unable to verify';
}

export function hasUnsavedCallbackDraft(workflow, draftContent) {
  return Boolean(workflow) &&
    ['Draft prepared', 'Approved'].includes(workflow.lifecycleStage) &&
    draftContent !== workflow.draftContent;
}

export function getCallbackEvidenceWarning(issue, workflow, auditHistory = []) {
  const latestEvent = auditHistory[auditHistory.length - 1];
  if (latestEvent?.eventType === 'CALLBACK_APPROVAL_INVALIDATED') {
    return latestEvent.details?.reason ||
      'Release evidence changed. The previous approval was invalidated; prepare and approve a new draft.';
  }

  if (
    workflow?.evidenceFingerprint &&
    issue?.callbackEvidenceFingerprint &&
    workflow.evidenceFingerprint !== issue.callbackEvidenceFingerprint
  ) {
    return 'Live release evidence differs from the saved callback snapshot. The backend will block transitions and may invalidate an existing approval; reconcile the evidence and prepare a new draft if required.';
  }

  if (
    workflow &&
    issue?.callbackEligibility?.readinessState !== 'eligible'
  ) {
    return `Current release evidence is ${getCallbackReadinessLabel(
      issue?.callbackEligibility?.readinessState
    ).toLowerCase()}: ${issue?.callbackEligibility?.readinessReason || 'readiness could not be verified.'}`;
  }

  if (workflow?.lifecycleStage === 'Approved') {
    return 'Approval applies only to this draft revision and release-evidence snapshot. The backend revalidates evidence before every transition; changed evidence invalidates approval.';
  }

  return '';
}

export function isCallbackEvidenceWarning(message) {
  return typeof message === 'string' &&
    /approval was invalidated|release evidence changed|current release evidence|callback transition blocked/i
      .test(message);
}

export function assertCallbackMutationSucceeded(result, operation) {
  if (!result || result.error || result.ok !== true) {
    throw new Error(result?.error || `Could not ${operation} the callback.`);
  }
}

export function isRowEligibleForFollowUp(row) {
  return row?.callbackEligibility?.readinessState === 'eligible'
    && row?.verdict === 'Fix Released';
}

const SIMULATED_OR_UNCONFIRMED_NOTE_PATTERN =
  /\b(simulated|not an actual customer interaction|await customer confirmation|demo data)\b/i;

export function getLifecycleConsistencyWarning(row) {
  const stage = row?.workflow?.lifecycleStage;
  if (!['Contacted', 'Customer resolved'].includes(stage)) return '';
  const history = Array.isArray(row?.auditHistory) ? row.auditHistory : [];
  const flagged = history.some((event) => {
    if (!['CUSTOMER_CONTACT_RECORDED', 'CUSTOMER_RESOLVED'].includes(event?.eventType)) {
      return false;
    }
    const note = event?.details?.contactNote || event?.details?.resolutionNote || '';
    return typeof note === 'string' && SIMULATED_OR_UNCONFIRMED_NOTE_PATTERN.test(note);
  });
  if (!flagged) return '';
  return 'Persisted lifecycle history contains simulated or unconfirmed notes. Do not treat this record as verified customer confirmation; inspect the audit trail before relying on it.';
}

export function getCallbackStatusPresentation(row) {
  const stage = row?.workflow?.lifecycleStage;
  if (stage === 'Customer resolved') {
    if (getLifecycleConsistencyWarning(row)) {
      return {
        key: 'completed',
        label: 'Customer resolved (unverified note)',
        appearance: 'moved',
      };
    }
    return { key: 'completed', label: 'Completed', appearance: 'success' };
  }
  if (stage === 'Contacted') {
    return { key: 'awaiting-customer', label: 'Awaiting customer response', appearance: 'inprogress' };
  }
  if (stage === 'Approved') {
    return { key: 'ready', label: 'Approved — ready to contact', appearance: 'success' };
  }
  if (stage === 'Draft prepared') {
    return { key: 'awaiting-approval', label: 'Awaiting approval', appearance: 'moved' };
  }
  if (isRowEligibleForFollowUp(row)) {
    return { key: 'ready', label: 'Ready for follow-up', appearance: 'success' };
  }
  return { key: 'needs-attention', label: 'Evidence incomplete', appearance: 'moved' };
}

export function getCallbackQueueMetrics(rows = []) {
  let readyForFollowUp = 0;
  let awaitingApproval = 0;
  let awaitingCustomerConfirmation = 0;
  let completed = 0;
  let needsAttention = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    const status = getCallbackStatusPresentation(row);
    if (status.key === 'completed') {
      completed += 1;
    } else if (status.key === 'awaiting-customer') {
      awaitingCustomerConfirmation += 1;
    } else if (status.key === 'awaiting-approval') {
      awaitingApproval += 1;
    } else if (status.key === 'ready') {
      readyForFollowUp += 1;
    } else {
      needsAttention += 1;
    }
  }

  return {
    total: Array.isArray(rows) ? rows.length : 0,
    readyForFollowUp,
    awaitingApproval,
    awaitingCustomerConfirmation,
    completed,
    needsAttention,
  };
}

const PRIORITY_ORDER = new Map([
  ['highest', 0],
  ['blocker', 1],
  ['critical', 2],
  ['high', 3],
  ['major', 4],
  ['medium', 5],
  ['normal', 6],
  ['minor', 7],
  ['low', 8],
  ['trivial', 9],
  ['lowest', 10],
]);

const READINESS_ORDER = new Map([
  ['eligible', 0],
  ['ineligible', 1],
  ['unverified', 2],
]);

const VERDICT_ORDER = new Map([
  ['Fix Released', 0],
  ['Released', 0],
  ['Partial', 1],
  ['Not Released', 2],
  ['Unverified', 3],
]);

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function getRowLastActivityMs(row) {
  let latest = 0;
  const history = Array.isArray(row?.auditHistory) ? row.auditHistory : [];
  for (const event of history) {
    const ms = parseTimestampMs(event?.recordedAtMs);
    if (ms > latest) latest = ms;
  }
  for (const candidate of [
    row?.workflow?.updatedAtMs,
    row?.workflow?.approvalAtMs,
    row?.workflow?.createdAtMs,
  ]) {
    const ms = parseTimestampMs(candidate);
    if (ms > latest) latest = ms;
  }
  return latest;
}

function getPrioritySortRank(row) {
  const rawPriority = typeof row?.priority === 'string' ? row.priority.trim().toLowerCase() : '';
  if (rawPriority && PRIORITY_ORDER.has(rawPriority)) {
    return { category: 0, rank: PRIORITY_ORDER.get(rawPriority), name: rawPriority };
  }
  if (rawPriority) {
    return { category: 1, rank: 0, name: rawPriority };
  }
  if (Number.isInteger(row?.priorityRank) && row.priorityRank > 0) {
    return { category: 0, rank: row.priorityRank, name: '' };
  }
  return { category: 2, rank: 0, name: '' };
}

function compareRowsByPriority(left, right) {
  const leftPriority = getPrioritySortRank(left);
  const rightPriority = getPrioritySortRank(right);
  if (leftPriority.category !== rightPriority.category) {
    return leftPriority.category - rightPriority.category;
  }
  if (leftPriority.rank !== rightPriority.rank) {
    return leftPriority.rank - rightPriority.rank;
  }
  if (leftPriority.name !== rightPriority.name) {
    return leftPriority.name.localeCompare(rightPriority.name);
  }
  return String(left?.key || '').localeCompare(String(right?.key || ''));
}

function compareRowsByReadiness(left, right) {
  const leftReadiness = READINESS_ORDER.get(left?.callbackEligibility?.readinessState) ?? 3;
  const rightReadiness = READINESS_ORDER.get(right?.callbackEligibility?.readinessState) ?? 3;
  if (leftReadiness !== rightReadiness) {
    return leftReadiness - rightReadiness;
  }
  const leftVerdict = VERDICT_ORDER.get(left?.verdict) ?? 4;
  const rightVerdict = VERDICT_ORDER.get(right?.verdict) ?? 4;
  if (leftVerdict !== rightVerdict) {
    return leftVerdict - rightVerdict;
  }
  return compareRowsByPriority(left, right);
}

export function getRowOutstandingVerification(row) {
  const items = [];
  const fixes = Array.isArray(row?.fixes) ? row.fixes : [];
  const confirmedFixes = fixes.filter((fix) => fix.confirmed === true);

  if (confirmedFixes.length === 0) {
    items.push('Confirm the linked engineering fix.');
  } else {
    for (const fix of confirmedFixes) {
      const attestation = fix.completionAttestationStatus || 'missing';
      if (attestation !== 'active') {
        items.push(`${fix.key}: completion attestation is ${attestation}.`);
      }
      const hasReleased = Array.isArray(fix.fixVersions)
        && fix.fixVersions.some((version) => version.released === true);
      if (!hasReleased) {
        items.push(`${fix.key}: no Fix Version marked Released.`);
      }
    }
  }

  const stage = row?.workflow?.lifecycleStage;
  if (stage !== 'Customer resolved') {
    if (isRowEligibleForFollowUp(row) && !row?.workflow) {
      items.push('Create callback record and prepare draft.');
    } else if (stage === 'Ready') {
      items.push('Prepare customer response draft.');
    } else if (stage === 'Draft prepared') {
      items.push('Project administrator approval required.');
    } else if (stage === 'Approved') {
      items.push('Verify production rollout and contact customer.');
    } else if (stage === 'Contacted') {
      items.push('Awaiting customer confirmation of resolution.');
    }
  }

  return items;
}

export function formatCallbackActor(actor, fallback = 'Project administrator') {
  if (typeof actor !== 'string' || !actor.trim()) return fallback;
  const trimmed = actor.trim();
  if (/^[0-9a-f:-]{16,}$/i.test(trimmed) || trimmed.startsWith('557058:')) {
    return fallback;
  }
  return trimmed;
}

export function filterAndSortCallbackQueueRows(rows = [], {
  filter = 'all',
  search = '',
  sortBy = 'priority',
} = {}) {
  const query = typeof search === 'string' ? search.trim().toLowerCase() : '';
  const filtered = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (query) {
      const keyMatch = String(row.key || '').toLowerCase().includes(query);
      const summaryMatch = String(row.summary || '').toLowerCase().includes(query);
      if (!keyMatch && !summaryMatch) return false;
    }

    if (filter === 'all') return true;
    const status = getCallbackStatusPresentation(row);
    return status.key === filter;
  });

  return filtered.slice().sort((left, right) => {
    if (sortBy === 'priority') {
      return compareRowsByPriority(left, right);
    }
    if (sortBy === 'recent') {
      const rightMs = getRowLastActivityMs(right);
      const leftMs = getRowLastActivityMs(left);
      if (rightMs !== leftMs) {
        return rightMs - leftMs;
      }
      return compareRowsByPriority(left, right);
    }
    if (sortBy === 'readiness') {
      return compareRowsByReadiness(left, right);
    }
    return compareRowsByPriority(left, right);
  });
}
