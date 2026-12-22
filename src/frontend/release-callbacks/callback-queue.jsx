import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Label,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  assertCallbackMutationSucceeded,
  getCallbackActionAvailability,
  getCallbackEvidenceWarning,
  getCallbackQueueRows,
  getCallbackReadinessLabel,
  hasUnsavedCallbackDraft,
  isCallbackEvidenceWarning,
} from './callback-queue-ui.mjs';

const WORKFLOW_RECORD_MISSING =
  'No callback record exists for this customer issue.';
const MAX_RECORD_LOOKUP_BATCH_SIZE = 4;
const INVOCATION_TIMEOUT_MS = 25_000;

const getErrorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

const withTimeout = (promise, timeoutMs, message) => {
  let timeoutId;
  const timeout = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
};

const createMissingRecordLookup = () => ({
  error: WORKFLOW_RECORD_MISSING,
});

const getAuditEventDescription = (event) => {
  const details = event?.details || {};
  const parts = [];
  if (Number.isInteger(details.draftRevision)) {
    parts.push(`Draft revision ${details.draftRevision}`);
  } else if (Number.isInteger(details.approvedDraftRevision)) {
    parts.push(`Approved draft revision ${details.approvedDraftRevision}`);
  } else if (Number.isInteger(details.invalidatedDraftRevision)) {
    parts.push(`Invalidated draft revision ${details.invalidatedDraftRevision}`);
  }
  if (details.contactNote) parts.push(`Contact: ${details.contactNote}`);
  if (details.resolutionNote) parts.push(`Resolution: ${details.resolutionNote}`);
  if (details.reason) parts.push(details.reason);
  return parts.join(' - ');
};

const CallbackQueue = ({ projectKey }) => {
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draftInputs, setDraftInputs] = useState({});
  const [contactInputs, setContactInputs] = useState({});
  const [resolutionInputs, setResolutionInputs] = useState({});
  const [actionErrors, setActionErrors] = useState({});
  const [actionWarnings, setActionWarnings] = useState({});
  const [busyRows, setBusyRows] = useState({});
  const inFlightRows = useRef(new Set());
  const mounted = useRef(true);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const callbackData = await withTimeout(
        invoke('getCallbackData'),
        INVOCATION_TIMEOUT_MS,
        'Timed out while loading callback evidence. Refresh and try again.'
      );
      if (!callbackData || callbackData.error) {
        throw new Error(callbackData?.error || 'The resolver returned no callback data.');
      }
      if (
        !Array.isArray(callbackData.customerIssues) ||
        !Array.isArray(callbackData.callbackQueue)
      ) {
        throw new Error('The resolver returned an unexpected callback queue response.');
      }

      const permission = callbackData.completionAttestationPermission;
      const canManage = permission?.canManage === true;
      const workflowLookups = {};

      if (canManage) {
        for (
          let start = 0;
          start < callbackData.customerIssues.length;
          start += MAX_RECORD_LOOKUP_BATCH_SIZE
        ) {
          const batch = callbackData.customerIssues.slice(
            start,
            start + MAX_RECORD_LOOKUP_BATCH_SIZE
          );
          const results = await Promise.all(batch.map(async (issue) => {
            if (issue.id === undefined || issue.id === null) {
              return {
                id: null,
                lookup: {
                  error: 'Jira did not provide an issue ID; the workflow record cannot be loaded.',
                },
              };
            }
            try {
              const workflowResult = await withTimeout(
                invoke('getCallbackWorkflowRecord', {
                  customerIssueId: String(issue.id),
                }),
                INVOCATION_TIMEOUT_MS,
                `Timed out while loading callback history for ${issue.key}.`
              );
              if (workflowResult?.record && Array.isArray(workflowResult.auditHistory)) {
                return {
                  id: String(issue.id),
                  lookup: {
                    record: workflowResult.record,
                    auditHistory: workflowResult.auditHistory,
                    loaded: true,
                  },
                };
              }
              return {
                id: String(issue.id),
                lookup: workflowResult?.error
                  ? { error: workflowResult.error }
                  : { error: 'The resolver returned an unexpected workflow record response.' },
              };
            } catch (lookupError) {
              return {
                id: String(issue.id),
                lookup: { error: getErrorMessage(lookupError) },
              };
            }
          }));

          for (const result of results) {
            if (result.id) workflowLookups[result.id] = result.lookup;
          }
        }
      } else {
        const permissionMessage = permission?.status === 'denied'
          ? 'Project administrator permission is required to read callback workflow records.'
          : 'Project administrator permission could not be verified; workflow records are unavailable.';
        for (const issue of callbackData.customerIssues) {
          if (issue.id !== undefined && issue.id !== null) {
            workflowLookups[String(issue.id)] = { error: permissionMessage };
          }
        }
      }

      if (!mounted.current) return false;
      const nextRows = getCallbackQueueRows(callbackData, workflowLookups);
      setData(callbackData);
      setRows(nextRows);
      setDraftInputs((current) => {
        const next = { ...current };
        for (const row of nextRows) {
          if (!row.workflow) continue;
          const currentDraft = next[row.key];
          if (!currentDraft || currentDraft.revision !== row.workflow.draftRevision) {
            next[row.key] = {
              value: row.workflow.draftContent || '',
              revision: row.workflow.draftRevision,
            };
          }
        }
        return next;
      });
      return true;
    } catch (loadError) {
      if (mounted.current) setError(getErrorMessage(loadError));
      return false;
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadQueue();
    return () => {
      mounted.current = false;
    };
  }, [loadQueue]);

  const runAction = async (issue, operation, details = {}) => {
    if (inFlightRows.current.has(issue.key)) return;
    inFlightRows.current.add(issue.key);
    setBusyRows((current) => ({ ...current, [issue.key]: true }));
    setActionErrors((current) => ({ ...current, [issue.key]: '' }));
    setActionWarnings((current) => ({ ...current, [issue.key]: '' }));

    try {
      const result = await withTimeout(
        invoke(operation, {
          customerIssueKey: issue.key,
          ...details,
        }),
        INVOCATION_TIMEOUT_MS,
        `Timed out while performing ${operation} for ${issue.key}. Refresh before retrying.`
      );
      assertCallbackMutationSucceeded(result, operation);
      await loadQueue();
    } catch (actionError) {
      const message = getErrorMessage(actionError);
      setActionErrors((current) => ({ ...current, [issue.key]: message }));
      if (isCallbackEvidenceWarning(message)) {
        setActionWarnings((current) => ({ ...current, [issue.key]: message }));
        await loadQueue();
      } else if (/timed out/i.test(message)) {
        setActionWarnings((current) => ({
          ...current,
          [issue.key]: 'The request timed out and may have been saved. The queue was refreshed before retrying.',
        }));
        await loadQueue();
      }
    } finally {
      inFlightRows.current.delete(issue.key);
      if (mounted.current) {
        setBusyRows((current) => ({ ...current, [issue.key]: false }));
      }
    }
  };

  if (loading && !data) {
    return (
      <Stack space="space.200">
        <Heading size="large">Release Callbacks</Heading>
        <Spinner />
        <Text>Loading callback readiness and workflow records for {projectKey}...</Text>
      </Stack>
    );
  }

  if (error && !data) {
    return (
      <Stack space="space.200">
        <Heading size="large">Release Callbacks</Heading>
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
        <Button isDisabled={loading} onClick={() => void loadQueue()}>
          {loading ? 'Loading...' : 'Try again'}
        </Button>
      </Stack>
    );
  }

  const permission = data?.completionAttestationPermission;
  const canManage = permission?.canManage === true;
  const permissionDenied = permission?.status === 'denied';
  const permissionUnavailable = !canManage && !permissionDenied;

  return (
    <Stack space="space.300">
      <Heading size="large">Release Callbacks</Heading>
      <Text>Project: {data?.projectKey || projectKey}</Text>
      <Text>
        Review eligible customer issues, prepare and approve a draft, then record
        contact and resolution only after those human actions occur. Drafts are
        for review only and are never sent by this app.
      </Text>

      <SectionMessage appearance="information">
        <Text>
          Each write is revalidated by the backend against current release
          evidence and project-admin permission. Do not rely on a displayed
          readiness value as authorization to transition.
        </Text>
      </SectionMessage>

      {permissionDenied && (
        <SectionMessage appearance="warning">
          <Text>
            Project administrator permission is required to create callbacks,
            read workflow history, and perform lifecycle actions. Queue
            readiness remains visible; workflow details and actions are
            unavailable.
          </Text>
        </SectionMessage>
      )}
      {permissionUnavailable && (
        <SectionMessage appearance="error">
          <Text>
            Project administrator permission could not be verified. Callback
            workflow details and actions are disabled until permission can be
            verified.
          </Text>
        </SectionMessage>
      )}
      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      <Button isDisabled={loading} onClick={() => void loadQueue()}>
        {loading ? 'Refreshing...' : 'Refresh'}
      </Button>

      <Heading size="medium">Project callback queue</Heading>
      {rows.length === 0 ? (
        <SectionMessage appearance="information">
          <Text>
            No customer-reported issues are currently designated in this
            project.
          </Text>
        </SectionMessage>
      ) : (
        <>
          {!rows.some((row) =>
            row.callbackEligibility?.readinessState === 'eligible' &&
            row.verdict === 'Fix Released'
          ) && (
            <SectionMessage appearance="information">
              <Text>
                No customer issues currently meet callback eligibility. The
                evidence-based reason for each issue is shown below.
              </Text>
            </SectionMessage>
          )}
          {rows.map((row) => {
            const workflow = row.workflow;
            const isBusy = busyRows[row.key] === true;
            const actions = getCallbackActionAvailability({
              issue: row,
              workflow,
              workflowLoaded: row.workflowLoaded,
              workflowError: row.workflowError,
              canManage,
              busy: isBusy || loading,
            });
            const draftInput = draftInputs[row.key]?.value || '';
            const unsavedDraft = hasUnsavedCallbackDraft(workflow, draftInput);
            const contactNote = contactInputs[row.key] || '';
            const resolutionNote = resolutionInputs[row.key] || '';
            const readinessState = row.callbackEligibility?.readinessState;
            const evidenceWarning = getCallbackEvidenceWarning(
              row,
              workflow,
              row.auditHistory
            );
            const latestAudit = row.auditHistory.slice(-10).reverse();
            const priorityRank = row.priorityRank ?? workflow?.priorityRank;
            const approvalStatus = workflow?.approvedDraftRevision !== null &&
              workflow?.approvedDraftRevision !== undefined
              ? `Approved for draft revision ${workflow.approvedDraftRevision}`
              : 'Not approved';
            const canEditDraft = actions.canPrepareDraft;

            return (
              <Box key={row.key}>
                <Stack space="space.200">
                  <Heading size="small">{row.key}: {row.summary}</Heading>
                  <Text>
                    Readiness: {getCallbackReadinessLabel(readinessState)}
                  </Text>
                  <Text>
                    Lifecycle stage: {workflow?.lifecycleStage ||
                      (row.workflowError ? 'Unavailable' : 'Not created')}
                  </Text>
                  <Text>
                    Priority: {row.priority || 'Missing'}
                    {priorityRank ? ` - queue rank ${priorityRank}` : ''}
                  </Text>
                  {(row.priorityReason || workflow?.priorityReason) && (
                    <Text>
                      Priority reason: {row.priorityReason || workflow.priorityReason}
                    </Text>
                  )}
                  <Text>
                    Reason: {row.callbackEligibility?.readinessReason ||
                      row.reason ||
                      'Readiness could not be established.'}
                  </Text>

                  <Text>
                    Draft revision: {workflow
                      ? `${workflow.draftRevision}${workflow.draftContent ? '' : ' (no current draft)'}`
                      : row.workflowError
                        ? 'Unavailable'
                        : 'Not prepared'}
                  </Text>
                  <Text>
                    Approval status: {workflow
                      ? approvalStatus
                      : row.workflowError
                        ? 'Unavailable'
                        : 'Not approved'}
                  </Text>
                  {workflow?.approvalActor && (
                    <Text>
                      Approved by account {workflow.approvalActor}
                      {workflow.approvalAtMs
                        ? ` on ${new Date(Number(workflow.approvalAtMs)).toLocaleString()}`
                        : ''}
                    </Text>
                  )}

                  {evidenceWarning && (
                    <SectionMessage appearance="warning">
                      <Text>{evidenceWarning}</Text>
                    </SectionMessage>
                  )}
                  {actionWarnings[row.key] && (
                    <SectionMessage appearance="warning">
                      <Text>{actionWarnings[row.key]}</Text>
                    </SectionMessage>
                  )}
                  {row.workflowError && (
                    <SectionMessage appearance={
                      row.workflowError.toLowerCase().includes('permission')
                        ? 'warning'
                        : 'error'
                    }>
                      <Text>{row.workflowError}</Text>
                    </SectionMessage>
                  )}
                  {actionErrors[row.key] && (
                    <SectionMessage appearance="error">
                      <Text>{actionErrors[row.key]}</Text>
                    </SectionMessage>
                  )}

                  {!workflow && actions.canCreate && (
                    <Button
                      isDisabled={isBusy || loading}
                      onClick={() => void runAction(row, 'createCallback')}
                    >
                      {isBusy ? 'Creating callback...' : 'Create callback'}
                    </Button>
                  )}

                  {workflow && canEditDraft && (
                    <Stack space="space.100">
                      <Label labelFor={`callback-draft-${row.key}`}>
                        Draft text (revision {workflow.draftRevision}; review
                        only, not sent)
                      </Label>
                      <TextArea
                        id={`callback-draft-${row.key}`}
                        name={`callback-draft-${row.key}`}
                        value={draftInput}
                        onChange={(event) =>
                          setDraftInputs((current) => ({
                            ...current,
                            [row.key]: {
                              value: event.target.value || '',
                              revision: workflow.draftRevision,
                            },
                          }))
                        }
                      />
                      {workflow.lifecycleStage === 'Approved' && (
                        <SectionMessage appearance="warning">
                          <Text>
                            Preparing an edited draft creates a new revision and
                            invalidates the existing approval.
                          </Text>
                        </SectionMessage>
                      )}
                      {unsavedDraft && (
                        <SectionMessage appearance="warning">
                          <Text>
                            This text differs from the saved draft. Save it as a
                            new revision before approving or recording contact.
                          </Text>
                        </SectionMessage>
                      )}
                      <Button
                        isDisabled={isBusy || loading || !draftInput.trim()}
                        onClick={() => void runAction(row, 'prepareCallbackDraft', {
                          draftContent: draftInput,
                          expectedStateVersion: workflow.stateVersion,
                        })}
                      >
                        {isBusy
                          ? 'Saving draft...'
                          : workflow.lifecycleStage === 'Approved'
                            ? 'Prepare revised draft'
                            : workflow.draftRevision > 0
                              ? 'Save new draft revision'
                              : 'Prepare draft'}
                      </Button>
                    </Stack>
                  )}

                  {workflow?.draftContent && !canEditDraft && (
                    <Stack space="space.100">
                      <Text>Current approved draft:</Text>
                      <Text>{workflow.draftContent}</Text>
                    </Stack>
                  )}

                  {workflow && actions.canApprove && (
                    <Button
                      isDisabled={isBusy || loading || unsavedDraft}
                      onClick={() => void runAction(row, 'approveCallbackDraft', {
                        expectedStateVersion: workflow.stateVersion,
                      })}
                    >
                      {isBusy ? 'Approving draft...' : 'Approve this draft'}
                    </Button>
                  )}

                  {workflow && actions.canRecordContact && (
                    <Stack space="space.100">
                      <Label labelFor={`callback-contact-${row.key}`}>
                        Human-recorded customer contact details
                      </Label>
                      <TextArea
                        id={`callback-contact-${row.key}`}
                        name={`callback-contact-${row.key}`}
                        value={contactNote}
                        onChange={(event) =>
                          setContactInputs((current) => ({
                            ...current,
                            [row.key]: event.target.value || '',
                          }))
                        }
                      />
                      <Button
                        isDisabled={
                          isBusy || loading || !contactNote.trim() || unsavedDraft
                        }
                        onClick={() => void runAction(row, 'recordCallbackContact', {
                          contactNote,
                          expectedStateVersion: workflow.stateVersion,
                        })}
                      >
                        {isBusy ? 'Recording contact...' : 'Record customer contact'}
                      </Button>
                    </Stack>
                  )}

                  {workflow && actions.canRecordResolution && (
                    <Stack space="space.100">
                      <Label labelFor={`callback-resolution-${row.key}`}>
                        Human-confirmed customer resolution details
                      </Label>
                      <TextArea
                        id={`callback-resolution-${row.key}`}
                        name={`callback-resolution-${row.key}`}
                        value={resolutionNote}
                        onChange={(event) =>
                          setResolutionInputs((current) => ({
                            ...current,
                            [row.key]: event.target.value || '',
                          }))
                        }
                      />
                      <Button
                        isDisabled={isBusy || loading || !resolutionNote.trim()}
                        onClick={() => void runAction(row, 'recordCallbackResolution', {
                          resolutionNote,
                          expectedStateVersion: workflow.stateVersion,
                        })}
                      >
                        {isBusy ? 'Recording resolution...' : 'Record customer resolution'}
                      </Button>
                    </Stack>
                  )}

                  {workflow && row.auditHistory.length > 0 && (
                    <Stack space="space.100">
                      <Heading size="small">Audit history</Heading>
                      {row.auditHistory.length > latestAudit.length && (
                        <Text>
                          Showing the latest {latestAudit.length} of {row.auditHistory.length} events.
                        </Text>
                      )}
                      {latestAudit.map((event) => (
                        <Box key={event.eventId || `${event.eventType}-${event.recordedAtMs}`}>
                          <Stack space="space.050">
                            <Text>
                              {String(event.eventType || 'Unknown event').replaceAll('_', ' ')}
                              {' - '}
                              {event.actorAccountId || 'Unknown actor'}
                              {Number.isFinite(Number(event.recordedAtMs))
                                ? ` - ${new Date(Number(event.recordedAtMs)).toLocaleString()}`
                                : ''}
                            </Text>
                            {getAuditEventDescription(event) && (
                              <Text>{getAuditEventDescription(event)}</Text>
                            )}
                          </Stack>
                        </Box>
                      ))}
                    </Stack>
                  )}
                </Stack>
              </Box>
            );
          })}
        </>
      )}
    </Stack>
  );
};

export default CallbackQueue;
