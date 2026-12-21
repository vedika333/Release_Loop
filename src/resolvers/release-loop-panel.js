
import api, { route } from '@forge/api';

const JIRA_REQUEST_TIMEOUT_MS = 10_000;

const getErrorMessage = (error) => (
  error instanceof Error ? error.message : String(error)
);

const describeJiraFailure = (issueKey, status) => {
  if (status === 401 || status === 403) {
    return `Jira denied access to ${issueKey} (HTTP ${status}). Check the app's Jira permissions and access to the project.`;
  }

  if (status === 404) {
    return `Jira issue ${issueKey} was not found or is not visible to the app (HTTP 404).`;
  }

  return `Jira request for ${issueKey} failed (HTTP ${status}).`;
};

const requestJiraWithTimeout = async (jiraRoute, issueKey, purpose) => {
  const controller = new AbortController();
  const timeoutMessage = `Jira request for ${issueKey} timed out after ${JIRA_REQUEST_TIMEOUT_MS / 1000} seconds.`;
  let timeoutId;

  try {
    console.info(`Release Loop: ${purpose} request started`, issueKey);
    const request = (async () => {
      const response = await api.asUser().requestJira(jiraRoute, {
        signal: controller.signal
      });

      console.info(
        `Release Loop: ${purpose} request completed`,
        issueKey,
        response.status
      );
      const data = response.ok ? await response.json() : null;
      return { response, data };
    })();

    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error(timeoutMessage));
      }, JIRA_REQUEST_TIMEOUT_MS);
    });

    return await Promise.race([request, timeout]);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(timeoutMessage);
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
};

const getIssueEvidence = async (req) => {
  const rawIssueKey = req.payload?.issueKey;
  const issueKey = typeof rawIssueKey === 'string'
    ? rawIssueKey.trim().toUpperCase()
    : '';

  console.info('Release Loop: resolver started', issueKey || 'missing issue key');

  try {
    if (!issueKey) {
      return { error: 'Jira issue key is missing.' };
    }

    // Fetch the customer issue and its linked issues
    const { response, data: issue } = await requestJiraWithTimeout(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,fixVersions,resolution,issuelinks`,
      issueKey,
      'customer issue'
    );

    if (!response.ok) {
      return { error: describeJiraFailure(issueKey, response.status) };
    }

    const fields = issue.fields;
    if (!fields) {
      throw new Error(`Jira returned no fields for issue ${issueKey}.`);
    }

    const linkedByKey = new Map();
    for (const link of fields.issuelinks || []) {
      const linked = link.inwardIssue || link.outwardIssue;
      if (!linked?.key) continue;
      const existing = linkedByKey.get(linked.key);
      const linkStatus = linked.fields?.status?.name || null;
      if (existing) {
        if (!existing.statusName && linkStatus) existing.statusName = linkStatus;
        if (existing.summary === 'Summary unavailable' && linked.fields?.summary) {
          existing.summary = linked.fields.summary;
        }
        continue;
      }
      linkedByKey.set(linked.key, {
        key: linked.key,
        summary: linked.fields?.summary || 'Summary unavailable',
        statusName: linkStatus,
        linkType: link.type?.name || 'Unknown link type'
      });
    }
    const linkedKeys = Array.from(linkedByKey.values());

    console.info('Release Loop: linked issues found', issueKey, linkedKeys.length);

    // Fetch detailed evidence for each linked issue
    const linkedIssues = await Promise.all(
      linkedKeys.map(async (linked) => {
        try {
          const { response: linkedResponse, data } = await requestJiraWithTimeout(
            route`/rest/api/3/issue/${linked.key}?fields=summary,status,issuetype,fixVersions,resolution`,
            linked.key,
            'linked issue'
          );

          if (!linkedResponse.ok) {
            const failure = describeJiraFailure(linked.key, linkedResponse.status);
            return {
              ...linked,
              status: 'Unavailable',
              statusUnavailableReason: failure,
              error: failure,
            };
          }

          if (!data.fields) {
            throw new Error(`Jira returned no fields for issue ${linked.key}.`);
          }

          const jiraStatusName = data.fields.status?.name || null;
          const status = jiraStatusName || linked.statusName;
          return {
            key: data.key,
            summary: data.fields.summary || linked.summary,
            status: status || 'Unavailable',
            statusSource: jiraStatusName ? 'issue details' : linked.statusName ? 'issue link' : null,
            statusUnavailableReason: status
              ? null
              : `Jira returned linked issue ${linked.key} without fields.status.name, and the issue-link payload contained no status.`,
            resolution: data.fields.resolution?.name || null,
            fixVersions: (data.fields.fixVersions || []).map((version) => ({
              name: version.name,
              released: version.released,
              releaseDate: version.releaseDate || null
            })),
            linkType: linked.linkType
          };
        } catch (error) {
          const message = getErrorMessage(error);
          console.error('Release Loop: linked issue request failed', linked.key, message);
          return {
            ...linked,
            status: 'Unavailable',
            statusUnavailableReason: message,
            error: message,
          };
        }
      })
    );

    const fixVersions = (fields.fixVersions || []).map((version) => ({
      name: version.name,
      released: version.released,
      releaseDate: version.releaseDate || null
    }));

    console.info('Release Loop: evidence response ready', issueKey);
    return {
      issueKey: issue.key,
      summary: fields.summary || 'Summary unavailable',
      status: fields.status?.name || null,
      resolution: fields.resolution?.name || null,
      fixVersions,
      linkedIssues
    };
  } catch (error) {
    const message = getErrorMessage(error);
    console.error('Release Loop evidence error:', issueKey, message, error);
    return {
      error: `Could not fetch Jira evidence${issueKey ? ` for ${issueKey}` : ''}: ${message}`
    };
  }
};

export function registerIssueEvidenceResolver(resolver) {
  resolver.define('getIssueEvidence', getIssueEvidence);
}
