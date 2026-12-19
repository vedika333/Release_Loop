import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  calculateVerdict,
  deduplicateSearchIssues,
} from './release-verdict.mjs';

const resolver = new Resolver();
const SEARCH_PAGE_SIZE = 100;
const DETAIL_BATCH_SIZE = 8;
const CONFIRMATION_KEY = (projectKey, issueKey) =>
  `release-loop:confirmations:${projectKey}:${issueKey}`;

const getErrorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

function resolveProjectKey(context) {
  return (
    context?.extension?.project?.key ||
    context?.extension?.projectKey ||
    null
  );
}

function jiraErrorMessage(operation, response, body) {
  const details = body ? `: ${body.slice(0, 1000)}` : '';
  return `${operation} failed (HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''})${details}`;
}

async function requestJson(jiraRoute, options, operation) {
  const response = await api.asUser().requestJira(jiraRoute, {
    ...options,
    headers: { Accept: 'application/json', ...(options?.headers || {}) },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(jiraErrorMessage(operation, response, body));
  }

  return response.json();
}

async function searchProjectIssues(projectKey) {
  const issues = [];
  const seenTokens = new Set();
  let nextPageToken;

  do {
    const body = {
      jql: `project = ${projectKey} ORDER BY key ASC`,
      fields: ['summary', 'status', 'issuelinks'],
      maxResults: SEARCH_PAGE_SIZE,
    };
    if (nextPageToken) body.nextPageToken = nextPageToken;

    const data = await requestJson(
      route`/rest/api/3/search/jql`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      `Jira issue search for project ${projectKey}`
    );

    if (!Array.isArray(data.issues)) {
      throw new Error('Jira issue search returned an unexpected response without an issues array.');
    }

    issues.push(...data.issues);
    nextPageToken = data.nextPageToken || null;

    if (nextPageToken && seenTokens.has(nextPageToken)) {
      throw new Error('Jira issue search returned a repeated pagination token; results may be incomplete.');
    }
    if (nextPageToken) seenTokens.add(nextPageToken);

    if (data.isLast === false && !nextPageToken) {
      throw new Error('Jira issue search indicates more results but did not return a pagination token.');
    }
  } while (nextPageToken);

  return deduplicateSearchIssues(issues);
}

function getLinkedIssues(issue) {
  const links = issue.fields?.issuelinks || [];
  const seen = new Set();

  return links.flatMap((link) => {
    const linked = link.inwardIssue || link.outwardIssue;
    if (!linked?.key || seen.has(linked.key)) return [];
    seen.add(linked.key);
    return [{
      key: linked.key,
      linkType: link.type?.name || 'Unknown link type',
    }];
  });
}

async function mapInBatches(items, batchSize, mapItem) {
  const results = [];
  for (let index = 0; index < items.length; index += batchSize) {
    const batch = items.slice(index, index + batchSize);
    results.push(...await Promise.all(batch.map(mapItem)));
  }
  return results;
}

async function getLinkedIssueDetails(linkedIssue) {
  try {
    const issue = await requestJson(
      route`/rest/api/3/issue/${linkedIssue.key}?fields=summary,status,resolution,fixVersions`,
      undefined,
      `Jira linked issue ${linkedIssue.key}`
    );
    const fields = issue.fields;
    if (!fields) throw new Error(`Jira returned no fields for linked issue ${linkedIssue.key}.`);

    return {
      ...linkedIssue,
      key: issue.key,
      summary: fields.summary || 'Summary unavailable',
      status: fields.status?.name || 'Unknown',
      statusCategory: fields.status?.statusCategory?.key || null,
      resolution: fields.resolution?.name || null,
      fixVersions: (fields.fixVersions || []).map((version) => ({
        id: version.id,
        name: version.name,
        released: version.released === true,
        releaseDate: version.releaseDate || null,
      })),
    };
  } catch (error) {
    return {
      ...linkedIssue,
      summary: 'Issue details unavailable',
      status: 'Unavailable',
      resolution: null,
      fixVersions: [],
      error: getErrorMessage(error),
    };
  }
}

async function getProjectVersions(projectKey) {
  return requestJson(
    route`/rest/api/3/project/${projectKey}/versions`,
    undefined,
    `Jira version lookup for project ${projectKey}`
  );
}

resolver.define('getCallbackData', async ({ context }) => {
  const projectKey = resolveProjectKey(context);
  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };

  try {
    const [issues, versions] = await Promise.all([
      searchProjectIssues(projectKey),
      getProjectVersions(projectKey),
    ]);

    const linkedByKey = new Map();
    for (const issue of issues) {
      for (const linked of getLinkedIssues(issue)) {
        if (!linkedByKey.has(linked.key)) linkedByKey.set(linked.key, linked);
      }
    }

    const linkedDetails = await mapInBatches(
      Array.from(linkedByKey.values()),
      DETAIL_BATCH_SIZE,
      getLinkedIssueDetails
    );
    const detailByKey = new Map(linkedDetails.map((issue) => [issue.key, issue]));

    const customerIssues = await mapInBatches(issues, DETAIL_BATCH_SIZE, async (issue) => {
      const linkedIssues = getLinkedIssues(issue).map((linked) => ({
        ...detailByKey.get(linked.key),
        linkType: linked.linkType,
      }));
      const saved = await kvs.get(CONFIRMATION_KEY(projectKey, issue.key));
      const confirmedKeys = new Set(Array.isArray(saved) ? saved : []);
      const fixes = linkedIssues.map((linked) => ({
        ...linked,
        confirmed: confirmedKeys.has(linked.key),
      }));
      const confirmedFixes = fixes.filter((fix) => fix.confirmed);
      const verdict = calculateVerdict(confirmedFixes);

      return {
        key: issue.key,
        summary: issue.fields?.summary || 'Summary unavailable',
        status: issue.fields?.status?.name || 'Unknown',
        fixes,
        confirmedFixKeys: confirmedFixes.map((fix) => fix.key),
        verdict: verdict.verdict,
        reason: verdict.reason,
        releasedVersions: verdict.releasedVersions || [],
      };
    });

    return {
      projectKey,
      releasedVersions: (Array.isArray(versions) ? versions : [])
        .filter((version) => version.released === true)
        .map((version) => ({
          id: version.id,
          name: version.name,
          releaseDate: version.releaseDate || null,
        })),
      customerIssues,
      disclaimer: 'A Jira version marked Released does not prove production deployment or that a customer has received the fix.',
    };
  } catch (error) {
    const message = getErrorMessage(error);
    console.error('Release Callbacks data load failed:', projectKey, message);
    return { error: message };
  }
});

resolver.define('setFixConfirmation', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  const customerIssueKey = typeof payload?.customerIssueKey === 'string'
    ? payload.customerIssueKey.trim().toUpperCase()
    : '';
  const fixIssueKey = typeof payload?.fixIssueKey === 'string'
    ? payload.fixIssueKey.trim().toUpperCase()
    : '';
  const confirmed = payload?.confirmed === true;

  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(customerIssueKey) ||
      !/^[A-Z][A-Z0-9_]*-\d+$/.test(fixIssueKey)) {
    return { error: 'A valid customer issue key and linked issue key are required.' };
  }

  try {
    const customerIssue = await requestJson(
      route`/rest/api/3/issue/${customerIssueKey}?fields=project,issuelinks`,
      undefined,
      `Jira customer issue ${customerIssueKey}`
    );
    if (customerIssue.fields?.project?.key !== projectKey) {
      return { error: `Issue ${customerIssueKey} does not belong to the current project ${projectKey}.` };
    }

    const linkedKeys = new Set(getLinkedIssues(customerIssue).map((issue) => issue.key));
    if (confirmed && !linkedKeys.has(fixIssueKey)) {
      return { error: `${fixIssueKey} is not currently linked to ${customerIssueKey}.` };
    }

    const storageKey = CONFIRMATION_KEY(projectKey, customerIssueKey);
    const saved = await kvs.get(storageKey);
    const confirmedKeys = new Set(Array.isArray(saved) ? saved : []);
    if (confirmed) confirmedKeys.add(fixIssueKey);
    else confirmedKeys.delete(fixIssueKey);

    if (confirmedKeys.size === 0) await kvs.delete(storageKey);
    else await kvs.set(storageKey, Array.from(confirmedKeys));

    return { ok: true };
  } catch (error) {
    const message = getErrorMessage(error);
    console.error('Release Callbacks confirmation update failed:', customerIssueKey, fixIssueKey, message);
    return { error: message };
  }
});

export const handler = resolver.getDefinitions();
