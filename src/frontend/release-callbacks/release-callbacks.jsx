import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Label,
  SectionMessage,
  Spinner,
  Stack,
  TextArea,
  Textfield,
  Text,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import {
  assertCompletionMutationSucceeded,
  getCompletionControlState,
} from './completion-attestation-ui.mjs';
import CallbackQueue from './callback-queue.jsx';

const getErrorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

const withTimeout = (promise, timeoutMs, message) => {
  let timeoutId;
  const timeout = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
};

const CONTEXT_TIMEOUT_MS = 10_000;
const INVOCATION_TIMEOUT_MS = 25_000;

const getCompletionStatusLabel = (status) => {
  const labels = {
    active: 'Approved and current',
    stale: 'Stale - Jira issue or link data changed; re-attestation is required',
    missing: 'Not approved',
    revoked: 'Revoked',
    invalid: 'Invalid - manual review is required',
    unavailable: 'Unable to verify',
  };
  return labels[status] || 'Unable to verify';
};

const IssuePanelApp = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmationError, setConfirmationError] = useState('');
  const [completionError, setCompletionError] = useState('');
  const [completionSuccess, setCompletionSuccess] = useState('');
  const [completionNoticeAppearance, setCompletionNoticeAppearance] = useState('confirmation');
  const [classificationError, setClassificationError] = useState('');
  const [classificationSuccess, setClassificationSuccess] = useState('');
  const [completionInputs, setCompletionInputs] = useState({});
  const [currentIssueKey, setCurrentIssueKey] = useState('');
  const [issueContextError, setIssueContextError] = useState('');
  const [issueEvidence, setIssueEvidence] = useState(null);
  const [issueEvidenceError, setIssueEvidenceError] = useState('');
  const [issueEvidenceLoading, setIssueEvidenceLoading] = useState(false);
  const [classificationUpdating, setClassificationUpdating] = useState('');
  const [updating, setUpdating] = useState('');
  const [completionUpdating, setCompletionUpdating] = useState({});
  const completionInFlight = useRef(new Set());
  const issueContextKey = useRef('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = issueContextKey.current
        ? await invoke('getCallbackData', { issueKey: issueContextKey.current })
        : await invoke('getCallbackData');
      if (!result || result.error) {
        throw new Error(result?.error || 'The resolver returned no callback data.');
      }
      setData(result);
      return true;
    } catch (loadError) {
      setError(getErrorMessage(loadError));
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  const loadIssueEvidence = useCallback(async (issueKey) => {
    setIssueEvidenceLoading(true);
    setIssueEvidenceError('');
    try {
      const result = await withTimeout(
        invoke('getIssueEvidence', { issueKey }),
        INVOCATION_TIMEOUT_MS,
        `Timed out while fetching Jira evidence for ${issueKey}.`
      );
      if (!result || result.error) {
        throw new Error(result?.error || 'The resolver returned no Jira evidence.');
      }
      if (!Array.isArray(result.linkedIssues)) {
        throw new Error('The resolver returned an unexpected evidence response.');
      }
      setIssueEvidence(result);
    } catch (loadError) {
      setIssueEvidenceError(getErrorMessage(loadError));
      setIssueEvidence(null);
    } finally {
      setIssueEvidenceLoading(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const initialize = async () => {
      let issueKey = '';
      try {
        const context = await withTimeout(
          view.getContext(),
          CONTEXT_TIMEOUT_MS,
          'Timed out while reading the Jira issue context.'
        );
        issueKey = context?.extension?.issue?.key || '';
      } catch (contextError) {
        setIssueContextError(getErrorMessage(contextError));
      }

      if (!mounted) return;
      issueContextKey.current = issueKey;
      setCurrentIssueKey(issueKey);

      await Promise.all([
        loadData(),
        issueKey ? loadIssueEvidence(issueKey) : Promise.resolve(),
      ]);
    };

    void initialize();
    return () => {
      mounted = false;
    };
  }, [loadData, loadIssueEvidence]);

  const refreshData = async () => {
    await Promise.all([
      loadData(),
      currentIssueKey
        ? loadIssueEvidence(currentIssueKey)
        : Promise.resolve(),
    ]);
  };

  const updateConfirmation = async (issue, fix) => {
    const actionKey = `${issue.key}:${fix.key}`;
    setUpdating(actionKey);
    setConfirmationError('');
    try {
      const result = await invoke('setFixConfirmation', {
        customerIssueKey: issue.key,
        fixIssueKey: fix.key,
        confirmed: !fix.confirmed,
      });
      if (!result || result.error) {
        throw new Error(result?.error || 'Could not save the fix confirmation.');
      }
      await loadData();
    } catch (updateError) {
      setConfirmationError(getErrorMessage(updateError));
    } finally {
      setUpdating('');
    }
  };

  const updateCompletionInput = (actionKey, field, value) => {
    setCompletionInputs((current) => ({
      ...current,
      [actionKey]: {
        ...current[actionKey],
        [field]: value,
      },
    }));
    setCompletionError('');
    setCompletionSuccess('');
    setCompletionNoticeAppearance('confirmation');
  };

  const updateCompletionAttestation = async (issue, fix, revoke = false) => {
    const actionKey = `${issue.key}:${fix.key}`;
    if (completionInFlight.current.has(actionKey)) return;

    const input = completionInputs[actionKey] || {};
    const evidenceReference = input.evidenceReference?.trim() || '';
    const evidenceExplanation = input.evidenceExplanation?.trim() || '';
    const reason = input.revocationReason?.trim() || '';

    if (revoke && !reason) {
      setCompletionError('Provide a reason before revoking completion approval.');
      return;
    }
    if (!revoke && !evidenceReference && !evidenceExplanation) {
      setCompletionError('Provide an evidence reference or explanation before approving completion.');
      return;
    }

    completionInFlight.current.add(actionKey);
    setCompletionUpdating((current) => ({ ...current, [actionKey]: true }));
    setCompletionError('');
    setCompletionSuccess('');
    try {
      const result = await invoke(
        revoke ? 'revokeCompletionAttestation' : 'setCompletionAttestation',
        revoke
          ? {
            customerIssueKey: issue.key,
            fixIssueKey: fix.key,
            reason,
          }
          : {
            customerIssueKey: issue.key,
            fixIssueKey: fix.key,
            evidenceReference,
            evidenceExplanation,
          }
      );
      assertCompletionMutationSucceeded(result, revoke ? 'revoke' : 'approve');

      const refreshed = await loadData();
      setCompletionNoticeAppearance(refreshed ? 'confirmation' : 'warning');
      setCompletionSuccess(refreshed
        ? `Completion ${revoke ? 'approval revoked' : 'approved'} for ${fix.key}.`
        : 'The resolver reported the update saved, but the latest evidence could not be refreshed. Refresh before relying on this status.');
    } catch (updateError) {
      const message = getErrorMessage(updateError);
      setCompletionError(message);
      await loadData();
      setCompletionError(message);
    } finally {
      completionInFlight.current.delete(actionKey);
      setCompletionUpdating((current) => {
        const next = { ...current };
        delete next[actionKey];
        return next;
      });
    }
  };

  const updateCustomerDesignation = async (issue) => {
    const isCustomerReported = issue.designation !== 'customer-reported';
    setClassificationUpdating(issue.key);
    setClassificationError('');
    setClassificationSuccess('');
    try {
      const result = await invoke('setCustomerIssueDesignation', {
        issueKey: issue.key,
        isCustomerReported,
      });
      if (!result || result.error) {
        throw new Error(result?.error || 'Could not save the customer issue designation.');
      }
      const refreshed = await loadData();
      setClassificationSuccess(refreshed
        ? `${issue.key} ${isCustomerReported ? 'designated as customer-reported' : 'removed from customer-reported issues'}.`
        : 'The designation was saved, but the latest data could not be refreshed. Refresh before relying on the displayed classification.');
    } catch (saveError) {
      setClassificationError(getErrorMessage(saveError));
    } finally {
      setClassificationUpdating('');
    }
  };

  const canManageCompletion = data?.completionAttestationPermission?.canManage === true;
  const permissionStatus = data?.completionAttestationPermission?.status;
  const completionPermissionLabel = canManageCompletion
    ? 'Verified: project administrator'
    : permissionStatus === 'denied'
      ? 'Not granted to the current user'
      : 'Could not be verified';
  const renderIssue = (issue, ready) => (
    <SectionMessage
      key={issue.key}
      appearance={ready ? 'success' : 'information'}
    >
      <Stack space="space.200">
        <Heading size="small">{issue.key}: {issue.summary}</Heading>
        <Text>Customer issue type: {issue.issueType}</Text>
        <Text>Customer issue status: {issue.status}</Text>
        <Text>
          Verdict: {issue.verdict === 'Fix Released' ? 'Released' : issue.verdict}
        </Text>

        {ready && (
          <>
            <Text>
              Confirmed engineering fixes: {issue.confirmedFixKeys.join(', ')}
            </Text>
            <Text>
              Released version{issue.releasedVersions.length === 1 ? '' : 's'}: {issue.releasedVersions.join(', ')}
            </Text>
            <Text>Why it qualifies: {issue.reason}</Text>
          </>
        )}

        {!ready && <Text>Needs attention: {issue.reason}</Text>}

        <Heading size="small">Linked engineering issues</Heading>
        {issue.fixes.length === 0 ? (
          <Text>No linked engineering issues are available to review.</Text>
        ) : (
          issue.fixes.map((fix) => {
            const actionKey = `${issue.key}:${fix.key}`;
            const attestationStatus = fix.completionAttestationStatus || 'missing';
            const completionControlState = getCompletionControlState({
              confirmed: fix.confirmed,
              status: attestationStatus,
              canManage: canManageCompletion,
              permissionStatus,
            });
            const isCompletionUpdating = completionUpdating[actionKey] === true;
            return (
              <Box key={fix.key}>
                <Stack space="space.100">
                  <Text>{fix.key}: {fix.summary}</Text>
                  <Text>Link type: {fix.linkType}</Text>
                  <Text>
                    Classification: {fix.confirmed
                      ? 'Engineering fix (human-confirmed for this customer issue)'
                      : 'Unclassified linked issue; not confirmed as a fix'}
                  </Text>
                  {fix.error ? (
                    <SectionMessage appearance="error">
                      <Text>{fix.error}</Text>
                    </SectionMessage>
                  ) : (
                    <>
                      {fix.status === 'Unavailable' ? (
                        <Text>Status unavailable: {fix.statusUnavailableReason || 'Jira did not return a status name.'}</Text>
                      ) : (
                        <Text>Status: {fix.status}</Text>
                      )}
                      <Text>Resolution: {fix.resolution || 'Not set'}</Text>
                      <Text>
                        Fix Versions: {fix.fixVersions.length
                          ? fix.fixVersions.map((version) =>
                            `${version.name} (${version.released ? 'Released' : 'Unreleased'})`
                          ).join(', ')
                          : 'None assigned'}
                      </Text>
                    </>
                  )}
                  {completionControlState.showSection && (
                    <Stack space="space.100">
                      <Text>
                        Completion attestation: {getCompletionStatusLabel(attestationStatus)}
                      </Text>
                      <Text>
                        Project administrator permission: {completionPermissionLabel}
                      </Text>
                      {fix.completionEvidenceReference && (
                        <Text>Evidence reference: {fix.completionEvidenceReference}</Text>
                      )}
                      {fix.completionEvidenceExplanation && (
                        <Text>Evidence explanation: {fix.completionEvidenceExplanation}</Text>
                      )}
                      {fix.completionEvidenceUnavailable && (
                        <Text>
                          The historical approval evidence could not be verified.
                        </Text>
                      )}
                      {fix.completionApprovedBy && (
                        <Text>
                          Approved by account {fix.completionApprovedBy}
                          {fix.completionApprovedAt
                            ? ` on ${new Date(fix.completionApprovedAt).toLocaleString()}`
                            : ''}
                        </Text>
                      )}
                      {fix.completionRevocationReason && (
                        <Text>
                          Revocation reason: {fix.completionRevocationReason}
                        </Text>
                      )}
                      {fix.completionRevokedBy && (
                        <Text>
                          Revoked by account {fix.completionRevokedBy}
                          {fix.completionRevokedAt
                            ? ` on ${new Date(fix.completionRevokedAt).toLocaleString()}`
                            : ''}
                        </Text>
                      )}
                      {completionControlState.showControls && (
                        <>
                          <Label labelFor={`completion-reference-${actionKey}`}>
                            Evidence reference (optional if explanation is provided)
                          </Label>
                          <Textfield
                            id={`completion-reference-${actionKey}`}
                            name={`completion-reference-${actionKey}`}
                            value={completionInputs[actionKey]?.evidenceReference || ''}
                            onChange={(event) =>
                              updateCompletionInput(
                                actionKey,
                                'evidenceReference',
                                event.target.value || ''
                              )
                            }
                          />
                          <Label labelFor={`completion-explanation-${actionKey}`}>
                            Evidence explanation (optional if reference is provided)
                          </Label>
                          <TextArea
                            id={`completion-explanation-${actionKey}`}
                            name={`completion-explanation-${actionKey}`}
                            value={completionInputs[actionKey]?.evidenceExplanation || ''}
                            onChange={(event) =>
                              updateCompletionInput(
                                actionKey,
                                'evidenceExplanation',
                                event.target.value || ''
                              )
                            }
                          />
                          <Button
                            isDisabled={isCompletionUpdating || loading}
                            onClick={() => updateCompletionAttestation(issue, fix)}
                          >
                            {isCompletionUpdating
                              ? 'Saving completion...'
                              : attestationStatus === 'active'
                                ? 'Update completion evidence'
                                : attestationStatus === 'stale'
                                  ? 'Re-attest successful completion'
                                  : 'Confirm successful completion'}
                          </Button>
                          {completionControlState.showRevoke && (
                            <>
                              <Label labelFor={`completion-revocation-reason-${actionKey}`}>
                                Revocation reason
                              </Label>
                              <TextArea
                                id={`completion-revocation-reason-${actionKey}`}
                                name={`completion-revocation-reason-${actionKey}`}
                                value={completionInputs[actionKey]?.revocationReason || ''}
                                onChange={(event) =>
                                  updateCompletionInput(
                                    actionKey,
                                    'revocationReason',
                                    event.target.value || ''
                                  )
                                }
                              />
                              <Button
                                appearance="danger"
                                isDisabled={isCompletionUpdating || loading}
                                onClick={() => updateCompletionAttestation(issue, fix, true)}
                              >
                                {isCompletionUpdating
                                  ? 'Saving completion...'
                                  : 'Revoke completion approval'}
                              </Button>
                            </>
                          )}
                        </>
                      )}
                      {completionControlState.unavailableReason && (
                        <SectionMessage
                          appearance={permissionStatus === 'unavailable' ||
                            canManageCompletion ? 'error' : 'warning'}
                        >
                          <Text>{completionControlState.unavailableReason}</Text>
                        </SectionMessage>
                      )}
                    </Stack>
                  )}
                  {!completionControlState.showSection && (
                    <SectionMessage appearance="information">
                      <Text>
                        Completion attestation: {completionControlState.unavailableReason}
                      </Text>
                    </SectionMessage>
                  )}
                  <Button
                    appearance={fix.confirmed ? 'subtle' : 'default'}
                    isDisabled={
                      updating === actionKey ||
                      isCompletionUpdating ||
                      loading
                    }
                    onClick={() => updateConfirmation(issue, fix)}
                  >
                    {updating === actionKey
                      ? 'Saving...'
                      : fix.confirmed
                        ? 'Unconfirm as a fix'
                        : 'Confirm as an actual fix'}
                  </Button>
                </Stack>
              </Box>
            );
          })
        )}
      </Stack>
    </SectionMessage>
  );

  if (loading && !data) {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Callbacks</Heading>
        <Spinner />
        <Text>Loading Jira issues and release evidence...</Text>
      </Stack>
    );
  }

  if (error && !data) {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Callbacks</Heading>
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
        <Button onClick={() => refreshData()}>Try again</Button>
      </Stack>
    );
  }

  const issues = data?.customerIssues || [];
  const readyIssues = issues.filter((issue) => issue.verdict === 'Fix Released');
  const notReadyIssues = issues.filter((issue) => issue.verdict !== 'Fix Released');

  return (
    <Stack space="space.300">
      <Heading size="large">Release Callbacks</Heading>
      <Text>
        Confirm which linked engineering issues actually fix each customer issue.
        Only confirmed fixes with successful completion evidence and a released
        Fix Version qualify for follow-up.
      </Text>
      <SectionMessage appearance="warning">
        <Text>{data?.disclaimer}</Text>
      </SectionMessage>

      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {confirmationError && (
        <SectionMessage appearance="error">
          <Text>{confirmationError}</Text>
        </SectionMessage>
      )}
      {completionError && (
        <SectionMessage appearance="error">
          <Text>{completionError}</Text>
        </SectionMessage>
      )}
      {completionSuccess && (
        <SectionMessage appearance={completionNoticeAppearance}>
          <Text>{completionSuccess}</Text>
        </SectionMessage>
      )}
      {classificationError && (
        <SectionMessage appearance="error">
          <Text>{classificationError}</Text>
        </SectionMessage>
      )}
      {classificationSuccess && (
        <SectionMessage appearance="success">
          <Text>{classificationSuccess}</Text>
        </SectionMessage>
      )}

      <Button onClick={() => refreshData()} isDisabled={loading}>
        {loading ? 'Refreshing...' : 'Refresh'}
      </Button>
      {issueContextError && (
        <SectionMessage appearance="error">
          <Text>Could not read the current Jira issue context: {issueContextError}</Text>
        </SectionMessage>
      )}
      {permissionStatus === 'denied' && (
        <SectionMessage appearance="warning">
          <Text>
            Project administrator permission is required to approve or revoke completion evidence. Existing evidence remains viewable.
          </Text>
        </SectionMessage>
      )}
      {permissionStatus === 'unavailable' && (
        <SectionMessage appearance="error">
          <Text>
            Project administrator permission could not be verified. Completion controls are disabled; refresh or contact a Jira administrator.
          </Text>
        </SectionMessage>
      )}

      {currentIssueKey && (
        <Stack space="space.200">
          <Heading size="medium">Current issue evidence</Heading>
          {issueEvidenceLoading && <Text>Loading evidence for {currentIssueKey}...</Text>}
          {issueEvidenceError && (
            <SectionMessage appearance="error">
              <Text>{issueEvidenceError}</Text>
            </SectionMessage>
          )}
          {issueEvidence && (
            <>
              <SectionMessage appearance="information">
                <Text>Customer issue: {issueEvidence.issueKey}</Text>
              </SectionMessage>
              <Text weight="bold">{issueEvidence.summary || 'Summary unavailable'}</Text>
              <Text>Status: {issueEvidence.status || 'Unknown'}</Text>
              <Text weight="bold">Customer issue resolution:</Text>
              <Text>{issueEvidence.resolution || 'Not resolved'}</Text>
              <Text weight="bold">Customer issue Fix Versions:</Text>
              {issueEvidence.fixVersions?.length
                ? issueEvidence.fixVersions.map((version, index) => (
                  <Text key={`${version.name}-${index}`}>
                    {version.name}: {version.released ? 'Released' : 'Unreleased'}
                  </Text>
                ))
                : <Text>No Fix Version assigned.</Text>}

              <Heading size="small">Linked Jira Issues</Heading>
              {issueEvidence.linkedIssues.length === 0 ? (
                <Text>No linked issues found.</Text>
              ) : (
                issueEvidence.linkedIssues.map((linked) => (
                  <Box key={linked.key}>
                    <Stack space="space.100">
                      <Text weight="bold">{linked.key}: {linked.summary}</Text>
                      {linked.error ? (
                        <SectionMessage appearance="error">
                          <Text>{linked.error}</Text>
                        </SectionMessage>
                      ) : null}
                      {linked.status === 'Unavailable' || !linked.status ? (
                        <Text>Status unavailable: {linked.statusUnavailableReason || 'Jira did not return a status name.'}</Text>
                      ) : (
                        <Text>Status: {linked.status}</Text>
                      )}
                      {!linked.error && (
                        <>
                          <Text>Resolution: {linked.resolution || 'Not resolved'}</Text>
                          <Text weight="bold">Fix Versions:</Text>
                          {linked.fixVersions?.length
                            ? linked.fixVersions.map((version, index) => (
                              <Text key={`${version.name}-${index}`}>
                                {version.name}: {version.released ? 'Released' : 'Unreleased'}
                              </Text>
                            ))
                            : <Text>No Fix Version assigned.</Text>}
                        </>
                      )}
                    </Stack>
                  </Box>
                ))
              )}
              <SectionMessage appearance="warning">
                <Text>
                  Linked issues are candidates only. A human must confirm which
                  issues actually fix the customer problem.
                </Text>
              </SectionMessage>
            </>
          )}
        </Stack>
      )}

      <Heading size="medium">Issue Classification</Heading>
      <Text>
        Project administrators explicitly designate customer-reported issues.
        Jira issue type and links do not establish that an issue is a customer
        report or a confirmed engineering fix.
      </Text>
      {permissionStatus === 'denied' && (
        <SectionMessage appearance="warning">
          <Text>Only a project administrator can add or remove customer-reported designations. Existing designations remain visible.</Text>
        </SectionMessage>
      )}
      {permissionStatus === 'unavailable' && (
        <SectionMessage appearance="error">
          <Text>Project administrator permission could not be verified. Customer issue classification changes are disabled.</Text>
        </SectionMessage>
      )}
      {data?.legacyIssueTypes?.length > 0 && (
        <SectionMessage appearance="warning">
          <Text>
            Existing issue-type classification settings are retained for compatibility
            ({data.legacyIssueTypes.map((issueType) => issueType.name).join(', ')}),
            but no longer determine which issues are customer-reported. No evidence
            or audit history is deleted when designations change.
          </Text>
        </SectionMessage>
      )}
      {data?.projectIssues?.length ? (
        <Stack space="space.100">
          {data.projectIssues.map((issue) => {
            const customerReported = issue.designation === 'customer-reported';
            const designationLabel = customerReported
              ? 'Customer-reported'
              : issue.designation === 'engineering-fix'
                ? 'Engineering fix (human-confirmed)'
                : 'Unclassified';
            return (
              <Box key={issue.key}>
                <Stack space="space.100">
                  <Text>{issue.key}: {issue.summary}</Text>
                  <Text>Jira issue type: {issue.issueType}</Text>
                  <Text>Release Loop classification: {designationLabel}</Text>
                  <Button
                    isDisabled={
                      !canManageCompletion ||
                      loading ||
                      classificationUpdating !== ''
                    }
                    onClick={() => updateCustomerDesignation(issue)}
                  >
                    {classificationUpdating === issue.key
                      ? 'Saving designation...'
                      : customerReported
                        ? 'Remove customer-reported designation'
                        : 'Mark as customer-reported'}
                  </Button>
                </Stack>
              </Box>
            );
          })}
        </Stack>
      ) : (
        <Text>No accessible Jira issues were found for classification.</Text>
      )}
      {data?.classificationRequired && (
        <SectionMessage appearance="information">
          <Text>
            No customer issues are designated yet. Mark customer-reported issues
            above; other issues will remain unclassified unless a support user
            explicitly confirms them as fixes.
          </Text>
        </SectionMessage>
      )}

      <Heading size="medium">Released Versions</Heading>
      {data?.releasedVersions?.length ? (
        data.releasedVersions.map((version) => (
          <SectionMessage key={version.id} appearance="success">
            <Text>Version: {version.name}</Text>
            <Text>Release date: {version.releaseDate || 'Not specified'}</Text>
          </SectionMessage>
        ))
      ) : (
        <Text>No released versions found in this project.</Text>
      )}

      <Heading size="medium">Ready for Customer Follow-up</Heading>
      {readyIssues.length
        ? readyIssues.map((issue) => renderIssue(issue, true))
        : <Text>No customer issues currently meet the Fix Released criteria.</Text>}

      <Heading size="medium">Not Ready / Needs Attention</Heading>
      {notReadyIssues.length
        ? notReadyIssues.map((issue) => renderIssue(issue, false))
        : <Text>No issues need attention.</Text>}
    </Stack>
  );
};

const App = () => {
  const [surface, setSurface] = useState({ status: 'loading' });

  useEffect(() => {
    let active = true;
    const resolveSurface = async () => {
      try {
        const context = await withTimeout(
          view.getContext(),
          CONTEXT_TIMEOUT_MS,
          'Timed out while reading the Jira project or issue context.'
        );
        const extension = context?.extension || {};
        const issueKey = extension.issue?.key;
        const projectKey = extension.project?.key || extension.projectKey;

        if (active && issueKey) {
          setSurface({ status: 'issue' });
        } else if (active && projectKey) {
          setSurface({ status: 'project', projectKey });
        } else if (active) {
          setSurface({
            status: 'error',
            error: 'Could not identify the current Jira project or issue.',
          });
        }
      } catch (contextError) {
        if (active) {
          setSurface({
            status: 'error',
            error: getErrorMessage(contextError),
          });
        }
      }
    };

    void resolveSurface();
    return () => {
      active = false;
    };
  }, []);

  if (surface.status === 'loading') {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Callbacks</Heading>
        <Spinner />
        <Text>Reading Jira context...</Text>
      </Stack>
    );
  }

  if (surface.status === 'project') {
    return <CallbackQueue projectKey={surface.projectKey} />;
  }

  if (surface.status === 'issue') {
    return <IssuePanelApp />;
  }

  return (
    <Stack space="space.200">
      <Heading size="medium">Release Callbacks</Heading>
      <SectionMessage appearance="error">
        <Text>{surface.error}</Text>
      </SectionMessage>
    </Stack>
  );
};

ForgeReconciler.render(<App />);
