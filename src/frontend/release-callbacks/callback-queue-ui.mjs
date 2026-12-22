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
