import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  TextArea,
  Textfield,
  Text,
} from '@forge/react';
import { invoke, requestTeamworkGraph, view } from '@forge/bridge';
import {
  assertCompletionMutationSucceeded,
  getCompletionControlState,
} from './completion-attestation-ui.mjs';
import {
  assertCallbackMutationSucceeded,
  getCallbackActionAvailability,
  getCallbackEvidenceWarning,
  hasUnsavedCallbackDraft,
  isCallbackEvidenceWarning,
} from './callback-queue-ui.mjs';
import {
  ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES,
  buildCustomerDraftSuggestion,
  buildJiraIssueAri,
  extractCloudIdFromContext,
  findCurrentIssueRecord,
  getAttestationPresentation,
  getOutstandingVerificationItems,
  getVerdictPresentation,
  isRecoverableTeamworkGraphError,
  normalizeTeamworkGraphHierarchyResponse,
  partitionProjectOverviewIssues,
} from './issue-panel-ui.mjs';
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

const WORKFLOW_RECORD_MISSING =
  'No callback record exists for this customer issue.';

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
  const [advisoryContext, setAdvisoryContext] = useState(null);
  const [advisoryLoading, setAdvisoryLoading] = useState(false);
  const [workflowLookup, setWorkflowLookup] = useState({ loaded: false, record: null, auditHistory: [], error: '' });
  const [draftInput, setDraftInput] = useState('');
  const [contactNote, setContactNote] = useState('');
  const [resolutionNote, setResolutionNote] = useState('');
  const [callbackError, setCallbackError] = useState('');
  const [callbackSuccess, setCallbackSuccess] = useState('');
  const [callbackBusy, setCallbackBusy] = useState(false);
  const [showOtherIssues, setShowOtherIssues] = useState(false);
  const [projectOverviewData, setProjectOverviewData] = useState(null);
  const [projectOverviewLoading, setProjectOverviewLoading] = useState(false);
  const [projectOverviewError, setProjectOverviewError] = useState('');
  const [classificationUpdating, setClassificationUpdating] = useState('');
  const [updating, setUpdating] = useState('');
  const [completionUpdating, setCompletionUpdating] = useState({});
  const completionInFlight = useRef(new Set());
  const issueContextKey = useRef('');
  const issueContextId = useRef('');
  const cloudIdRef = useRef('');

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

  const loadAdvisoryContext = useCallback(async (cloudId, issueId) => {
    const customerAri = buildJiraIssueAri(cloudId, issueId);
    if (!customerAri) {
      setAdvisoryContext({
        available: false,
        linkedWorkItems: [],
        unavailableReason: 'Jira site cloud ID or issue ID was not available.',
      });
      return;
    }
    setAdvisoryLoading(true);
    try {
      let lastResult = null;
      for (let index = 0; index < ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES.length; index += 1) {
        const result = await withTimeout(
          requestTeamworkGraph(ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES[index], {
            id: customerAri,
            first: 15,
          }),
          INVOCATION_TIMEOUT_MS,
          'Timed out while loading Teamwork Graph context.'
        );
        lastResult = result;
        if (
          index < ISSUE_PANEL_HIERARCHY_FALLBACK_QUERIES.length - 1
          && isRecoverableTeamworkGraphError(result)
        ) {
          continue;
        }
        break;
      }
      setAdvisoryContext(normalizeTeamworkGraphHierarchyResponse(lastResult, customerAri));
    } catch (graphError) {
      setAdvisoryContext({
        available: false,
        linkedWorkItems: [],
        unavailableReason: getErrorMessage(graphError),
      });
    } finally {
      setAdvisoryLoading(false);
    }
  }, []);

  const loadProjectOverview = useCallback(async () => {
    setProjectOverviewLoading(true);
    setProjectOverviewError('');
    try {
      const result = await withTimeout(
        invoke('getCallbackData'),
        INVOCATION_TIMEOUT_MS,
        'Timed out while loading project-wide callback overview.'
      );
      if (!result || result.error) {
        throw new Error(result?.error || 'Could not load project-wide callback overview.');
      }
      setProjectOverviewData(result);
    } catch (overviewError) {
      setProjectOverviewError(getErrorMessage(overviewError));
    } finally {
      setProjectOverviewLoading(false);
    }
  }, []);

  const loadWorkflowRecord = useCallback(async (issueId) => {
    if (!issueId) {
      setWorkflowLookup({ loaded: true, record: null, auditHistory: [], error: '' });
      return;
    }
    try {
      const result = await withTimeout(
        invoke('getCallbackWorkflowRecord', { customerIssueId: String(issueId) }),
        INVOCATION_TIMEOUT_MS,
        'Timed out while loading callback workflow status.'
      );
      if (result?.error === WORKFLOW_RECORD_MISSING) {
        setWorkflowLookup({ loaded: true, record: null, auditHistory: [], error: '' });
        return;
      }
      if (!result || result.error) {
        setWorkflowLookup({
          loaded: false,
          record: null,
          auditHistory: [],
          error: result?.error || 'Could not load callback workflow record.',
        });
        return;
      }
      setWorkflowLookup({
        loaded: true,
        record: result.record || null,
        auditHistory: Array.isArray(result.auditHistory) ? result.auditHistory : [],
        error: '',
      });
      if (result.record?.draftContent) {
        setDraftInput(result.record.draftContent);
      }
    } catch (workflowError) {
      setWorkflowLookup({
        loaded: false,
        record: null,
        auditHistory: [],
        error: getErrorMessage(workflowError),
      });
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
      let issueId = '';
      let cloudId = '';
      try {
        const context = await withTimeout(
          view.getContext(),
          CONTEXT_TIMEOUT_MS,
          'Timed out while reading the Jira issue context.'
        );
        issueKey = context?.extension?.issue?.key || '';
        issueId = context?.extension?.issue?.id ? String(context.extension.issue.id) : '';
        cloudId = extractCloudIdFromContext(context) || '';
      } catch (contextError) {
        setIssueContextError(getErrorMessage(contextError));
      }

      if (!mounted) return;
      issueContextKey.current = issueKey;
      issueContextId.current = issueId;
      cloudIdRef.current = cloudId;
      setCurrentIssueKey(issueKey);

      await Promise.all([
        loadData(),
        issueKey ? loadIssueEvidence(issueKey) : Promise.resolve(),
        issueId ? loadWorkflowRecord(issueId) : Promise.resolve(),
        cloudId && issueId ? loadAdvisoryContext(cloudId, issueId) : Promise.resolve(),
      ]);
    };

    void initialize();
    return () => {
      mounted = false;
    };
  }, [loadAdvisoryContext, loadData, loadIssueEvidence, loadWorkflowRecord]);

  const refreshData = async () => {
    await Promise.all([
      loadData(),
      currentIssueKey
        ? loadIssueEvidence(currentIssueKey)
        : Promise.resolve(),
      issueContextId.current
        ? loadWorkflowRecord(issueContextId.current)
        : Promise.resolve(),
      cloudIdRef.current && issueContextId.current
        ? loadAdvisoryContext(cloudIdRef.current, issueContextId.current)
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

  const runIssueCallbackMutation = async (operation, resolverName, payload, successMessage) => {
    setCallbackBusy(true);
    setCallbackError('');
    setCallbackSuccess('');
    try {
      const result = await withTimeout(
        invoke(resolverName, payload),
        INVOCATION_TIMEOUT_MS,
        `Timed out while trying to ${operation}.`
      );
      assertCallbackMutationSucceeded(result, operation);
      if (result.record?.draftContent) {
        setDraftInput(result.record.draftContent);
      }
      if (resolverName === 'recordCallbackContact') {
        setContactNote('');
      }
      if (resolverName === 'recordCallbackResolution') {
        setResolutionNote('');
      }
      await Promise.all([
        loadData(),
        issueContextId.current ? loadWorkflowRecord(issueContextId.current) : Promise.resolve(),
      ]);
      setCallbackSuccess(successMessage);
    } catch (mutationError) {
      setCallbackError(getErrorMessage(mutationError));
      await Promise.all([
        loadData(),
        issueContextId.current ? loadWorkflowRecord(issueContextId.current) : Promise.resolve(),
      ]);
    } finally {
      setCallbackBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Loop</Heading>
        <Spinner />
        <Text>Loading Jira issues, release evidence, and workflow state...</Text>
      </Stack>
    );
  }

  if (error && !data) {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Loop</Heading>
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
        <Button onClick={() => refreshData()}>Try again</Button>
      </Stack>
    );
  }

  const currentRecord = findCurrentIssueRecord(data, currentIssueKey);
  const currentCustomerIssue = currentRecord?.customerIssue || null;
  const currentProjectIssue = currentRecord?.projectIssue || null;
  const { readyIssues, notReadyIssues } = partitionProjectOverviewIssues(
    projectOverviewData || data
  );
  const isConfirmedEngineeringFix = currentProjectIssue?.designation === 'engineering-fix';
  const verdictInfo = currentCustomerIssue
    ? getVerdictPresentation(currentCustomerIssue.verdict)
    : isConfirmedEngineeringFix
      ? { label: 'Engineering fix', appearance: 'success', sectionAppearance: 'information' }
      : getVerdictPresentation('Unverified');
  const workflow = workflowLookup.record;
  const evidenceWarning = currentCustomerIssue
    ? getCallbackEvidenceWarning(currentCustomerIssue, workflow, workflowLookup.auditHistory)
    : '';
  const actionAvailability = currentCustomerIssue
    ? getCallbackActionAvailability({
      issue: currentCustomerIssue,
      workflow,
      workflowLoaded: workflowLookup.loaded,
      workflowError: workflowLookup.error,
      canManage: canManageCompletion,
      busy: callbackBusy,
    })
    : {
      canCreate: false,
      canPrepareDraft: false,
      canApprove: false,
      canRecordContact: false,
      canRecordResolution: false,
    };
  const unsavedDraft = hasUnsavedCallbackDraft(workflow, draftInput);
  const outstandingItems = getOutstandingVerificationItems({
    issueKey: currentIssueKey,
    customerIssue: currentCustomerIssue,
    projectIssue: currentProjectIssue,
    workflow,
    advisoryContext,
    evidenceWarning,
  });
  const displayTitle = currentCustomerIssue?.summary
    || currentProjectIssue?.summary
    || issueEvidence?.summary
    || 'Summary unavailable';
  const displayStatus = currentCustomerIssue?.status
    || issueEvidence?.status
    || 'Unknown';
  const confirmedFixes = (currentCustomerIssue?.fixes || []).filter((fix) => fix.confirmed);

  return (
    <Stack space="space.300">
      <Inline spread="space-between" alignBlock="center">
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Heading size="medium">
              {currentIssueKey ? `${currentIssueKey}: ${displayTitle}` : 'Release Loop'}
            </Heading>
          </Inline>
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance="default">{displayStatus}</Lozenge>
            {currentCustomerIssue ? (
              <Lozenge appearance="inprogress">Customer-reported</Lozenge>
            ) : isConfirmedEngineeringFix ? (
              <Lozenge appearance="success">Engineering fix (human-confirmed)</Lozenge>
            ) : (
              <Lozenge appearance="default">Unclassified</Lozenge>
            )}
          </Inline>
        </Stack>
        <Button onClick={() => refreshData()} isDisabled={loading}>
          {loading ? 'Refreshing...' : 'Refresh'}
        </Button>
      </Inline>

      {issueContextError && (
        <SectionMessage appearance="error">
          <Text>Could not read the current Jira issue context: {issueContextError}</Text>
        </SectionMessage>
      )}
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
      {callbackError && (
        <SectionMessage appearance={isCallbackEvidenceWarning(callbackError) ? 'warning' : 'error'}>
          <Text>{callbackError}</Text>
        </SectionMessage>
      )}
      {callbackSuccess && (
        <SectionMessage appearance="success">
          <Text>{callbackSuccess}</Text>
        </SectionMessage>
      )}

      {/* Deterministic Release Verdict */}
      <SectionMessage appearance={verdictInfo.sectionAppearance}>
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center">
            <Text weight="bold">Release Verdict:</Text>
            <Lozenge appearance={verdictInfo.appearance}>{verdictInfo.label}</Lozenge>
          </Inline>
          <Text>
            {currentCustomerIssue
              ? currentCustomerIssue.reason
              : isConfirmedEngineeringFix
                ? `${currentIssueKey} is a human-confirmed engineering fix. Open the linked customer-reported issue to inspect its release verdict and customer response workflow.`
                : currentProjectIssue
                  ? 'This issue is not yet designated as a customer-reported issue. Designate it below to evaluate release evidence.'
                  : 'No customer-reported release evidence record is active for this issue.'}
          </Text>
          {currentCustomerIssue?.releasedVersions?.length > 0 && (
            <Text>
              Released Jira Fix Version{currentCustomerIssue.releasedVersions.length === 1 ? '' : 's'}:{' '}
              {currentCustomerIssue.releasedVersions.join(', ')}
            </Text>
          )}
        </Stack>
      </SectionMessage>

      {/* Jira Release vs Production Deployment Distinction */}
      <SectionMessage appearance="warning">
        <Stack space="space.050">
          <Text weight="bold">Jira release status is not production deployment</Text>
          <Text>
            {data?.disclaimer || 'Jira Fix Version release status does not prove production deployment or customer receipt.'}
          </Text>
        </Stack>
      </SectionMessage>

      {/* Current Customer Issue Designation (never prompt to reclassify a confirmed engineering fix) */}
      {currentProjectIssue && !isConfirmedEngineeringFix && (
        <Box padding="space.150">
          <Inline spread="space-between" alignBlock="center">
            <Stack space="space.050">
              <Text weight="bold">Customer Issue Classification</Text>
              <Text>
                Release Loop classification: {currentProjectIssue.designation === 'customer-reported'
                  ? 'Customer-reported'
                  : 'Unclassified'}
              </Text>
            </Stack>
            <Button
              isDisabled={!canManageCompletion || loading || classificationUpdating !== ''}
              onClick={() => updateCustomerDesignation(currentProjectIssue)}
            >
              {classificationUpdating === currentProjectIssue.key
                ? 'Saving...'
                : currentProjectIssue.designation === 'customer-reported'
                  ? 'Remove customer-reported'
                  : 'Mark as customer-reported'}
            </Button>
          </Inline>
        </Box>
      )}

      {/* Confirmed Fixes, Jira Status, Fix Versions, and Completion Attestations */}
      {currentCustomerIssue ? (
        <Stack space="space.150">
          <Heading size="small">Confirmed Fixes &amp; Linked Engineering Issues</Heading>
          {currentCustomerIssue.fixes.length === 0 ? (
            <Text>No linked engineering issues are available to review.</Text>
          ) : (
            currentCustomerIssue.fixes.map((fix) => {
              const actionKey = `${currentCustomerIssue.key}:${fix.key}`;
              const attestationStatus = fix.completionAttestationStatus || 'missing';
              const attestationInfo = getAttestationPresentation(attestationStatus);
              const completionControlState = getCompletionControlState({
                confirmed: fix.confirmed,
                status: attestationStatus,
                canManage: canManageCompletion,
                permissionStatus,
              });
              const isCompletionUpdating = completionUpdating[actionKey] === true;
              return (
                <Box key={fix.key} padding="space.150">
                  <Stack space="space.100">
                    <Inline space="space.100" alignBlock="center">
                      <Text weight="bold">{fix.key}: {fix.summary}</Text>
                      <Lozenge appearance={fix.confirmed ? 'success' : 'default'}>
                        {fix.confirmed ? 'Confirmed fix' : 'Unconfirmed'}
                      </Lozenge>
                      {fix.confirmed && (
                        <Lozenge appearance={attestationInfo.appearance}>
                          {attestationInfo.label}
                        </Lozenge>
                      )}
                    </Inline>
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
                          <Text>Jira status: {fix.status} · Resolution: {fix.resolution || 'Not set'}</Text>
                        )}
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
                        {fix.completionEvidenceReference && (
                          <Text>Evidence reference: {fix.completionEvidenceReference}</Text>
                        )}
                        {fix.completionEvidenceExplanation && (
                          <Text>Evidence explanation: {fix.completionEvidenceExplanation}</Text>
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
                          <Text>Revocation reason: {fix.completionRevocationReason}</Text>
                        )}
                        {completionControlState.showControls && (
                          <Stack space="space.100">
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
                            <ButtonGroup>
                              <Button
                                appearance="primary"
                                isDisabled={isCompletionUpdating || loading}
                                onClick={() => updateCompletionAttestation(currentCustomerIssue, fix)}
                              >
                                {isCompletionUpdating
                                  ? 'Saving...'
                                  : attestationStatus === 'active'
                                    ? 'Update completion evidence'
                                    : attestationStatus === 'stale'
                                      ? 'Re-attest successful completion'
                                      : 'Confirm successful completion'}
                              </Button>
                            </ButtonGroup>
                            {completionControlState.showRevoke && (
                              <Stack space="space.100">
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
                                  onClick={() => updateCompletionAttestation(currentCustomerIssue, fix, true)}
                                >
                                  {isCompletionUpdating ? 'Saving...' : 'Revoke completion approval'}
                                </Button>
                              </Stack>
                            )}
                          </Stack>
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
                    <Button
                      appearance={fix.confirmed ? 'subtle' : 'default'}
                      isDisabled={updating === actionKey || isCompletionUpdating || loading}
                      onClick={() => updateConfirmation(currentCustomerIssue, fix)}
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
      ) : (
        currentIssueKey && (
          <Stack space="space.200">
            <Heading size="small">Current issue evidence</Heading>
            {issueEvidenceLoading && <Text>Loading evidence for {currentIssueKey}...</Text>}
            {issueEvidenceError && (
              <SectionMessage appearance="error">
                <Text>{issueEvidenceError}</Text>
              </SectionMessage>
            )}
            {issueEvidence && (
              <>
                <Text>
                  Status: {issueEvidence.status || 'Unknown'} · Resolution: {issueEvidence.resolution || 'Not resolved'}
                </Text>
                {issueEvidence.linkedIssues.length === 0 ? (
                  <Text>No linked Jira issues found.</Text>
                ) : (
                  issueEvidence.linkedIssues.map((linked) => (
                    <Box key={linked.key} padding="space.100">
                      <Stack space="space.050">
                        <Text weight="bold">{linked.key}: {linked.summary}</Text>
                        {linked.error ? (
                          <SectionMessage appearance="error">
                            <Text>{linked.error}</Text>
                          </SectionMessage>
                        ) : linked.status === 'Unavailable' || !linked.status ? (
                          <Text>Status unavailable: {linked.statusUnavailableReason || 'Jira did not return a status name.'}</Text>
                        ) : (
                          <Text>Status: {linked.status} · Resolution: {linked.resolution || 'Not resolved'}</Text>
                        )}
                      </Stack>
                    </Box>
                  ))
                )}
              </>
            )}
          </Stack>
        )
      )}

      {/* Teamwork Graph Advisory Context */}
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          <Heading size="small">Teamwork Graph Context</Heading>
          <Lozenge appearance="default">Advisory only</Lozenge>
          {advisoryLoading ? (
            <Lozenge appearance="inprogress">Loading</Lozenge>
          ) : advisoryContext?.available ? (
            <Lozenge appearance="success">Available</Lozenge>
          ) : (
            <Lozenge appearance="moved">Unavailable</Lozenge>
          )}
        </Inline>
        {advisoryLoading ? (
          <Text>Loading linked work items from Teamwork Graph...</Text>
        ) : advisoryContext?.available ? (
          <Stack space="space.050">
            <Text>
              Linked work items from Teamwork Graph ({advisoryContext.linkedWorkItems.length}):
            </Text>
            {advisoryContext.linkedWorkItems.map((item) => (
              <Text key={item.id}>
                {item.key || item.id}: {item.summary || 'Summary unavailable'}{item.status ? ` (${item.status})` : ''}
              </Text>
            ))}
          </Stack>
        ) : (
          <Text>
            {advisoryContext?.unavailableReason || 'No Teamwork Graph context available for this issue.'}
          </Text>
        )}
      </Stack>

      {/* Missing Customer Information & Outstanding Verification */}
      <Stack space="space.100">
        <Heading size="small">Outstanding Verification &amp; Missing Information</Heading>
        {outstandingItems.map((item, index) => (
          <Text key={`outstanding-${index}`}>• {item}</Text>
        ))}
      </Stack>

      {/* Customer Response Draft & Human Approval */}
      {currentCustomerIssue && (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Heading size="small">Customer Response Draft &amp; Human Review</Heading>
            {workflow?.lifecycleStage && (
              <Lozenge appearance={workflow.lifecycleStage === 'Approved' ? 'success' : 'inprogress'}>
                {workflow.lifecycleStage}
              </Lozenge>
            )}
          </Inline>
          {workflowLookup.error && (
            <SectionMessage appearance="warning">
              <Text>Workflow record unavailable: {workflowLookup.error}</Text>
            </SectionMessage>
          )}
          {evidenceWarning && (
            <SectionMessage appearance="warning">
              <Text>{evidenceWarning}</Text>
            </SectionMessage>
          )}
          <Text>
            Drafts are for human review only. No message is ever sent automatically by Release Loop.
          </Text>

          {!workflow && actionAvailability.canCreate && (
            <Button
              appearance="primary"
              isDisabled={callbackBusy}
              onClick={() => runIssueCallbackMutation(
                'create callback record',
                'createCallback',
                { customerIssueKey: currentCustomerIssue.key },
                `Callback record created for ${currentCustomerIssue.key}.`
              )}
            >
              {callbackBusy ? 'Saving...' : 'Create callback record'}
            </Button>
          )}

          {workflow && (
            <Stack space="space.100">
              <Label labelFor="issue-panel-draft-content">
                Customer response draft (Revision {workflow.draftRevision})
              </Label>
              <TextArea
                id="issue-panel-draft-content"
                name="issue-panel-draft-content"
                value={draftInput}
                onChange={(event) => {
                  setDraftInput(event.target.value || '');
                  setCallbackError('');
                }}
              />
              <ButtonGroup>
                <Button
                  appearance="subtle"
                  isDisabled={callbackBusy || !actionAvailability.canPrepareDraft}
                  onClick={() => {
                    setDraftInput(buildCustomerDraftSuggestion({
                      verdict: currentCustomerIssue.verdict,
                      customerIssue: currentCustomerIssue,
                      releasedVersions: currentCustomerIssue.releasedVersions,
                      confirmedFixes,
                    }));
                    setCallbackError('');
                  }}
                >
                  Generate deterministic draft
                </Button>
                <Button
                  isDisabled={callbackBusy || !actionAvailability.canPrepareDraft}
                  onClick={() => runIssueCallbackMutation(
                    'save draft',
                    'prepareCallbackDraft',
                    {
                      customerIssueKey: currentCustomerIssue.key,
                      draftContent: draftInput,
                      expectedStateVersion: workflow.stateVersion,
                    },
                    `Draft saved for ${currentCustomerIssue.key}.`
                  )}
                >
                  {workflow.lifecycleStage === 'Approved' ? 'Revise / Reject approval' : 'Save draft'}
                </Button>
                {actionAvailability.canApprove && (
                  <Button
                    appearance="primary"
                    isDisabled={callbackBusy || unsavedDraft}
                    onClick={() => runIssueCallbackMutation(
                      'approve draft',
                      'approveCallbackDraft',
                      {
                        customerIssueKey: currentCustomerIssue.key,
                        expectedStateVersion: workflow.stateVersion,
                      },
                      `Draft approved for ${currentCustomerIssue.key}.`
                    )}
                  >
                    Approve draft
                  </Button>
                )}
              </ButtonGroup>

              {unsavedDraft && (
                <Text>Save the edited draft before approving.</Text>
              )}

              {actionAvailability.canRecordContact && (
                <Stack space="space.100">
                  <Label labelFor="issue-panel-contact-note">Customer contact note</Label>
                  <Textfield
                    id="issue-panel-contact-note"
                    name="issue-panel-contact-note"
                    value={contactNote}
                    onChange={(event) => setContactNote(event.target.value || '')}
                  />
                  <Button
                    isDisabled={callbackBusy}
                    onClick={() => runIssueCallbackMutation(
                      'record customer contact',
                      'recordCallbackContact',
                      {
                        customerIssueKey: currentCustomerIssue.key,
                        contactNote,
                        expectedStateVersion: workflow.stateVersion,
                      },
                      `Customer contact recorded for ${currentCustomerIssue.key}.`
                    )}
                  >
                    Record customer contact
                  </Button>
                </Stack>
              )}

              {actionAvailability.canRecordResolution && (
                <Stack space="space.100">
                  <Label labelFor="issue-panel-resolution-note">Customer resolution note</Label>
                  <Textfield
                    id="issue-panel-resolution-note"
                    name="issue-panel-resolution-note"
                    value={resolutionNote}
                    onChange={(event) => setResolutionNote(event.target.value || '')}
                  />
                  <Button
                    appearance="primary"
                    isDisabled={callbackBusy}
                    onClick={() => runIssueCallbackMutation(
                      'record customer resolution',
                      'recordCallbackResolution',
                      {
                        customerIssueKey: currentCustomerIssue.key,
                        resolutionNote,
                        expectedStateVersion: workflow.stateVersion,
                      },
                      `Customer resolution recorded for ${currentCustomerIssue.key}.`
                    )}
                  >
                    Record customer resolution
                  </Button>
                </Stack>
              )}
            </Stack>
          )}
        </Stack>
      )}

      {/* Optional Project Summary Toggle (loads full project callback overview on demand) */}
      <Button
        appearance="subtle"
        onClick={() => {
          const next = !showOtherIssues;
          setShowOtherIssues(next);
          if (next && !projectOverviewData && !projectOverviewLoading) {
            void loadProjectOverview();
          }
        }}
      >
        {showOtherIssues ? 'Hide project-wide callback overview' : 'Show project-wide callback overview'}
      </Button>
      {showOtherIssues && (
        <Stack space="space.200">
          {projectOverviewLoading && <Text>Loading project-wide callback overview...</Text>}
          {projectOverviewError && (
            <SectionMessage appearance="error">
              <Text>{projectOverviewError}</Text>
            </SectionMessage>
          )}
          <Heading size="medium">Ready for Customer Follow-up ({readyIssues.length})</Heading>
          {readyIssues.length
            ? readyIssues.map((issue) => renderIssue(issue, true))
            : <Text>No customer issues currently meet the Fix Released criteria.</Text>}
          <Heading size="medium">Not Ready / Needs Attention ({notReadyIssues.length})</Heading>
          {notReadyIssues.length
            ? notReadyIssues.map((issue) => renderIssue(issue, false))
            : <Text>No issues need attention.</Text>}
        </Stack>
      )}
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
