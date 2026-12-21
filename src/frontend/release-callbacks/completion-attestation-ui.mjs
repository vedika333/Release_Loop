const EDITABLE_COMPLETION_STATUSES = new Set([
  'active',
  'stale',
  'missing',
  'revoked',
]);

export function getCompletionControlState({
  confirmed,
  status,
  canManage,
  permissionStatus,
}) {
  const showSection = confirmed === true;
  const showControls = showSection &&
    canManage === true &&
    EDITABLE_COMPLETION_STATUSES.has(status);

  let unavailableReason = null;
  if (!showSection) {
    unavailableReason =
      'Confirm this linked engineering issue as an actual fix before completion can be approved.';
  } else if (canManage !== true) {
    if (permissionStatus === 'denied') {
      unavailableReason =
        'Project administrator permission is required to approve or revoke completion evidence.';
    } else if (permissionStatus === 'unavailable') {
      unavailableReason =
        'Project administrator permission could not be verified. Refresh or contact a Jira administrator.';
    } else {
      unavailableReason =
        'Completion controls are unavailable until project administrator permission is verified.';
    }
  } else if (showSection && !showControls) {
    unavailableReason =
      'Completion controls are disabled until the saved evidence state can be verified.';
  }

  return {
    showSection,
    showControls,
    showRevoke: showControls && ['active', 'stale'].includes(status),
    unavailableReason,
  };
}

export function assertCompletionMutationSucceeded(result, operation) {
  if (!result || result.error || result.ok !== true) {
    throw new Error(
      result?.error || `Could not ${operation} completion evidence.`
    );
  }
}
