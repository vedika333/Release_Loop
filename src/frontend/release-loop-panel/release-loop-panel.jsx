
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Stack,
  SectionMessage,
  Heading,
  Box,
  Divider
} from '@forge/react';
import { invoke, view } from '@forge/bridge';

const App = () => {
  const [issue, setIssue] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const loadEvidence = async () => {
      try {
        const context = await view.getContext();
        const issueKey = context?.extension?.issue?.key;

        if (!issueKey) {
          throw new Error('Could not identify the current Jira issue.');
        }

        const result = await invoke('getIssueEvidence', {
          issueKey
        });

        if (!result || result.error) {
          throw new Error(
            result?.error || 'Could not fetch release evidence.'
          );
        }

        setIssue(result);
      } catch (err) {
        console.error('Release Loop error:', err);
        setError(err.message || 'Something went wrong.');
      } finally {
        setLoading(false);
      }
    };

    loadEvidence();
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

      <SectionMessage appearance="info">
        <Text>Customer issue: {issue.issueKey}</Text>
      </SectionMessage>

      <Text weight="bold">{issue.summary}</Text>
      <Text>Status: {issue.status || 'Unknown'}</Text>

      <Divider />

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
                <Text color="danger">{linked.error}</Text>
              ) : (
                <>
                  <Text>Status: {linked.status || 'Unknown'}</Text>

                  <Text>
                    Resolution: {linked.resolution || 'Not resolved'}
                  </Text>

                  <Text weight="bold">Fix Versions:</Text>

                  {linked.fixVersions?.length ? (
                    linked.fixVersions.map((version, index) => (
                      <Text key={`${version.name}-${index}`}>
                        {version.name} — {
                          version.released ? 'Released' : 'Unreleased'
                        }
                      </Text>
                    ))
                  ) : (
                    <Text>No Fix Version assigned.</Text>
                  )}
                </>
              )}

              <Divider />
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

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
