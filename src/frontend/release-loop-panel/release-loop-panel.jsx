
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Stack,
  SectionMessage,
  Heading,
  Box
} from '@forge/react';
import { invoke, view } from '@forge/bridge';

const CONTEXT_TIMEOUT_MS = 10_000;
const INVOCATION_TIMEOUT_MS = 25_000;

const withTimeout = (promise, timeoutMs, message) => {
  let timeoutId;
  const timeout = new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
};

const getErrorMessage = (error) => (
  error instanceof Error ? error.message : String(error)
);

const renderFixVersions = (versions, emptyMessage) => (
  versions?.length ? (
    versions.map((version, index) => (
      <Text key={`${version.name}-${index}`}>
        {version.name}: {version.released ? 'Released' : 'Unreleased'}
      </Text>
    ))
  ) : (
    <Text>{emptyMessage}</Text>
  )
);

const App = () => {
  const [issue, setIssue] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let mounted = true;

    const loadEvidence = async () => {
      console.info('Release Loop: loading evidence');

      try {
        const context = await withTimeout(
          view.getContext(),
          CONTEXT_TIMEOUT_MS,
          'Timed out while reading the Jira issue context. Refresh the panel and try again.'
        );
        const issueKey = context?.extension?.issue?.key;

        if (!issueKey) {
          throw new Error('Could not identify the current Jira issue.');
        }

        console.info('Release Loop: invoking evidence resolver', issueKey);
        const result = await withTimeout(
          invoke('getIssueEvidence', { issueKey }),
          INVOCATION_TIMEOUT_MS,
          'Timed out while fetching Jira evidence. Refresh the panel and try again.'
        );

        if (!result || result.error) {
          throw new Error(
            result?.error || 'The resolver returned no Jira evidence.'
          );
        }

        if (!Array.isArray(result.linkedIssues)) {
          throw new Error('The resolver returned an unexpected evidence response.');
        }

        console.info(
          'Release Loop: evidence loaded',
          issueKey,
          result.linkedIssues.length
        );
        if (mounted) {
          setIssue(result);
        }
      } catch (err) {
        const message = getErrorMessage(err);
        console.error('Release Loop error:', message, err);
        if (mounted) {
          setError(message || 'Could not fetch Jira evidence.');
        }
      } finally {
        if (mounted) {
          setLoading(false);
        }
      }
    };

    void loadEvidence();

    return () => {
      mounted = false;
    };
  }, []);

  if (loading) {
    return (
      <Stack space="space.200">
        <Heading size="medium">Release Loop</Heading>
        <Text>Loading Jira evidence...</Text>
      </Stack>
    );
  }

  if (error) {
    return (
      <SectionMessage appearance="error">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }

  const linkedIssues = issue?.linkedIssues || [];

  return (
    <Stack space="space.200">
      <Heading size="medium">Release Loop</Heading>

      <SectionMessage appearance="information">
        <Text>Customer issue: {issue.issueKey}</Text>
      </SectionMessage>

      <Text weight="bold">{issue.summary || 'Summary unavailable'}</Text>
      <Text>Status: {issue.status || 'Unknown'}</Text>

      <Text weight="bold">Customer issue resolution:</Text>
      <Text>{issue.resolution || 'Not resolved'}</Text>
      <Text weight="bold">Customer issue Fix Versions:</Text>
      {renderFixVersions(issue.fixVersions, 'No Fix Version assigned.')}

      <Heading size="small">Linked Jira Issues</Heading>

      {linkedIssues.length === 0 ? (
        <Text>No linked issues found.</Text>
      ) : (
        linkedIssues.map((linked) => (
          <Box key={linked.key}>
            <Stack space="space.100">
              <Text weight="bold">
                {linked.key}: {linked.summary}
              </Text>

              {linked.error ? (
                <SectionMessage appearance="error">
                  <Text>{linked.error}</Text>
                </SectionMessage>
              ) : (
                <>
                  <Text>Status: {linked.status || 'Unknown'}</Text>

                  <Text>
                    Resolution: {linked.resolution || 'Not resolved'}
                  </Text>

                  <Text weight="bold">Fix Versions:</Text>
                  {renderFixVersions(
                    linked.fixVersions,
                    'No Fix Version assigned.'
                  )}
                </>
              )}
            </Stack>
          </Box>
        ))
      )}

      <SectionMessage appearance="warning">
        <Text>
          Linked issues are only candidates. A human must confirm
          which issues actually fix the customer problem.
        </Text>
      </SectionMessage>
    </Stack>
  );
};

ForgeReconciler.render(<App />);
