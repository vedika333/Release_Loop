import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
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
  Text,
  TextArea,
  Textfield,
  xcss,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';
import {
  assertCallbackMutationSucceeded,
  filterAndSortCallbackQueueRows,
  formatCallbackActor,
  getCallbackActionAvailability,
  getCallbackEvidenceWarning,
  getCallbackQueueMetrics,
  getCallbackQueueRows,
  getCallbackReadinessLabel,
  getCallbackStatusPresentation,
  getLifecycleConsistencyWarning,
  getRowLastActivityMs,
  getRowOutstandingVerification,
  hasUnsavedCallbackDraft,
  isCallbackEvidenceWarning,
} from './callback-queue-ui.mjs';
import { buildCustomerDraftSuggestion } from './issue-panel-ui.mjs';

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

const FILTER_OPTIONS = [
  { id: 'all', label: 'All issues' },
  { id: 'ready', label: 'Ready for follow-up' },
  { id: 'needs-attention', label: 'Needs attention' },
  { id: 'awaiting-approval', label: 'Awaiting approval' },
  { id: 'awaiting-customer', label: 'Awaiting customer confirmation' },
  { id: 'completed', label: 'Completed' },
];

const SORT_OPTIONS = [
  { id: 'priority', label: 'Priority' },
  { id: 'readiness', label: 'Readiness' },
  { id: 'recent', label: 'Recent activity' },
];

const metricCardStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.200',
  flexGrow: 1,
  minWidth: '160px',
});

const issueCardStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.200',
});

const statusCellStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderRadius: 'border.radius.100',
  padding: 'space.100',
  flexGrow: 1,
  minWidth: '140px',
});

const outstandingBoxStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.100',
});

const expandedSectionStyles = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.200',
});

const auditEventStyles = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.100',
  backgroundColor: 'elevation.surface',
});

const guideContainerStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.100',
  padding: 'space.200',
});

const CallbackQueue = ({ projectKey }) => {
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('priority');
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedAudits, setExpandedAudits] = useState({});
  const [showSafetyNote, setShowSafetyNote] = useState(false);
  const [showTerminologyGuide, setShowTerminologyGuide] = useState(false);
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
        <Heading size="large">Customer follow-ups</Heading>
        <Spinner />
        <Text>Loading release readiness and callback records for {projectKey}...</Text>
      </Stack>
    );
  }

  if (error && !data) {
    return (
      <Stack space="space.200">
        <Heading size="large">Customer follow-ups</Heading>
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
  const activeProjectKey = data?.projectKey || projectKey;
  const metrics = getCallbackQueueMetrics(rows);
  const visibleRows = filterAndSortCallbackQueueRows(rows, {
    filter,
    search,
    sortBy,
  });

  return (
    <Stack space="space.300">
      {/* 1. Page Header */}
      <Inline spread="space-between" alignBlock="start" shouldWrap space="space.200">
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge appearance="inprogress">Release Loop</Lozenge>
            <Lozenge appearance="default">{activeProjectKey}</Lozenge>
          </Inline>
          <Heading size="large">Customer follow-ups</Heading>
          <Text>
            Track released fixes, coordinate customer follow-ups and maintain accountability.
          </Text>
        </Stack>
        <ButtonGroup>
          <Button appearance="subtle" onClick={() => setShowSafetyNote((value) => !value)}>
            {showSafetyNote ? 'Hide verification note' : 'Verification policy'}
          </Button>
          <Button isDisabled={loading} onClick={() => void loadQueue()}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </Button>
        </ButtonGroup>
      </Inline>

      {showSafetyNote && (
        <SectionMessage appearance="information">
          <Text>
            Drafts are for review only and are never sent by this app. Every lifecycle
            transition is revalidated by the backend against live Jira release evidence
            and project-administrator permissions. Jira Fix Version status does not
            confirm production deployment or customer resolution.
          </Text>
        </SectionMessage>
      )}

      {permissionDenied && (
        <SectionMessage appearance="warning">
          <Text>
            Project administrator permission is required to create callbacks, read
            workflow history, and perform lifecycle actions. Queue readiness remains
            visible.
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

      {/* 2. Summary Metrics */}
      <Inline space="space.200" shouldWrap>
        <Box xcss={metricCardStyles}>
          <Stack space="space.050">
            <Text>Ready for follow-up</Text>
            <Heading size="medium">{metrics.readyForFollowUp}</Heading>
          </Stack>
        </Box>
        <Box xcss={metricCardStyles}>
          <Stack space="space.050">
            <Text>Awaiting approval</Text>
            <Heading size="medium">{metrics.awaitingApproval}</Heading>
          </Stack>
        </Box>
        <Box xcss={metricCardStyles}>
          <Stack space="space.050">
            <Text>Awaiting customer confirmation</Text>
            <Heading size="medium">{metrics.awaitingCustomerConfirmation}</Heading>
          </Stack>
        </Box>
        <Box xcss={metricCardStyles}>
          <Stack space="space.050">
            <Text>Completed</Text>
            <Heading size="medium">{metrics.completed}</Heading>
          </Stack>
        </Box>
      </Inline>

      {/* 3. Search, Filters & Sorting Toolbar */}
      <Stack space="space.150">
        <Inline space="space.100" shouldWrap>
          {FILTER_OPTIONS.map((option) => (
            <Button
              key={option.id}
              appearance={filter === option.id ? 'primary' : 'default'}
              onClick={() => setFilter(option.id)}
            >
              {option.label}
            </Button>
          ))}
        </Inline>
        <Inline spread="space-between" alignBlock="end" shouldWrap space="space.200">
          <Box xcss={xcss({ flexGrow: 1, minWidth: '240px' })}>
            <Stack space="space.050">
              <Label labelFor="callback-queue-search">Search issues</Label>
              <Textfield
                id="callback-queue-search"
                name="callback-queue-search"
                placeholder="Search by issue key or summary"
                value={search}
                onChange={(event) => setSearch(event.target.value || '')}
              />
            </Stack>
          </Box>
          <Stack space="space.050">
            <Text>Sort by</Text>
            <Inline space="space.100" shouldWrap>
              {SORT_OPTIONS.map((option) => (
                <Button
                  key={option.id}
                  appearance={sortBy === option.id ? 'primary' : 'subtle'}
                  onClick={() => setSortBy(option.id)}
                >
                  {option.label}
                </Button>
              ))}
            </Inline>
          </Stack>
        </Inline>
      </Stack>

      {/* Customer Follow-up Queue */}
      {rows.length === 0 ? (
        <SectionMessage appearance="information">
          <Text>
            No customer-reported issues are currently designated in {activeProjectKey}.
            Designate customer issues from an issue panel to track them here.
          </Text>
        </SectionMessage>
      ) : visibleRows.length === 0 ? (
        <SectionMessage appearance="information">
          <Stack space="space.100">
            <Text>No customer issues match the current filter or search query.</Text>
            <Button
              appearance="subtle"
              onClick={() => {
                setFilter('all');
                setSearch('');
              }}
            >
              Clear filters
            </Button>
          </Stack>
        </SectionMessage>
      ) : (
        <Stack space="space.200">
          {visibleRows.map((row) => {
            const workflow = row.workflow;
            const statusInfo = getCallbackStatusPresentation(row);
            const isBusy = busyRows[row.key] === true;
            const isExpanded = expandedRows[row.key] === true;
            const isAuditExpanded = expandedAudits[row.key] === true;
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
            const lifecycleConsistencyWarning = getLifecycleConsistencyWarning(row);
            const latestAudit = row.auditHistory.slice(-10).reverse();
            const recentEvent = latestAudit[0] || null;
            const lastActivityMs = getRowLastActivityMs(row);
            const outstandingItems = getRowOutstandingVerification(row);
            const confirmedFixes = Array.isArray(row.confirmedFixKeys)
              ? row.confirmedFixKeys
              : [];
            const releasedVersions = Array.isArray(row.releasedVersions)
              ? row.releasedVersions
              : [];
            const approvalStatus = workflow?.approvedDraftRevision !== null
              && workflow?.approvedDraftRevision !== undefined
              ? `Approved (rev ${workflow.approvedDraftRevision})`
              : 'Not approved';

            return (
              <Box key={row.key} xcss={issueCardStyles}>
                <Stack space="space.150">
                  {/* Issue Row Header */}
                  <Inline spread="space-between" alignBlock="center" shouldWrap space="space.150">
                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      <Heading size="small">{row.key}: {row.summary}</Heading>
                      <Lozenge appearance={statusInfo.appearance}>{statusInfo.label}</Lozenge>
                    </Inline>
                    <ButtonGroup>
                      <Button
                        appearance="subtle"
                        onClick={() => void router.open(`/browse/${row.key}`)}
                      >
                        Open issue
                      </Button>
                      <Button
                        appearance={isExpanded ? 'primary' : 'default'}
                        onClick={() => setExpandedRows((current) => ({
                          ...current,
                          [row.key]: !current[row.key],
                        }))}
                      >
                        {isExpanded ? 'Hide details' : 'Inspect'}
                      </Button>
                    </ButtonGroup>
                  </Inline>

                  {/* Structured Status Fields */}
                  <Inline space="space.100" shouldWrap>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Priority</Text>
                        <Text weight="bold">{row.priority || 'Unspecified'}</Text>
                      </Stack>
                    </Box>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Readiness</Text>
                        <Text weight="bold">{getCallbackReadinessLabel(readinessState)}</Text>
                      </Stack>
                    </Box>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Stage</Text>
                        <Text weight="bold">
                          {workflow?.lifecycleStage || (row.workflowError ? 'Unavailable' : 'Not started')}
                        </Text>
                      </Stack>
                    </Box>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Approval</Text>
                        <Text weight="bold">{approvalStatus}</Text>
                      </Stack>
                    </Box>
                  </Inline>

                  {/* Predictable Fix & Release Summary */}
                  <Inline space="space.100" shouldWrap>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Confirmed fixes</Text>
                        <Text weight="bold">
                          {confirmedFixes.length ? confirmedFixes.join(', ') : 'None'}
                        </Text>
                      </Stack>
                    </Box>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Release version{releasedVersions.length === 1 ? '' : 's'}</Text>
                        <Text weight="bold">
                          {releasedVersions.length ? releasedVersions.join(', ') : 'None'}
                        </Text>
                      </Stack>
                    </Box>
                    <Box xcss={statusCellStyles}>
                      <Stack space="space.050">
                        <Text>Last activity</Text>
                        <Text weight="bold">
                          {lastActivityMs > 0
                            ? new Date(lastActivityMs).toLocaleString()
                            : 'No activity recorded'}
                        </Text>
                      </Stack>
                    </Box>
                  </Inline>

                  {/* Separated Outstanding Verification */}
                  {outstandingItems.length > 0 && (
                    <Box xcss={outstandingBoxStyles}>
                      <Stack space="space.050">
                        <Text weight="bold">Outstanding actions</Text>
                        <Text>{outstandingItems.join(' ')}</Text>
                      </Stack>
                    </Box>
                  )}

                  {recentEvent && !isExpanded && (
                    <Text>
                      Recent activity: {String(recentEvent.eventType || 'Event').replaceAll('_', ' ')} by{' '}
                      {formatCallbackActor(recentEvent.actorDisplayName || recentEvent.actorAccountId)}
                      {Number.isFinite(Number(recentEvent.recordedAtMs))
                        ? ` (${new Date(Number(recentEvent.recordedAtMs)).toLocaleString()})`
                        : ''}
                    </Text>
                  )}

                  {lifecycleConsistencyWarning && (
                    <SectionMessage appearance="warning">
                      <Text>{lifecycleConsistencyWarning}</Text>
                    </SectionMessage>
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

                  {/* 5. Expanded Issue Details & 6. Activity / Audit History */}
                  {isExpanded && (
                    <Box xcss={expandedSectionStyles}>
                      <Stack space="space.150">
                      <Text>
                        Evidence summary: {row.callbackEligibility?.readinessReason ||
                          row.reason ||
                          'Readiness could not be established.'}
                      </Text>
                      <Text>
                        Drafts are for review only and are never sent by this app.
                      </Text>

                      {!workflow && actions.canCreate && (
                        <Button
                          appearance="primary"
                          isDisabled={isBusy || loading}
                          onClick={() => void runAction(row, 'createCallback')}
                        >
                          {isBusy ? 'Creating callback...' : 'Create callback'}
                        </Button>
                      )}

                      {workflow && actions.canPrepareDraft && (
                        <Stack space="space.100">
                          <Label labelFor={`callback-draft-${row.key}`}>
                            Customer response draft (revision {workflow.draftRevision}; review only, not sent)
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
                          <ButtonGroup>
                            <Button
                              appearance="subtle"
                              isDisabled={isBusy || loading}
                              onClick={() => {
                                const suggested = buildCustomerDraftSuggestion({
                                  verdict: row.verdict,
                                  customerIssue: row,
                                  releasedVersions,
                                  confirmedFixes: (Array.isArray(row.fixes) ? row.fixes : []).filter(
                                    (fix) => fix.confirmed
                                  ),
                                });
                                setDraftInputs((current) => ({
                                  ...current,
                                  [row.key]: {
                                    value: suggested,
                                    revision: workflow.draftRevision,
                                  },
                                }));
                              }}
                            >
                              Generate draft
                            </Button>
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
                                  ? 'Revise / Reject approval'
                                  : workflow.draftRevision > 0
                                    ? 'Save new draft revision'
                                    : 'Prepare draft'}
                            </Button>
                            {actions.canApprove && (
                              <Button
                                appearance="primary"
                                isDisabled={isBusy || loading || unsavedDraft}
                                onClick={() => void runAction(row, 'approveCallbackDraft', {
                                  expectedStateVersion: workflow.stateVersion,
                                })}
                              >
                                {isBusy ? 'Approving draft...' : 'Approve draft'}
                              </Button>
                            )}
                          </ButtonGroup>
                        </Stack>
                      )}

                      {workflow?.draftContent && !actions.canPrepareDraft && (
                        <Stack space="space.050">
                          <Text weight="bold">Saved customer response draft:</Text>
                          <Text>{workflow.draftContent}</Text>
                        </Stack>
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
                            appearance="primary"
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
                          <Button
                            appearance="subtle"
                            onClick={() => setExpandedAudits((current) => ({
                              ...current,
                              [row.key]: !current[row.key],
                            }))}
                          >
                            {isAuditExpanded
                              ? `Hide audit history (${row.auditHistory.length})`
                              : `Audit history (${row.auditHistory.length})`}
                          </Button>
                          {isAuditExpanded && (
                            <Stack space="space.100">
                              {row.auditHistory.length > latestAudit.length && (
                                <Text>
                                  Showing the latest {latestAudit.length} of {row.auditHistory.length} events.
                                </Text>
                              )}
                              {latestAudit.map((event) => (
                                <Box key={event.eventId || `${event.eventType}-${event.recordedAtMs}`} xcss={auditEventStyles}>
                                  <Stack space="space.050">
                                    <Text>
                                      {String(event.eventType || 'Unknown event').replaceAll('_', ' ')}
                                      {' - '}
                                      {formatCallbackActor(event.actorDisplayName || event.actorAccountId)}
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
                      )}
                      </Stack>
                    </Box>
                  )}
                </Stack>
              </Box>
            );
          })}
        </Stack>
      )}

      {/* 7. Understanding Release Loop Guide */}
      <Box xcss={guideContainerStyles}>
        <Stack space="space.150">
          <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
            <Heading size="small">Understanding Release Loop</Heading>
            <Button appearance="subtle" onClick={() => setShowTerminologyGuide((value) => !value)}>
              {showTerminologyGuide ? 'Hide guide' : 'Show guide'}
            </Button>
          </Inline>
          {showTerminologyGuide && (
            <Stack space="space.200">
              <Text>
                Release Loop separates Jira engineering release evidence from customer
                communication so teams only follow up after human verification.
              </Text>

              <Stack space="space.050">
                <Heading size="small">Engineering terminology</Heading>
                <Text>• Customer-reported issue: A Jira issue explicitly designated as representing a customer problem.</Text>
                <Text>• Engineering fix: A linked Jira engineering issue that implements the code or configuration change.</Text>
                <Text>• Fix confirmation: Explicit human confirmation that a linked engineering issue actually resolves the customer issue.</Text>
                <Text>• Completion attestation: Project-administrator approval recording verification evidence for a confirmed fix.</Text>
                <Text>• Jira Done status: Indicates the engineering ticket workflow is in the Done category; it does not prove release or deployment.</Text>
                <Text>• Fix Version: A Jira version assigned to an engineering fix.</Text>
                <Text>• Released: A Jira Fix Version marked Released in Jira; it does not prove production deployment or customer receipt.</Text>
              </Stack>

              <Stack space="space.050">
                <Heading size="small">Release verdicts vs. customer resolution</Heading>
                <Text>• Released: Every confirmed fix has an active completion attestation, is in the Jira Done category, and has at least one Released Fix Version.</Text>
                <Text>• Partial: At least one confirmed fix meets the Released criteria, while another confirmed fix still has pending evidence.</Text>
                <Text>• Unverified: No fix is confirmed yet, or required completion/Jira evidence is missing, stale, or inaccessible.</Text>
                <Text>• Not Released: Confirmed fixes are not in a Released Fix Version or their completion attestation was revoked.</Text>
                <Text>None of these verdicts mean the customer issue is resolved; customer resolution requires human verification after customer contact.</Text>
              </Stack>

              <Stack space="space.050">
                <Heading size="small">Customer follow-up lifecycle</Heading>
                <Text>• Ready (Ready for follow-up): Eligible callback record created; waiting for a customer response draft.</Text>
                <Text>• Draft prepared (Awaiting approval): A response draft is saved and waiting for project-administrator approval.</Text>
                <Text>• Approved: A draft revision is bound to the current evidence snapshot and approved for human outreach (never sent automatically).</Text>
                <Text>• Contacted (Awaiting customer confirmation): A human recorded that the customer was contacted; waiting for customer confirmation.</Text>
                <Text>• Customer resolved (Completed): A human recorded genuine customer confirmation and resolution evidence.</Text>
              </Stack>

              <Stack space="space.050">
                <Heading size="small">Product architecture</Heading>
                <Text>• Deterministic Evidence Engine: Evaluates Jira status, Fix Versions, fix confirmations, and completion attestations using strict rules.</Text>
                <Text>• Teamwork Graph: Retrieves organizational and work-item relationship context as advisory information only.</Text>
                <Text>• Rovo Agent: Investigates release evidence, explains gaps, and drafts human-review responses.</Text>
                <Text>• Human approval: Maintains accountability for confirming fixes, approving drafts, contacting customers, and recording resolution.</Text>
              </Stack>

              <Stack space="space.050">
                <Heading size="small">Important distinctions</Heading>
                <Text>• Done does not mean Released.</Text>
                <Text>• Released does not mean Production Deployed.</Text>
                <Text>• Approved does not mean Sent.</Text>
                <Text>• Draft Prepared does not mean Customer Contacted.</Text>
                <Text>• Contact Recorded does not mean Customer Confirmed.</Text>
                <Text>• Customer Resolved requires genuine resolution evidence.</Text>
              </Stack>
            </Stack>
          )}
        </Stack>
      </Box>
    </Stack>
  );
};

export default CallbackQueue;
