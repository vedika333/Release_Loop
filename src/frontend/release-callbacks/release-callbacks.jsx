import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  Heading,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const getErrorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmationError, setConfirmationError] = useState('');
  const [classificationError, setClassificationError] = useState('');
  const [selectedIssueTypeIds, setSelectedIssueTypeIds] = useState([]);
  const [savingClassification, setSavingClassification] = useState(false);
  const [updating, setUpdating] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await invoke('getCallbackData');
      if (!result || result.error) {
        throw new Error(result?.error || 'The resolver returned no callback data.');
      }
      setData(result);
      setSelectedIssueTypeIds(result.selectedIssueTypeIds || []);
    } catch (loadError) {
      setError(getErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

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

  const saveClassification = async () => {
    setSavingClassification(true);
    setClassificationError('');
    try {
      const result = await invoke('setCustomerIssueTypes', {
        issueTypeIds: selectedIssueTypeIds,
      });
      if (!result || result.error) {
        throw new Error(result?.error || 'Could not save customer issue classification.');
      }
      await loadData();
    } catch (saveError) {
      setClassificationError(getErrorMessage(saveError));
    } finally {
      setSavingClassification(false);
    }
  };

  const toggleIssueType = (issueTypeId, checked) => {
    setSelectedIssueTypeIds((current) => {
      if (checked) return current.includes(issueTypeId) ? current : [...current, issueTypeId];
      return current.filter((id) => id !== issueTypeId);
    });
    setClassificationError('');
  };

  const renderIssue = (issue, ready) => (
    <SectionMessage
      key={issue.key}
      appearance={ready ? 'success' : 'information'}
    >
      <Stack space="space.200">
        <Heading size="small">{issue.key}: {issue.summary}</Heading>
        <Text>Customer issue type: {issue.issueType}</Text>
        <Text>Customer issue status: {issue.status}</Text>
        <Text>Verdict: {issue.verdict}</Text>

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
            return (
              <Box key={fix.key}>
                <Stack space="space.100">
                  <Text>{fix.key}: {fix.summary}</Text>
                  <Text>Link type: {fix.linkType}</Text>
                  {fix.error ? (
                    <SectionMessage appearance="error">
                      <Text>{fix.error}</Text>
                    </SectionMessage>
                  ) : (
                    <>
                      <Text>Status: {fix.status}</Text>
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
                  <Button
                    appearance={fix.confirmed ? 'subtle' : 'default'}
                    isDisabled={updating === actionKey}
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
        <Button onClick={() => loadData()}>Try again</Button>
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
      {classificationError && (
        <SectionMessage appearance="error">
          <Text>{classificationError}</Text>
        </SectionMessage>
      )}

      <Button onClick={() => loadData()} isDisabled={loading}>
        {loading ? 'Refreshing...' : 'Refresh'}
      </Button>

      <Heading size="medium">Customer Issue Classification</Heading>
      <Text>
        Select the Jira issue types used for customer-reported issues in this
        project. Other issue types will only appear as linked engineering fixes.
      </Text>
      {data?.availableIssueTypes?.length ? (
        <Stack space="space.100">
          {data.availableIssueTypes.map((issueType) => (
            <Checkbox
              key={issueType.id}
              value={issueType.id}
              label={issueType.name}
              isChecked={selectedIssueTypeIds.includes(issueType.id)}
              onChange={(event) =>
                toggleIssueType(issueType.id, event.target.checked === true)
              }
            />
          ))}
        </Stack>
      ) : (
        <Text>No Jira issue types were found in this project.</Text>
      )}
      <Button
        onClick={() => saveClassification()}
        isDisabled={savingClassification || loading}
      >
        {savingClassification ? 'Saving classification...' : 'Save customer issue types'}
      </Button>
      {data?.classificationRequired && (
        <SectionMessage appearance="information">
          <Text>
            Choose and save at least one issue type to classify customer-reported
            issues. No primary issue entries are shown until classification is set.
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

ForgeReconciler.render(<App />);
