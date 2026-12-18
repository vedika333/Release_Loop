
import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';

const resolver = new Resolver();
const JIRA_REQUEST_TIMEOUT_MS = 10_000;

const requestJiraWithTimeout = async (jiraRoute) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), JIRA_REQUEST_TIMEOUT_MS);

  try {
    return await api.asApp().requestJira(jiraRoute, {
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeoutId);
  }
};

resolver.define('getIssueEvidence', async (req) => {
  console.log('RELEASE LOOP: resolver started', req.payload);
  try {
    const issueKey = req.payload?.issueKey?.trim().toUpperCase();

    if (!issueKey) {
      return { error: 'Jira issue key is missing.' };
    }

    // Fetch the customer issue and its linked issues
    const response = await requestJiraWithTimeout(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,fixVersions,issuelinks`
    );

    if (!response.ok) {
      return { error: `Could not fetch ${issueKey}. Check Jira permissions.` };
    }

    const issue = await response.json();
    const fields = issue.fields;

    const linkedKeys = (fields.issuelinks || []).map(link => {
      const linked = link.inwardIssue || link.outwardIssue;

      return {
        key: linked.key,
        summary: linked.fields?.summary || 'Summary unavailable',
        linkType: link.type.name
      };
    });

    // Fetch detailed evidence for each linked issue
    const linkedIssues = await Promise.all(
      linkedKeys.map(async (linked) => {
        const result = await requestJiraWithTimeout(
          route`/rest/api/3/issue/${linked.key}?fields=summary,status,issuetype,fixVersions,resolution`
        );

        if (!result.ok) {
          return { ...linked, error: 'Could not access this issue.' };
        }

        const data = await result.json();

        return {
          key: data.key,
          summary: data.fields.summary,
          status: data.fields.status?.name,
          resolution: data.fields.resolution?.name || null,
          fixVersions: (data.fields.fixVersions || []).map(version => ({
            name: version.name,
            released: version.released
          })),
          linkType: linked.linkType
        };
      })
    );

    return {
      issueKey: issue.key,
      summary: fields.summary,
      status: fields.status?.name,
      linkedIssues
    };

  } catch (error) {
    console.error('Release Loop evidence error:', error);
    return { error: 'Something went wrong while fetching Jira evidence.' };
  }
});

export const handler = resolver.getDefinitions();
