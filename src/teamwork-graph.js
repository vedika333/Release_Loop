import api from '@forge/api';

export const TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME = 'releaseLoop_getJiraWorkItemHierarchy';

export const TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_QUERY = `
  query ${TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME}($id: ID!, $first: Int, $after: String) {
    jiraWorkItemHierarchy(
      id: $id
      kinds: [BLOCKED_BY, BLOCKS, LINKED, CHILD, PARENT]
      first: $first
      after: $after
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`.trim();

const TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_UNFILTERED_QUERY = `
  query ${TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME}($id: ID!, $first: Int, $after: String) {
    jiraWorkItemHierarchy(
      id: $id
      first: $first
      after: $after
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`.trim();

const TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_CHILD_PARENT_QUERY = `
  query ${TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME}($id: ID!, $first: Int, $after: String) {
    jiraWorkItemHierarchy(
      id: $id
      kinds: [CHILD, PARENT]
      first: $first
      after: $after
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
            status {
              name
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`.trim();

const TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_MINIMAL_QUERY = `
  query ${TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME}($id: ID!, $first: Int, $after: String) {
    jiraWorkItemHierarchy(
      id: $id
      first: $first
      after: $after
    ) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            key
            summary
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`.trim();

const HIERARCHY_PAGE_SIZE = 25;
const MAX_HIERARCHY_PAGES = 4;

const ADVISORY_DISCLAIMER =
  'Advisory Teamwork Graph context only; does not determine release verdicts, fix confirmations, completion attestations, or callback approval.';

export function extractJiraCloudId(context) {
  if (typeof context?.cloudId === 'string' && context.cloudId.trim()) {
    return context.cloudId.trim();
  }
  const installContext = typeof context?.installContext === 'string'
    ? context.installContext.trim()
    : '';
  const match = installContext.match(/^ari:cloud:jira:[^:]*:site\/([^/]+)$/i);
  return match ? match[1] : null;
}

export function buildJiraIssueAri(cloudId, issueId) {
  if (typeof cloudId !== 'string' || !cloudId.trim()) return null;
  if (issueId === undefined || issueId === null) return null;
  const normalizedId = String(issueId).trim();
  if (!normalizedId) return null;
  return `ari:cloud:jira:${cloudId.trim()}:issue/${normalizedId}`;
}

function sanitizeGraphDiagnosticText(value) {
  if (typeof value !== 'string') return undefined;
  return value.replace(/'[^']*'/g, "'[redacted]'").slice(0, 300);
}

function summarizeGraphQLErrors(errors) {
  return errors.slice(0, 5).map((err) => ({
    message: sanitizeGraphDiagnosticText(err?.message) || 'Unknown GraphQL error',
    path: Array.isArray(err?.path) ? err.path : undefined,
    code: typeof err?.extensions?.code === 'string'
      ? err.extensions.code
      : typeof err?.extensions?.classification === 'string'
        ? err.extensions.classification
        : undefined,
  }));
}

function normalizeWorkItem(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  if (typeof node.id !== 'string' || !node.id.trim()) return null;
  const status = typeof node.status === 'string'
    ? node.status
    : typeof node.status?.name === 'string'
      ? node.status.name
      : typeof node.state === 'string'
        ? node.state
        : null;
  return {
    id: node.id,
    key: typeof node.key === 'string' ? node.key : null,
    summary: typeof node.summary === 'string' ? node.summary : null,
    status,
  };
}

function isRecoverableHierarchyGraphError(errors) {
  return errors.some((err) => {
    const msg = typeof err?.message === 'string' ? err.message : '';
    const code = typeof err?.extensions?.code === 'string'
      ? err.extensions.code
      : typeof err?.extensions?.classification === 'string'
        ? err.extensions.classification
        : '';
    return (
      (/\bstatus\b/i.test(msg) && /subfields|selection|cannot query field|subselection/i.test(msg))
      || code === 'OperationNotSupported'
      || /not implemented/i.test(msg)
    );
  });
}

async function executeTeamworkGraphWithStatusFallback(
  queries,
  variables,
  operation,
  operationName = TEAMWORK_GRAPH_HIERARCHY_OPERATION_NAME
) {
  let lastResult = null;
  for (let index = 0; index < queries.length; index += 1) {
    const response = await api.asUser().requestTeamworkGraph(
      queries[index],
      variables,
      operationName
    );
    if (!response?.ok) {
      console.warn('Teamwork Graph request failed.', {
        operation,
        status: response?.status,
      });
      return {
        ok: false,
        status: response?.status,
        reason: operation === 'jiraWorkItemHierarchy'
          ? `Teamwork Graph hierarchy request failed (HTTP ${response?.status ?? 'unknown'}).`
          : `Teamwork Graph request failed (HTTP ${response?.status ?? 'unknown'}).`,
      };
    }

    const payload = await response.json();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      console.warn('Teamwork Graph returned malformed payload.', { operation });
      return {
        ok: false,
        reason: operation === 'jiraWorkItemHierarchy'
          ? 'Teamwork Graph hierarchy returned a malformed response.'
          : 'Teamwork Graph returned a malformed response.',
      };
    }

    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const errorDetails = summarizeGraphQLErrors(payload.errors);
      lastResult = {
        ok: false,
        errorDetails,
        reason: operation === 'jiraWorkItemHierarchy'
          ? `Teamwork Graph hierarchy returned GraphQL errors (${errorDetails[0].message}).`
          : `Teamwork Graph returned GraphQL errors (${errorDetails[0].message}).`,
      };
      if (index < queries.length - 1 && isRecoverableHierarchyGraphError(payload.errors)) {
        continue;
      }
      console.warn('Teamwork Graph returned GraphQL errors.', {
        operation,
        errors: errorDetails,
      });
      return lastResult;
    }

    return { ok: true, data: payload.data };
  }
  return lastResult;
}

export async function fetchTeamworkGraphWorkItemHierarchy(
  issueAri,
  { pageSize = HIERARCHY_PAGE_SIZE, maxPages = MAX_HIERARCHY_PAGES } = {}
) {
  if (!issueAri) {
    return {
      ok: false,
      workItems: [],
      pagesFetched: 0,
      hasMore: false,
      reason: 'Missing Jira cloud ID or issue ID for Teamwork Graph hierarchy lookup.',
    };
  }

  const workItemsById = new Map();
  let after = null;
  let pagesFetched = 0;
  let hasMore = false;

  try {
    while (pagesFetched < maxPages) {
      const variables = after
        ? { id: issueAri, first: pageSize, after }
        : { id: issueAri, first: pageSize };
      const result = await executeTeamworkGraphWithStatusFallback(
        [
          TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_QUERY,
          TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_UNFILTERED_QUERY,
          TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_CHILD_PARENT_QUERY,
          TEAMWORK_GRAPH_WORK_ITEM_HIERARCHY_MINIMAL_QUERY,
        ],
        variables,
        'jiraWorkItemHierarchy'
      );
      if (!result.ok) {
        return {
          ok: false,
          workItems: Array.from(workItemsById.values()),
          pagesFetched,
          hasMore: false,
          status: result.status,
          reason: result.reason,
        };
      }

      const connection = result.data?.jiraWorkItemHierarchy;
      if (!connection || typeof connection !== 'object') {
        return {
          ok: true,
          workItems: Array.from(workItemsById.values()),
          pagesFetched: pagesFetched + 1,
          hasMore: false,
          reason: workItemsById.size === 0
            ? 'Teamwork Graph returned no linked work items.'
            : null,
        };
      }

      pagesFetched += 1;
      const edges = Array.isArray(connection.edges) ? connection.edges : [];
      for (const edge of edges) {
        const workItem = normalizeWorkItem(edge?.node);
        if (!workItem || workItem.id === issueAri) continue;
        if (!workItemsById.has(workItem.id)) {
          workItemsById.set(workItem.id, workItem);
        }
      }

      const pageInfo = connection.pageInfo;
      const nextCursor = typeof pageInfo?.endCursor === 'string' && pageInfo.endCursor.trim()
        ? pageInfo.endCursor.trim()
        : null;
      if (pageInfo?.hasNextPage === true && nextCursor && nextCursor !== after) {
        after = nextCursor;
        hasMore = pagesFetched >= maxPages;
      } else {
        hasMore = false;
        break;
      }
    }

    const workItems = Array.from(workItemsById.values());
    return {
      ok: true,
      workItems,
      pagesFetched,
      hasMore,
      reason: workItems.length === 0 ? 'Teamwork Graph returned no linked work items.' : null,
    };
  } catch (error) {
    return {
      ok: false,
      workItems: Array.from(workItemsById.values()),
      pagesFetched,
      hasMore: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function fetchAdvisoryTeamworkGraphContext({
  context,
  customerIssueId,
}) {
  const cloudId = extractJiraCloudId(context);
  const customerAri = buildJiraIssueAri(cloudId, customerIssueId);
  if (!customerAri) {
    return {
      available: false,
      advisoryOnly: true,
      source: 'Atlassian Teamwork Graph',
      disclaimer: ADVISORY_DISCLAIMER,
      linkedWorkItems: [],
      linkedWorkItemsPagination: { pagesFetched: 0, hasMore: false },
      unavailableReason: 'Jira site cloud ID or issue ID was not available for Teamwork Graph lookup.',
    };
  }

  const hierarchyLookup = await fetchTeamworkGraphWorkItemHierarchy(customerAri);
  const available = hierarchyLookup.workItems.length > 0;

  return {
    available,
    advisoryOnly: true,
    source: 'Atlassian Teamwork Graph',
    disclaimer: ADVISORY_DISCLAIMER,
    linkedWorkItems: hierarchyLookup.workItems,
    linkedWorkItemsPagination: {
      pagesFetched: hierarchyLookup.pagesFetched,
      hasMore: hierarchyLookup.hasMore,
    },
    unavailableReason: available ? null : (hierarchyLookup.reason || 'No Teamwork Graph context available.'),
  };
}
