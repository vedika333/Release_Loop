import api, { route } from '@forge/api';
import { randomUUID } from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';
import Resolver from '@forge/resolver';
import { sql } from '@forge/sql';
import { registerIssueEvidenceResolver } from './resolvers/release-loop-panel.js';
import {
  calculateVerdict,
  deduplicateSearchIssues,
  filterCustomerIssues,
  getLinkedIssues,
} from './release-verdict.mjs';
import {
  assessCallbackEligibility,
  prioritizeCallbackIssues,
} from './callback-eligibility.mjs';

const resolver = new Resolver();
registerIssueEvidenceResolver(resolver);
const SEARCH_PAGE_SIZE = 100;
const DETAIL_BATCH_SIZE = 8;
const CUSTOMER_TYPES_KEY = (projectKey) =>
  `release-loop:customer-issue-types:${projectKey}`;
const CUSTOMER_ISSUE_IDS_KEY = (projectKey) =>
  `release-loop:customer-reported-issue-ids:${projectKey}`;
const CONFIRMATION_KEY = (projectKey, issueKey) =>
  `release-loop:confirmations:${projectKey}:${issueKey}`;
const EVIDENCE_STATE_KEY = (projectKey, customerIssueId, fixIssueId) =>
  `release-loop:evidence-state:v1:${projectKey}:${customerIssueId}:${fixIssueId}`;
const EVIDENCE_EVENT_PREFIX = (projectKey, customerIssueId, fixIssueId) =>
  `release-loop:evidence-event:v1:${projectKey}:${customerIssueId}:${fixIssueId}:`;
const EVIDENCE_EVENT_KEY = (
  projectKey,
  customerIssueId,
  fixIssueId,
  recordedAtMs,
  eventId
) =>
  `${EVIDENCE_EVENT_PREFIX(projectKey, customerIssueId, fixIssueId)}${String(recordedAtMs).padStart(13, '0')}:${eventId}`;
const EVIDENCE_QUERY_PAGE_SIZE = 100;
const MAX_TRANSITION_ATTEMPTS = 4;
const MAX_AUDIT_CHAIN_HOPS = 1000;
const EVIDENCE_STATE_TABLE = 'release_loop_evidence_state';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVIDENCE_EVENT_TYPE_SET = new Set([
  'FIX_CONFIRMED',
  'FIX_UNCONFIRMED',
  'COMPLETION_APPROVED',
  'COMPLETION_REVOKED',
]);
const SUCCESSFUL_RESOLUTION_NAMES = new Set([
  'fixed',
  'done',
  'completed',
  'resolved',
  'implemented',
]);

export const EVIDENCE_EVENT_TYPES = Object.freeze([
  'FIX_CONFIRMED',
  'FIX_UNCONFIRMED',
  'COMPLETION_APPROVED',
  'COMPLETION_REVOKED',
]);

const getErrorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

function requireKeySegment(value, name) {
  const segment = typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
  if (!segment || segment.includes(':')) {
    throw new Error(`${name} must be a non-empty value without a colon.`);
  }
  return segment;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateEvidenceSnapshot(snapshot) {
  if (!isRecord(snapshot)) {
    throw new Error('Completion approval events must include a Jira snapshot.');
  }
  if (
    !(typeof snapshot.statusId === 'string' || snapshot.statusId === null) ||
    !(typeof snapshot.statusCategoryKey === 'string' || snapshot.statusCategoryKey === null) ||
    !(typeof snapshot.resolutionId === 'string' || snapshot.resolutionId === null) ||
    !Array.isArray(snapshot.fixVersionIds) ||
    !snapshot.fixVersionIds.every(isNonEmptyString) ||
    !Array.isArray(snapshot.matchingIssueLinks) ||
    !snapshot.matchingIssueLinks.every((link) =>
      isRecord(link) &&
      isNonEmptyString(link.id) &&
      isNonEmptyString(link.typeId)
    ) ||
    !(typeof snapshot.fixChangelogWatermark === 'string' || snapshot.fixChangelogWatermark === null) ||
    !(typeof snapshot.customerChangelogWatermark === 'string' || snapshot.customerChangelogWatermark === null)
  ) {
    throw new Error('Completion approval event Jira snapshot has an invalid shape.');
  }
}

export function evidenceStateKey(projectKey, customerIssueId, fixIssueId) {
  return EVIDENCE_STATE_KEY(
    requireKeySegment(projectKey, 'projectKey'),
    requireKeySegment(customerIssueId, 'customerIssueId'),
    requireKeySegment(fixIssueId, 'fixIssueId')
  );
}

export function evidenceEventPrefix(projectKey, customerIssueId, fixIssueId) {
  return EVIDENCE_EVENT_PREFIX(
    requireKeySegment(projectKey, 'projectKey'),
    requireKeySegment(customerIssueId, 'customerIssueId'),
    requireKeySegment(fixIssueId, 'fixIssueId')
  );
}

export function evidenceEventKey(
  projectKey,
  customerIssueId,
  fixIssueId,
  recordedAtMs,
  eventId
) {
  if (!Number.isSafeInteger(recordedAtMs) || recordedAtMs < 0 ||
      String(recordedAtMs).length > 13) {
    throw new Error('recordedAtMs must be a non-negative, 13-digit-or-shorter safe integer.');
  }
  if (typeof eventId !== 'string' || !UUID_PATTERN.test(eventId)) {
    throw new Error('eventId must be a UUID v4.');
  }

  return EVIDENCE_EVENT_KEY(
    requireKeySegment(projectKey, 'projectKey'),
    requireKeySegment(customerIssueId, 'customerIssueId'),
    requireKeySegment(fixIssueId, 'fixIssueId'),
    recordedAtMs,
    eventId
  );
}

export function validateEvidenceState(state, expectedPair) {
  if (
    !isRecord(state) ||
    state.schemaVersion !== 1 ||
    !isNonEmptyString(state.projectKey) ||
    !isNonEmptyString(state.customerIssueId) ||
    !isNonEmptyString(state.fixIssueId) ||
    typeof state.confirmed !== 'boolean' ||
    typeof state.confirmationEpochId !== 'string' ||
    !UUID_PATTERN.test(state.confirmationEpochId) ||
    typeof state.completionEpochId !== 'string' ||
    !UUID_PATTERN.test(state.completionEpochId) ||
    !Number.isSafeInteger(state.updatedAtMs) ||
    state.updatedAtMs < 0 ||
    (
      state.version !== undefined &&
      (!Number.isSafeInteger(state.version) || state.version < 0)
    ) ||
    (
      state.latestEventKey !== undefined &&
      state.latestEventKey !== null &&
      !isNonEmptyString(state.latestEventKey)
    ) ||
    (
      state.completionApprovalEventKey !== undefined &&
      state.completionApprovalEventKey !== null &&
      !isNonEmptyString(state.completionApprovalEventKey)
    ) ||
    (
      state.completionApprovalEventId !== undefined &&
      state.completionApprovalEventId !== null &&
      (
        typeof state.completionApprovalEventId !== 'string' ||
        !UUID_PATTERN.test(state.completionApprovalEventId)
      )
    ) ||
    (
      state.legacySeeded !== undefined &&
      typeof state.legacySeeded !== 'boolean'
    ) ||
    (
      state.pendingEvent !== undefined &&
      state.pendingEvent !== null &&
      (
        !isRecord(state.pendingEvent) ||
        !EVIDENCE_EVENT_TYPE_SET.has(state.pendingEvent.eventType) ||
        state.pendingEvent.eventType === 'COMPLETION_APPROVED' ||
        state.pendingEvent.projectKey !== state.projectKey ||
        state.pendingEvent.customerIssueId !== state.customerIssueId ||
        state.pendingEvent.fixIssueId !== state.fixIssueId
      )
    )
  ) {
    throw new Error('Evidence state has an invalid schema.');
  }

  if (state.pendingEvent) validateEvidenceEvent(state.pendingEvent);

  if (
    expectedPair &&
    (
      state.projectKey !== expectedPair.projectKey ||
      state.customerIssueId !== expectedPair.customerIssueId ||
      state.fixIssueId !== expectedPair.fixIssueId
    )
  ) {
    throw new Error('Evidence state does not match the requested project and issue pair.');
  }

  const expectedPrefix = evidenceEventPrefix(
    state.projectKey,
    state.customerIssueId,
    state.fixIssueId
  );
  if (
    (state.latestEventKey && !state.latestEventKey.startsWith(expectedPrefix)) ||
    (state.completionApprovalEventKey &&
      !state.completionApprovalEventKey.startsWith(expectedPrefix))
  ) {
    throw new Error('Evidence state contains an event key for another issue pair.');
  }

  return state;
}

function stateFromSqlRow(row) {
  const state = {
    schemaVersion: Number(row.schema_version),
    projectKey: row.project_key,
    customerIssueId: row.customer_issue_id,
    fixIssueId: row.fix_issue_id,
    confirmed: row.confirmed === true || row.confirmed === 1,
    confirmationEpochId: row.confirmation_epoch_id,
    completionEpochId: row.completion_epoch_id,
    completionApprovalEventId: row.completion_approval_event_id || null,
    completionApprovalEventKey: row.completion_approval_event_key || null,
    latestEventKey: row.latest_event_key || null,
    version: Number(row.state_version),
    updatedAtMs: Number(row.updated_at_ms),
    legacySeeded: row.legacy_seeded === true || row.legacy_seeded === 1,
  };
  return validateEvidenceState(state);
}

async function readSqlEvidenceState(projectKey, customerIssueId, fixIssueId) {
  const result = await sql.prepare(
    `SELECT schema_version, project_key, customer_issue_id, fix_issue_id,
      confirmed, confirmation_epoch_id, completion_epoch_id,
      completion_approval_event_id, completion_approval_event_key,
      latest_event_key, state_version, updated_at_ms, legacy_seeded
    FROM ${EVIDENCE_STATE_TABLE}
    WHERE project_key = ? AND customer_issue_id = ? AND fix_issue_id = ?`
  ).bindParams(projectKey, customerIssueId, fixIssueId).execute();
  const row = result?.rows?.[0];
  if (!row) return null;

  return validateEvidenceState(stateFromSqlRow(row), {
    projectKey,
    customerIssueId,
    fixIssueId,
  });
}

async function insertEvidenceStateIfAbsent(state) {
  const validatedState = validateEvidenceState(state);
  await sql.prepare(
    `INSERT INTO ${EVIDENCE_STATE_TABLE} (
      project_key, customer_issue_id, fix_issue_id, schema_version, confirmed,
      confirmation_epoch_id, completion_epoch_id, completion_approval_event_id,
      completion_approval_event_key, latest_event_key, state_version,
      updated_at_ms, legacy_seeded
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE state_version = state_version`
  ).bindParams(
    validatedState.projectKey,
    validatedState.customerIssueId,
    validatedState.fixIssueId,
    validatedState.schemaVersion,
    validatedState.confirmed,
    validatedState.confirmationEpochId,
    validatedState.completionEpochId,
    validatedState.completionApprovalEventId,
    validatedState.completionApprovalEventKey,
    validatedState.latestEventKey,
    validatedState.version,
    validatedState.updatedAtMs,
    validatedState.legacySeeded === true
  ).execute();
}

async function insertLegacyEvidenceState(state) {
  const pendingEvent = state.pendingEvent;
  if (pendingEvent) {
    await appendEvidenceEventRecord(pendingEvent);
    if (
      pendingEvent.eventType === 'FIX_CONFIRMED' ||
      pendingEvent.eventType === 'FIX_UNCONFIRMED'
    ) {
      await writeLegacyConfirmation(
        state.projectKey,
        pendingEvent.customerIssueKey,
        pendingEvent.fixIssueKey,
        pendingEvent.eventType === 'FIX_CONFIRMED'
      );
    }
  }

  const migrated = { ...state, version: 0 };
  delete migrated.pendingEvent;
  let approvalEvent = null;
  if (migrated.completionApprovalEventId) {
    const history = await readEvidenceEventHistory(
      migrated.projectKey,
      migrated.customerIssueId,
      migrated.fixIssueId
    );
    approvalEvent = history.find((event) =>
      event.eventId === migrated.completionApprovalEventId
    );
    if (
      !approvalEvent ||
      approvalEvent.eventType !== 'COMPLETION_APPROVED' ||
      approvalEvent.confirmationEpochId !== migrated.confirmationEpochId ||
      approvalEvent.completionEpochId !== migrated.completionEpochId
    ) {
      throw new Error('Legacy completion approval could not be verified for SQL migration.');
    }
    migrated.completionApprovalEventKey = evidenceEventKey(
      approvalEvent.projectKey,
      approvalEvent.customerIssueId,
      approvalEvent.fixIssueId,
      approvalEvent.recordedAtMs,
      approvalEvent.eventId
    );
  } else {
    migrated.completionApprovalEventKey = null;
  }
  migrated.latestEventKey = pendingEvent
    ? evidenceEventKey(
      pendingEvent.projectKey,
      pendingEvent.customerIssueId,
      pendingEvent.fixIssueId,
      pendingEvent.recordedAtMs,
      pendingEvent.eventId
    )
    : migrated.completionApprovalEventKey;

  await insertEvidenceStateIfAbsent(migrated);
  return readSqlEvidenceState(
    migrated.projectKey,
    migrated.customerIssueId,
    migrated.fixIssueId
  );
}

export async function readEvidenceState(projectKey, customerIssueId, fixIssueId) {
  const normalizedProjectKey = requireKeySegment(projectKey, 'projectKey');
  const normalizedCustomerIssueId = requireKeySegment(customerIssueId, 'customerIssueId');
  const normalizedFixIssueId = requireKeySegment(fixIssueId, 'fixIssueId');
  const state = await readSqlEvidenceState(
    normalizedProjectKey,
    normalizedCustomerIssueId,
    normalizedFixIssueId
  );
  if (state) return state;

  return migrateLegacyEvidenceState(
    normalizedProjectKey,
    normalizedCustomerIssueId,
    normalizedFixIssueId
  );
}

async function migrateLegacyEvidenceState(
  projectKey,
  customerIssueId,
  fixIssueId,
  legacyState = null
) {
  if (legacyState === null) {
    legacyState = await kvs.get(
      evidenceStateKey(projectKey, customerIssueId, fixIssueId)
    );
  }
  if (legacyState === undefined) return null;

  const validatedLegacyState = validateEvidenceState(legacyState, {
    projectKey,
    customerIssueId,
    fixIssueId,
  });
  const migratedState = await insertLegacyEvidenceState(validatedLegacyState);
  if (migratedState) return migratedState;
  throw new Error('Legacy evidence state was not available after SQL migration.');
}

async function readEvidenceStatesForCustomerIssues(projectKey, customerIssueIds) {
  const normalizedProjectKey = requireKeySegment(projectKey, 'projectKey');
  const normalizedIds = Array.from(new Set(customerIssueIds.map((id) =>
    requireKeySegment(id, 'customerIssueId')
  )));
  const states = [];
  for (let index = 0; index < normalizedIds.length; index += 100) {
    const batch = normalizedIds.slice(index, index + 100);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => '?').join(', ');
    const result = await sql.prepare(
      `SELECT schema_version, project_key, customer_issue_id, fix_issue_id,
        confirmed, confirmation_epoch_id, completion_epoch_id,
        completion_approval_event_id, completion_approval_event_key,
        latest_event_key, state_version, updated_at_ms, legacy_seeded
      FROM ${EVIDENCE_STATE_TABLE}
      WHERE project_key = ? AND customer_issue_id IN (${placeholders})`
    ).bindParams(normalizedProjectKey, ...batch).execute();
    if (!Array.isArray(result?.rows)) {
      throw new Error('Evidence state query returned an unexpected response.');
    }
    states.push(...result.rows.map((row) => stateFromSqlRow(row)));
  }
  return states;
}

async function seedLegacyEvidenceState({
  projectKey,
  customerIssueId,
  fixIssueId,
  confirmed,
}) {
  const state = {
    schemaVersion: 1,
    projectKey,
    customerIssueId,
    fixIssueId,
    confirmed,
    confirmationEpochId: randomUUID(),
    completionEpochId: randomUUID(),
    completionApprovalEventId: null,
    completionApprovalEventKey: null,
    latestEventKey: null,
    version: 0,
    updatedAtMs: Date.now(),
    legacySeeded: confirmed,
  };
  await insertEvidenceStateIfAbsent(state);
  const savedState = await readSqlEvidenceState(projectKey, customerIssueId, fixIssueId);
  if (!savedState) throw new Error('Could not initialize the evidence state in Forge SQL.');
  return savedState;
}

export function validateEvidenceEvent(event) {
  if (
    !isRecord(event) ||
    event.schemaVersion !== 1 ||
    typeof event.eventId !== 'string' ||
    !UUID_PATTERN.test(event.eventId) ||
    !EVIDENCE_EVENT_TYPE_SET.has(event.eventType) ||
    !isNonEmptyString(event.projectKey) ||
    !isNonEmptyString(event.customerIssueId) ||
    !isNonEmptyString(event.customerIssueKey) ||
    !isNonEmptyString(event.fixIssueId) ||
    !isNonEmptyString(event.fixIssueKey) ||
    !isNonEmptyString(event.actorAccountId) ||
    !Number.isSafeInteger(event.recordedAtMs) ||
    event.recordedAtMs < 0 ||
    String(event.recordedAtMs).length > 13 ||
    typeof event.recordedAt !== 'string' ||
    event.recordedAt !== new Date(event.recordedAtMs).toISOString() ||
    (
      event.previousEventKey !== undefined &&
      event.previousEventKey !== null &&
      !isNonEmptyString(event.previousEventKey)
    ) ||
    typeof event.confirmationEpochId !== 'string' ||
    !UUID_PATTERN.test(event.confirmationEpochId) ||
    typeof event.completionEpochId !== 'string' ||
    !UUID_PATTERN.test(event.completionEpochId)
  ) {
    throw new Error('Evidence event has an invalid schema.');
  }

  if (event.eventType === 'COMPLETION_APPROVED') {
    if (!isNonEmptyString(event.evidenceReference) &&
        !isNonEmptyString(event.evidenceExplanation)) {
      throw new Error('Completion approval events require an evidence reference or explanation.');
    }
    validateEvidenceSnapshot(event.jiraSnapshot);
  }

  if (event.eventType === 'COMPLETION_REVOKED') {
    if (
      typeof event.revokesApprovalEventId !== 'string' ||
      !UUID_PATTERN.test(event.revokesApprovalEventId) ||
      !isNonEmptyString(event.reason)
    ) {
      throw new Error('Completion revocation events require a target approval ID and reason.');
    }
  }

  return event;
}

export function createEvidenceEvent(input) {
  if (!isRecord(input)) {
    throw new Error('Evidence event input must be an object.');
  }

  const recordedAtMs = Date.now();
  const event = {
    schemaVersion: 1,
    eventId: randomUUID(),
    eventType: input.eventType,
    projectKey: requireKeySegment(input.projectKey, 'projectKey'),
    customerIssueId: requireKeySegment(input.customerIssueId, 'customerIssueId'),
    customerIssueKey: requireKeySegment(input.customerIssueKey, 'customerIssueKey'),
    fixIssueId: requireKeySegment(input.fixIssueId, 'fixIssueId'),
    fixIssueKey: requireKeySegment(input.fixIssueKey, 'fixIssueKey'),
    actorAccountId: input.actorAccountId,
    recordedAt: new Date(recordedAtMs).toISOString(),
    recordedAtMs,
    confirmationEpochId: input.confirmationEpochId,
    completionEpochId: input.completionEpochId,
    previousEventKey: input.previousEventKey ?? null,
    evidenceReference: input.evidenceReference ?? null,
    evidenceExplanation: input.evidenceExplanation ?? null,
    revokesApprovalEventId: input.revokesApprovalEventId ?? null,
    reason: input.reason ?? null,
    jiraSnapshot: input.jiraSnapshot ?? null,
  };

  return validateEvidenceEvent(event);
}

async function appendEvidenceEventRecord(event) {
  validateEvidenceEvent(event);
  const key = evidenceEventKey(
    event.projectKey,
    event.customerIssueId,
    event.fixIssueId,
    event.recordedAtMs,
    event.eventId
  );

  try {
    await kvs.set(key, event, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch (writeError) {
    const existing = await kvs.get(key);
    if (!existing || JSON.stringify(existing) !== JSON.stringify(event)) {
      throw writeError;
    }
  }
  return event;
}

export async function appendEvidenceEvent(input) {
  const event = createEvidenceEvent(input);
  return appendEvidenceEventRecord(event);
}

async function readEvidenceEventAtKey(key, expectedState) {
  const event = await kvs.get(key);
  if (!event) {
    const error = new Error('Evidence event referenced by state was not found.');
    error.code = 'INVALID_EVIDENCE_EVENT';
    throw error;
  }
  try {
    validateEvidenceEvent(event);
  } catch (error) {
    error.code = 'INVALID_EVIDENCE_EVENT';
    throw error;
  }
  const expectedKey = evidenceEventKey(
    event.projectKey,
    event.customerIssueId,
    event.fixIssueId,
    event.recordedAtMs,
    event.eventId
  );
  if (
    key !== expectedKey ||
    event.projectKey !== expectedState.projectKey ||
    event.customerIssueId !== expectedState.customerIssueId ||
    event.fixIssueId !== expectedState.fixIssueId
  ) {
    const error = new Error('Evidence event key or pair does not match the SQL state.');
    error.code = 'INVALID_EVIDENCE_EVENT';
    throw error;
  }
  return event;
}

export async function readEvidenceEventHistory(projectKey, customerIssueId, fixIssueId) {
  const normalizedProjectKey = requireKeySegment(projectKey, 'projectKey');
  const normalizedCustomerIssueId = requireKeySegment(customerIssueId, 'customerIssueId');
  const normalizedFixIssueId = requireKeySegment(fixIssueId, 'fixIssueId');
  const prefix = evidenceEventPrefix(
    normalizedProjectKey,
    normalizedCustomerIssueId,
    normalizedFixIssueId
  );
  const events = [];
  const seenCursors = new Set();
  let cursor;

  do {
    let query = kvs.query()
      .where('key', WhereConditions.beginsWith(prefix))
      .limit(EVIDENCE_QUERY_PAGE_SIZE);
    if (cursor) query = query.cursor(cursor);

    const page = await query.getMany();
    if (!page || !Array.isArray(page.results)) {
      throw new Error('Evidence event query returned an unexpected response.');
    }

    for (const result of page.results) {
      if (!isRecord(result) || typeof result.key !== 'string') {
        throw new Error('Evidence event query returned a result without a string key.');
      }
      const event = validateEvidenceEvent(result.value);
      const expectedKey = evidenceEventKey(
        event.projectKey,
        event.customerIssueId,
        event.fixIssueId,
        event.recordedAtMs,
        event.eventId
      );
      if (
        !result.key.startsWith(prefix) ||
        result.key !== expectedKey ||
        event.projectKey !== normalizedProjectKey ||
        event.customerIssueId !== normalizedCustomerIssueId ||
        event.fixIssueId !== normalizedFixIssueId
      ) {
        throw new Error('Evidence event key or pair does not match its stored value.');
      }
      events.push(event);
    }

    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) {
      throw new Error('Evidence event query returned a repeated cursor.');
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  return events.sort((left, right) =>
    left.recordedAtMs - right.recordedAtMs ||
    left.eventId.localeCompare(right.eventId)
  );
}

export async function readCommittedEvidenceEventHistory(
  projectKey,
  customerIssueId,
  fixIssueId
) {
  const state = await readEvidenceState(projectKey, customerIssueId, fixIssueId);
  if (!state?.latestEventKey) return [];

  const events = [];
  const visited = new Set();
  let eventKey = state.latestEventKey;
  while (eventKey) {
    if (visited.has(eventKey)) {
      throw new Error('Evidence audit event chain contains a cycle.');
    }
    if (events.length >= MAX_AUDIT_CHAIN_HOPS) {
      throw new Error('Evidence audit event chain exceeds the supported read limit.');
    }
    visited.add(eventKey);
    const event = await readEvidenceEventAtKey(eventKey, state);
    events.push(event);
    eventKey = event.previousEventKey || null;
  }
  return events.reverse();
}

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
      jql: `project = ${projectKey} ORDER BY priority ASC, created ASC, key ASC`,
      fields: [
        'project',
        'summary',
        'status',
        'issuetype',
        'issuelinks',
        'priority',
        'created',
      ],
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

    const jiraStatusName = isNonEmptyString(fields.status?.name)
      ? fields.status.name
      : null;
    const statusFallback = isNonEmptyString(linkedIssue.statusName)
      ? linkedIssue.statusName
      : null;
    const status = jiraStatusName || statusFallback;
    return {
      ...linkedIssue,
      id: issue.id === undefined || issue.id === null ? null : String(issue.id),
      key: issue.key,
      summary: fields.summary || linkedIssue.summary || 'Summary unavailable',
      status: status || 'Unavailable',
      statusSource: jiraStatusName ? 'issue details' : statusFallback ? 'issue link' : null,
      statusUnavailableReason: status
        ? null
        : `Jira returned linked issue ${linkedIssue.key} without fields.status.name, and the issue-link payload contained no status.`,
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
    const message = getErrorMessage(error);
    return {
      ...linkedIssue,
      summary: 'Issue details unavailable',
      status: 'Unavailable',
      statusUnavailableReason: message,
      resolution: null,
      fixVersions: [],
      error: message,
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

async function assertProjectAdministrator(projectKey) {
  const permission = await getProjectAdministratorPermission(projectKey);
  if (permission.status === 'unavailable') {
    throw new Error(permission.error);
  }
  if (!permission.canManage) {
    throw new Error(`Project administrator permission is required for project ${projectKey}.`);
  }
}

async function getProjectAdministratorPermission(projectKey) {
  try {
    const data = await requestJson(
      route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=ADMINISTER_PROJECTS`,
      undefined,
      `Jira project administrator permission lookup for ${projectKey}`
    );
    const havePermission = data?.permissions?.ADMINISTER_PROJECTS?.havePermission;
    if (typeof havePermission !== 'boolean') {
      return {
        canManage: false,
        status: 'unavailable',
        error: `Jira did not return a verifiable ADMINISTER_PROJECTS permission for project ${projectKey}.`,
      };
    }
    return {
      canManage: havePermission,
      status: havePermission ? 'allowed' : 'denied',
    };
  } catch (error) {
    console.error(
      'Release Callbacks project administrator permission lookup failed:',
      projectKey,
      getErrorMessage(error)
    );
    return {
      canManage: false,
      status: 'unavailable',
      error: getErrorMessage(error),
    };
  }
}

async function getValidatedIssuePair(
  projectKey,
  customerIssueKey,
  fixIssueKey,
  { requireLink = true } = {}
) {
  const [customerIssue, fixIssue] = await Promise.all([
    requestJson(
      route`/rest/api/3/issue/${customerIssueKey}?fields=project,issuetype,issuelinks`,
      undefined,
      `Jira customer issue ${customerIssueKey}`
    ),
    requestJson(
      route`/rest/api/3/issue/${fixIssueKey}?fields=project,summary,status,resolution,fixVersions`,
      undefined,
      `Jira fix issue ${fixIssueKey}`
    ),
  ]);

  if (
    !customerIssue?.fields ||
    customerIssue.fields.project?.key !== projectKey ||
    String(customerIssue.key || '').toUpperCase() !== customerIssueKey ||
    !isNonEmptyString(customerIssue.id)
  ) {
    throw createInvalidIssuePairError(
      `${customerIssueKey} is not a valid customer issue in project ${projectKey}.`
    );
  }
  if (
    !fixIssue?.fields ||
    String(fixIssue.key || '').toUpperCase() !== fixIssueKey ||
    !isNonEmptyString(fixIssue.id) ||
    !isNonEmptyString(fixIssue.fields.project?.key)
  ) {
    throw createInvalidIssuePairError(
      `Could not verify linked engineering issue ${fixIssueKey}.`
    );
  }

  const designatedCustomerIssueIds = await kvs.get(CUSTOMER_ISSUE_IDS_KEY(projectKey));
  if (
    !Array.isArray(designatedCustomerIssueIds) ||
    !designatedCustomerIssueIds.map(String).includes(String(customerIssue.id))
  ) {
    throw createInvalidIssuePairError(
      `${customerIssueKey} is not classified as a customer-reported issue in this project.`
    );
  }

  const matchingIssueLinks = (customerIssue.fields.issuelinks || [])
    .filter((link) =>
      [link.inwardIssue?.key, link.outwardIssue?.key]
        .some((key) => String(key || '').toUpperCase() === fixIssueKey)
    )
    .map((link) => ({
      id: requireKeySegment(link.id, 'issue link ID'),
      typeId: requireKeySegment(link.type?.id, 'issue link type ID'),
    }));

  if (requireLink && matchingIssueLinks.length === 0) {
    throw createInvalidIssuePairError(
      `${fixIssueKey} is not currently linked to ${customerIssueKey}.`
    );
  }

  return { customerIssue, fixIssue, matchingIssueLinks };
}

function assertNoConflictingResolution(fixIssue) {
  const resolution = fixIssue.fields?.resolution;
  if (resolution === null || resolution === undefined) return;

  const resolutionName = typeof resolution.name === 'string'
    ? resolution.name.trim().toLowerCase()
    : '';
  if (!resolutionName || !SUCCESSFUL_RESOLUTION_NAMES.has(resolutionName)) {
    throw new Error(
      `${fixIssue.key} has a Jira Resolution that conflicts with successful completion; review it before approving.`
    );
  }
}

function createInvalidIssuePairError(message) {
  const error = new Error(message);
  error.code = 'INVALID_ISSUE_PAIR';
  return error;
}

function createJiraEvidenceSnapshot(fixIssue, matchingIssueLinks) {
  const fields = fixIssue.fields;
  return {
    statusId: fields.status?.id === undefined || fields.status?.id === null
      ? null
      : String(fields.status.id),
    statusCategoryKey: fields.status?.statusCategory?.key || null,
    resolutionId: fields.resolution?.id === undefined || fields.resolution?.id === null
      ? null
      : String(fields.resolution.id),
    fixVersionIds: (fields.fixVersions || []).map((version) =>
      requireKeySegment(version.id, 'Fix Version ID')
    ),
    matchingIssueLinks,
    fixChangelogWatermark: null,
    customerChangelogWatermark: null,
  };
}

function sortedSnapshotValues(values, selector = (value) => value) {
  return values.map(selector).sort((left, right) => left.localeCompare(right));
}

function isEvidenceSnapshotCurrent(snapshot, fixIssue, matchingIssueLinks) {
  if (!isRecord(snapshot)) return false;
  const current = createJiraEvidenceSnapshot(fixIssue, matchingIssueLinks);
  return snapshot.statusId === current.statusId &&
    snapshot.statusCategoryKey === current.statusCategoryKey &&
    snapshot.resolutionId === current.resolutionId &&
    JSON.stringify(sortedSnapshotValues(snapshot.fixVersionIds)) ===
      JSON.stringify(sortedSnapshotValues(current.fixVersionIds)) &&
    JSON.stringify(sortedSnapshotValues(
      snapshot.matchingIssueLinks,
      (link) => `${link.id}:${link.typeId}`
    )) === JSON.stringify(sortedSnapshotValues(
      current.matchingIssueLinks,
      (link) => `${link.id}:${link.typeId}`
    ));
}

async function getCompletionAttestationDetails({
  state,
  issuePair,
  evidenceStateReadError,
}) {
  if (evidenceStateReadError) return { status: 'unavailable' };
  if (!state?.confirmed) return { status: 'missing' };

  if (!state.completionApprovalEventId || !state.completionApprovalEventKey) {
    if (state.latestEventKey) {
      try {
        const latestEvent = await readEvidenceEventAtKey(state.latestEventKey, state);
        if (latestEvent.eventType === 'COMPLETION_REVOKED') {
          let previousApproval = null;
          if (latestEvent.previousEventKey) {
            try {
              const candidate = await readEvidenceEventAtKey(
                latestEvent.previousEventKey,
                state
              );
              if (
                candidate.eventType === 'COMPLETION_APPROVED' &&
                candidate.eventId === latestEvent.revokesApprovalEventId &&
                candidate.confirmationEpochId === latestEvent.confirmationEpochId
              ) {
                previousApproval = candidate;
              }
            } catch (error) {
              console.error(
                'Release Callbacks revoked approval history lookup failed:',
                state.projectKey,
                state.customerIssueId,
                state.fixIssueId,
                getErrorMessage(error)
              );
            }
          }
          return {
            status: 'revoked',
            completionEvidenceReference: previousApproval?.evidenceReference,
            completionEvidenceExplanation: previousApproval?.evidenceExplanation,
            completionApprovedBy: previousApproval?.actorAccountId,
            completionApprovedAt: previousApproval?.recordedAt,
            completionEvidenceUnavailable: !previousApproval,
            completionRevocationReason: latestEvent.reason,
            completionRevokedBy: latestEvent.actorAccountId,
            completionRevokedAt: latestEvent.recordedAt,
          };
        }
      } catch (error) {
        return {
          status: error.code === 'INVALID_EVIDENCE_EVENT' ? 'invalid' : 'unavailable',
        };
      }
    }
    return { status: 'missing' };
  }

  let event;
  try {
    event = await readEvidenceEventAtKey(state.completionApprovalEventKey, state);
  } catch (error) {
    return {
      status: error.code === 'INVALID_EVIDENCE_EVENT' ? 'invalid' : 'unavailable',
    };
  }
  if (
    event.eventType !== 'COMPLETION_APPROVED' ||
    event.eventId !== state.completionApprovalEventId ||
    event.confirmationEpochId !== state.confirmationEpochId ||
    event.completionEpochId !== state.completionEpochId
  ) {
    return { status: 'invalid' };
  }
  const eventDetails = {
    completionEvidenceReference: event.evidenceReference,
    completionEvidenceExplanation: event.evidenceExplanation,
    completionApprovedBy: event.actorAccountId,
    completionApprovedAt: event.recordedAt,
  };
  return {
    ...eventDetails,
    status: isEvidenceSnapshotCurrent(
      event.jiraSnapshot,
      issuePair.fixIssue,
      issuePair.matchingIssueLinks
    ) ? 'active' : 'stale',
  };
}

function currentFixDetails(fixIssue, statusFallback) {
  const fields = fixIssue.fields;
  const jiraStatusName = isNonEmptyString(fields.status?.name)
    ? fields.status.name
    : null;
  const fallbackStatus = isNonEmptyString(statusFallback?.status)
    && statusFallback.status !== 'Unavailable'
    ? statusFallback.status
    : null;
  return {
    id: String(fixIssue.id),
    key: fixIssue.key,
    summary: fields.summary || 'Summary unavailable',
    status: jiraStatusName || fallbackStatus || 'Unavailable',
    statusUnavailableReason: jiraStatusName || fallbackStatus
      ? null
      : statusFallback?.statusUnavailableReason ||
        `Jira returned linked issue ${fixIssue.key} without fields.status.name, and no status was available from its issue-link payload.`,
    statusCategory: fields.status?.statusCategory?.key || null,
    resolution: fields.resolution?.name || null,
    fixVersions: (fields.fixVersions || []).map((version) => ({
      id: version.id,
      name: version.name,
      released: version.released === true,
      releaseDate: version.releaseDate || null,
    })),
  };
}

async function readLegacyConfirmation(projectKey, customerIssueKey, fixIssueKey) {
  const saved = await kvs.get(CONFIRMATION_KEY(projectKey, customerIssueKey));
  return new Set(Array.isArray(saved) ? saved : []).has(fixIssueKey);
}

async function writeLegacyConfirmation(projectKey, customerIssueKey, fixIssueKey, confirmed) {
  const storageKey = CONFIRMATION_KEY(projectKey, customerIssueKey);
  const saved = await kvs.get(storageKey);
  const confirmedKeys = new Set(Array.isArray(saved) ? saved : []);
  if (confirmed) confirmedKeys.add(fixIssueKey);
  else confirmedKeys.delete(fixIssueKey);

  if (confirmedKeys.size === 0) await kvs.delete(storageKey);
  else await kvs.set(storageKey, Array.from(confirmedKeys));
}

async function loadOrSeedEvidenceState({
  projectKey,
  customerIssueKey,
  fixIssueKey,
  customerIssueId,
  fixIssueId,
  createIfMissing = false,
}) {
  const state = await readEvidenceState(projectKey, customerIssueId, fixIssueId);
  if (state) return state;

  const legacyConfirmed = await readLegacyConfirmation(
    projectKey,
    customerIssueKey,
    fixIssueKey
  );
  if (!legacyConfirmed && !createIfMissing) return null;

  return seedLegacyEvidenceState({
    projectKey,
    customerIssueId,
    fixIssueId,
    confirmed: legacyConfirmed,
  });
}

function evidenceStateFromWriteResult(state, event, eventKey) {
  return {
    ...state,
    latestEventKey: eventKey,
    completionApprovalEventKey: event.eventType === 'COMPLETION_APPROVED'
      ? eventKey
      : event.eventType === 'COMPLETION_REVOKED' ||
        event.eventType === 'FIX_UNCONFIRMED'
        ? null
        : state.completionApprovalEventKey,
    completionApprovalEventId: event.eventType === 'COMPLETION_APPROVED'
      ? event.eventId
      : event.eventType === 'COMPLETION_REVOKED' ||
        event.eventType === 'FIX_UNCONFIRMED'
        ? null
        : state.completionApprovalEventId,
    version: state.version + 1,
    updatedAtMs: event.recordedAtMs,
  };
}

async function eventIsInCommittedChain(state, targetEventKey) {
  let eventKey = state?.latestEventKey;
  const visited = new Set();
  for (let hop = 0; eventKey && hop < MAX_AUDIT_CHAIN_HOPS; hop += 1) {
    if (eventKey === targetEventKey) return true;
    if (visited.has(eventKey)) {
      throw new Error('Evidence audit event chain contains a cycle.');
    }
    visited.add(eventKey);
    const event = await kvs.get(eventKey);
    if (!event) return false;
    validateEvidenceEvent(event);
    eventKey = event.previousEventKey || null;
  }
  return false;
}

async function compareAndSetEvidenceState(currentState, nextState, eventKey) {
  const result = await sql.prepare(
    `UPDATE ${EVIDENCE_STATE_TABLE}
    SET confirmed = ?, confirmation_epoch_id = ?, completion_epoch_id = ?,
      completion_approval_event_id = ?, completion_approval_event_key = ?,
      latest_event_key = ?, state_version = state_version + 1,
      updated_at_ms = ?, legacy_seeded = ?
    WHERE project_key = ? AND customer_issue_id = ? AND fix_issue_id = ?
      AND state_version = ?`
  ).bindParams(
    nextState.confirmed,
    nextState.confirmationEpochId,
    nextState.completionEpochId,
    nextState.completionApprovalEventId,
    nextState.completionApprovalEventKey,
    eventKey,
    nextState.updatedAtMs,
    nextState.legacySeeded === true,
    currentState.projectKey,
    currentState.customerIssueId,
    currentState.fixIssueId,
    currentState.version
  ).execute();
  const affectedRows = result?.rows?.affectedRows;
  if (affectedRows === 1) return { committed: true, state: nextState };
  if (affectedRows === 0) return { committed: false, state: null };
  throw new Error('Forge SQL did not report whether the evidence state update was applied.');
}

async function commitEvidenceTransition({ state, makeTransition, eventBase }) {
  let currentState = state;
  for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt += 1) {
    const transition = await makeTransition(currentState);
    if (transition.noChange) return { state: currentState, unchanged: true };

    const event = createEvidenceEvent({
      ...eventBase,
      ...transition.event,
      previousEventKey: currentState.latestEventKey || null,
    });
    const eventKey = evidenceEventKey(
      event.projectKey,
      event.customerIssueId,
      event.fixIssueId,
      event.recordedAtMs,
      event.eventId
    );
    await appendEvidenceEventRecord(event);

    const nextState = evidenceStateFromWriteResult(
      { ...currentState, ...transition.state },
      event,
      eventKey
    );
    let updateResult;
    try {
      updateResult = await compareAndSetEvidenceState(currentState, nextState, eventKey);
    } catch (writeError) {
      const savedState = await readSqlEvidenceState(
        currentState.projectKey,
        currentState.customerIssueId,
        currentState.fixIssueId
      );
      if (savedState && await eventIsInCommittedChain(savedState, eventKey)) {
        return { state: savedState, event, unchanged: false };
      }
      throw writeError;
    }
    if (updateResult.committed) {
      return { state: updateResult.state, event, unchanged: false };
    }

    currentState = await readEvidenceState(
      currentState.projectKey,
      currentState.customerIssueId,
      currentState.fixIssueId
    );
    if (!currentState) {
      throw new Error('Evidence state disappeared during a concurrent update.');
    }
  }

  throw new Error('Evidence state changed repeatedly; retry the operation.');
}

function writeFailureMessage(step, error) {
  return `Could not complete the evidence update during ${step}. Some writes may have succeeded; verify the saved state before retrying. ${getErrorMessage(error)}`;
}

export async function getCallbackDataForProject(
  projectKey,
  { issueKey, includePermissionCheck = true } = {}
) {
  if (typeof projectKey !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(projectKey)) {
    return { error: 'A valid Jira project key is required.' };
  }
  const targetIssueKey = typeof issueKey === 'string'
    ? issueKey.trim().toUpperCase()
    : '';

  try {
    const [
      issues,
      versions,
      savedIssueTypeIds,
      savedCustomerIssueIds,
      completionAttestationPermission,
    ] = await Promise.all([
      searchProjectIssues(projectKey),
      getProjectVersions(projectKey),
      kvs.get(CUSTOMER_TYPES_KEY(projectKey)),
      kvs.get(CUSTOMER_ISSUE_IDS_KEY(projectKey)),
      includePermissionCheck
        ? getProjectAdministratorPermission(projectKey)
        : Promise.resolve(null),
    ]);

    const availableIssueTypes = Array.from(new Map(
      issues
        .map((issue) => issue.fields?.issuetype)
        .filter((issueType) => issueType?.id && issueType?.name)
        .map((issueType) => [String(issueType.id), {
          id: String(issueType.id),
          name: issueType.name,
        }])
    ).values()).sort((left, right) => left.name.localeCompare(right.name));
    const selectedIssueTypeIds = Array.isArray(savedIssueTypeIds)
      ? savedIssueTypeIds.map(String)
      : [];
    const designatedCustomerIssueIds = Array.isArray(savedCustomerIssueIds)
      ? Array.from(new Set(savedCustomerIssueIds.map(String)))
      : [];
    const customerIssueRecords = filterCustomerIssues(
      issues,
      designatedCustomerIssueIds
    );
    const displayedCustomerIssueRecords = targetIssueKey
      ? customerIssueRecords.filter((issue) => issue.key === targetIssueKey)
      : customerIssueRecords;
    const savedEvidenceStates = [];
    let evidenceStateReadError = null;
    try {
      for (let index = 0; index < customerIssueRecords.length; index += 100) {
        const batch = customerIssueRecords.slice(index, index + 100);
        savedEvidenceStates.push(...await readEvidenceStatesForCustomerIssues(
          projectKey,
          batch
            .map((issue) => issue.id)
            .filter((id) => id !== undefined && id !== null)
            .map(String)
        ));
      }
    } catch (error) {
      evidenceStateReadError = error;
      console.error(
        'Release Callbacks evidence state lookup failed:',
        projectKey,
        getErrorMessage(error)
      );
    }
    const evidenceStateByPair = new Map(savedEvidenceStates.map((state) => [
      JSON.stringify([state.customerIssueId, state.fixIssueId]),
      state,
    ]));
    const issueKeyById = new Map(issues
      .filter((issue) => issue.id !== undefined && issue.id !== null)
      .map((issue) => [String(issue.id), issue.key]));
    const confirmedEngineeringIssueKeys = new Set(
      savedEvidenceStates
        .filter((state) => state.confirmed)
        .map((state) => issueKeyById.get(String(state.fixIssueId)))
        .filter(Boolean)
    );
    const legacyConfirmedKeysByCustomer = new Map();
    for (const issue of customerIssueRecords) {
      const saved = await kvs.get(CONFIRMATION_KEY(projectKey, issue.key));
      const confirmedKeys = new Set(Array.isArray(saved) ? saved : []);
      legacyConfirmedKeysByCustomer.set(issue.key, confirmedKeys);
      for (const linked of getLinkedIssues(issue)) {
        if (confirmedKeys.has(linked.key)) {
          confirmedEngineeringIssueKeys.add(linked.key);
        }
      }
    }

    const linkedByKey = new Map();
    for (const issue of customerIssueRecords) {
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
    const jiraSearchOrderByKey = new Map(
      issues.map((issue, index) => [issue.key, index])
    );

    const assessedCustomerIssues = await mapInBatches(customerIssueRecords, DETAIL_BATCH_SIZE, async (issue) => {
      const linkedIssues = getLinkedIssues(issue).map((linked) => ({
        ...detailByKey.get(linked.key),
        linkType: linked.linkType,
      }));
      const pairEvidenceErrors = new Map();
      if (!evidenceStateReadError && issue.id !== undefined && issue.id !== null) {
        for (const linked of linkedIssues) {
          if (!linked.id) continue;
          const pairKey = JSON.stringify([String(issue.id), String(linked.id)]);
          if (evidenceStateByPair.has(pairKey)) continue;
          try {
            const legacyState = await kvs.get(
              evidenceStateKey(projectKey, issue.id, linked.id)
            );
            if (legacyState !== undefined) {
              const migratedState = await migrateLegacyEvidenceState(
                projectKey,
                String(issue.id),
                String(linked.id),
                legacyState
              );
              if (migratedState) evidenceStateByPair.set(pairKey, migratedState);
            }
          } catch (error) {
            pairEvidenceErrors.set(pairKey, error);
            console.error(
              'Release Callbacks legacy evidence migration failed:',
              issue.key,
              linked.key,
              getErrorMessage(error)
            );
          }
        }
      }
      const confirmedKeys = legacyConfirmedKeysByCustomer.get(issue.key) || new Set();
      let fixes = linkedIssues.map((linked) => ({
        ...linked,
        confirmed: evidenceStateByPair.has(JSON.stringify([
          String(issue.id),
          String(linked.id ?? ''),
        ]))
          ? evidenceStateByPair.get(JSON.stringify([
            String(issue.id),
            String(linked.id ?? ''),
          ])).confirmed
          : confirmedKeys.has(linked.key),
      }));
      const confirmedFixes = fixes.filter((fix) => fix.confirmed);
      const assessedFixes = await mapInBatches(
        confirmedFixes,
        DETAIL_BATCH_SIZE,
        async (fix) => {
          let issuePair;
          try {
            issuePair = await getValidatedIssuePair(
              projectKey,
              issue.key,
              fix.key
            );
          } catch (error) {
            if (error.code === 'INVALID_ISSUE_PAIR') {
              return {
                ...fix,
                completionAttestationStatus: 'invalid',
              };
            }
            return {
              ...fix,
              error: getErrorMessage(error),
              completionAttestationStatus: 'unavailable',
            };
          }

          const currentFix = {
            ...fix,
            ...currentFixDetails(issuePair.fixIssue, fix),
          };
          const state = evidenceStateByPair.get(JSON.stringify([
            String(issue.id),
            String(issuePair.fixIssue.id),
          ]));
          const pairEvidenceError = pairEvidenceErrors.get(JSON.stringify([
            String(issue.id),
            String(issuePair.fixIssue.id),
          ]));
          const completionAttestation = await getCompletionAttestationDetails({
            state,
            issuePair,
            evidenceStateReadError: pairEvidenceError || evidenceStateReadError,
          });
          return {
            ...currentFix,
            confirmed: state ? state.confirmed : fix.confirmed,
            ...completionAttestation,
            completionAttestationStatus: completionAttestation.status,
          };
        }
      );
      const assessedFixByKey = new Map(assessedFixes.map((fix) => [fix.key, fix]));
      fixes = fixes.map((fix) => assessedFixByKey.get(fix.key) || fix);
      const finalConfirmedFixes = assessedFixes.filter((fix) => fix.confirmed);
      const verdict = calculateVerdict(finalConfirmedFixes, {
        requireCompletionAttestation: true,
      });
      const confirmedFixKeys = finalConfirmedFixes.map((fix) => fix.key);
      const jiraProjectKey = issue.fields?.project?.key;
      const customerRelationship = (
        issue.id === undefined ||
        issue.id === null ||
        !isNonEmptyString(String(issue.id))
      ) ||
        !isNonEmptyString(issue.key) ||
        !isNonEmptyString(jiraProjectKey)
        ? 'unverified'
        : jiraProjectKey !== projectKey ||
          !issue.key.startsWith(`${projectKey}-`)
          ? 'invalid'
          : 'verified';
      const callbackEligibility = assessCallbackEligibility({
        verdict,
        customerRelationship,
      });

      return {
        id: issue.id === undefined || issue.id === null ? null : String(issue.id),
        key: issue.key,
        summary: issue.fields?.summary || 'Summary unavailable',
        status: issue.fields?.status?.name || 'Unknown',
        issueType: issue.fields?.issuetype?.name || 'Unknown',
        priority: issue.fields?.priority?.name || null,
        createdAt: issue.fields?.created || null,
        jiraSearchOrder: jiraSearchOrderByKey.get(issue.key),
        fixes,
        confirmedFixKeys,
        verdict: verdict.verdict,
        reason: verdict.reason,
        releasedVersions: verdict.releasedVersions || [],
        callbackEligibility,
      };
    });
    const callbackQueue = prioritizeCallbackIssues(assessedCustomerIssues);
    const assessedCustomerIssueByKey = new Map(
      assessedCustomerIssues.map((issue) => [issue.key, issue])
    );
    const customerIssues = displayedCustomerIssueRecords
      .map((issue) => assessedCustomerIssueByKey.get(issue.key))
      .filter(Boolean);

    const designatedCustomerIssueIdSet = new Set(designatedCustomerIssueIds);
    const projectIssues = issues.map((issue) => {
      const isCustomerReported = designatedCustomerIssueIdSet.has(String(issue.id));
      const isConfirmedEngineeringFix = confirmedEngineeringIssueKeys.has(issue.key);
      return {
        key: issue.key,
        summary: issue.fields?.summary || 'Summary unavailable',
        issueType: issue.fields?.issuetype?.name || 'Unknown',
        designation: isCustomerReported
          ? 'customer-reported'
          : isConfirmedEngineeringFix
            ? 'engineering-fix'
            : 'unclassified',
      };
    });
    const legacyIssueTypes = selectedIssueTypeIds.map((id) => ({
      id,
      name: availableIssueTypes.find((issueType) => issueType.id === id)?.name || id,
    }));

    return {
      projectKey,
      availableIssueTypes,
      selectedIssueTypeIds,
      legacyIssueTypes,
      projectIssues,
      classificationRequired: designatedCustomerIssueIds.length === 0,
      designatedCustomerIssueCount: designatedCustomerIssueIds.length,
      completionAttestationPermission,
      callbackQueue,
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
}

resolver.define('getCallbackData', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  return getCallbackDataForProject(projectKey, {
    issueKey: payload?.issueKey,
  });
});

resolver.define('setCustomerIssueTypes', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };

  if (!Array.isArray(payload?.issueTypeIds)) {
    return { error: 'Choose one or more Jira issue types to classify as customer-reported issues.' };
  }

  const selectedIssueTypeIds = Array.from(new Set(
    payload.issueTypeIds
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(Boolean)
  ));

  try {
    await assertProjectAdministrator(projectKey);
    const issues = await searchProjectIssues(projectKey);
    const availableIds = new Set(
      issues
        .map((issue) => issue.fields?.issuetype?.id)
        .filter((id) => id !== undefined && id !== null)
        .map(String)
    );
    const invalidIds = selectedIssueTypeIds.filter((id) => !availableIds.has(id));
    if (invalidIds.length > 0) {
      return { error: `Selected issue types are not present in project ${projectKey}: ${invalidIds.join(', ')}.` };
    }

    await kvs.set(CUSTOMER_TYPES_KEY(projectKey), selectedIssueTypeIds);
    return { ok: true, selectedIssueTypeIds };
  } catch (error) {
    const message = getErrorMessage(error);
    console.error('Release Callbacks classification save failed:', projectKey, message);
    return { error: message };
  }
});

resolver.define('setCustomerIssueDesignation', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  const issueKey = typeof payload?.issueKey === 'string'
    ? payload.issueKey.trim().toUpperCase()
    : '';
  const isCustomerReported = payload?.isCustomerReported;

  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) {
    return { error: 'A valid Jira issue key is required.' };
  }
  if (typeof isCustomerReported !== 'boolean') {
    return { error: 'Choose whether this issue is customer-reported.' };
  }

  try {
    await assertProjectAdministrator(projectKey);
    const issues = await searchProjectIssues(projectKey);
    const issueByKey = new Map(issues.map((issue) => [issue.key, issue]));
    const targetIssue = issueByKey.get(issueKey);
    if (!targetIssue?.id) {
      return { error: `${issueKey} was not found or is not accessible in project ${projectKey}.` };
    }

    const savedDesignationIds = await kvs.get(CUSTOMER_ISSUE_IDS_KEY(projectKey));
    const designatedIds = new Set(
      Array.isArray(savedDesignationIds) ? savedDesignationIds.map(String) : []
    );
    const targetId = String(targetIssue.id);
    if (isCustomerReported) {
      const conflictingCustomer = issues.find((otherIssue) =>
        otherIssue.key !== issueKey &&
        designatedIds.has(String(otherIssue.id)) &&
        (
          getLinkedIssues(targetIssue).some((linked) => linked.key === otherIssue.key) ||
          getLinkedIssues(otherIssue).some((linked) => linked.key === issueKey)
        )
      );
      if (conflictingCustomer) {
        return {
          error: `${issueKey} is linked to already designated customer issue ${conflictingCustomer.key}. Remove that designation first to prevent reciprocal primary entries.`,
        };
      }
      designatedIds.add(targetId);
    } else {
      designatedIds.delete(targetId);
    }

    const savedIds = Array.from(designatedIds).sort();
    await kvs.set(CUSTOMER_ISSUE_IDS_KEY(projectKey), savedIds);
    return { ok: true, issueKey, isCustomerReported, designatedCustomerIssueCount: savedIds.length };
  } catch (error) {
    const message = getErrorMessage(error);
    console.error('Release Callbacks customer issue designation failed:', projectKey, issueKey, message);
    return { error: message };
  }
});

resolver.define('setCompletionAttestation', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  const customerIssueKey = typeof payload?.customerIssueKey === 'string'
    ? payload.customerIssueKey.trim().toUpperCase()
    : '';
  const fixIssueKey = typeof payload?.fixIssueKey === 'string'
    ? payload.fixIssueKey.trim().toUpperCase()
    : '';
  const evidenceReference = typeof payload?.evidenceReference === 'string'
    ? payload.evidenceReference.trim()
    : '';
  const evidenceExplanation = typeof payload?.evidenceExplanation === 'string'
    ? payload.evidenceExplanation.trim()
    : '';
  const actorAccountId = typeof context?.accountId === 'string'
    ? context.accountId.trim()
    : '';

  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  if (!actorAccountId) return { error: 'Forge context did not provide the acting user account ID.' };
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(customerIssueKey) ||
      !/^[A-Z][A-Z0-9_]*-\d+$/.test(fixIssueKey)) {
    return { error: 'A valid customer issue key and linked issue key are required.' };
  }
  if (!evidenceReference && !evidenceExplanation) {
    return { error: 'Provide an evidence reference or an explanation before approving completion.' };
  }

  let writeStarted = false;
  let step = 'project administrator authorization';
  try {
    await assertProjectAdministrator(projectKey);

    step = 'current Jira issue validation';
    const { customerIssue, fixIssue, matchingIssueLinks } = await getValidatedIssuePair(
      projectKey,
      customerIssueKey,
      fixIssueKey
    );
    assertNoConflictingResolution(fixIssue);

    step = 'fix confirmation validation';
    const state = await loadOrSeedEvidenceState({
      projectKey,
      customerIssueKey,
      fixIssueKey,
      customerIssueId: customerIssue.id,
      fixIssueId: fixIssue.id,
    });
    if (!state?.confirmed) {
      throw new Error(`${fixIssueKey} must be confirmed as an actual fix before completion can be approved.`);
    }

    const jiraSnapshot = createJiraEvidenceSnapshot(fixIssue, matchingIssueLinks);
    step = 'completion approval transition';
    writeStarted = true;
    await commitEvidenceTransition({
      state,
      eventBase: {
        projectKey,
        customerIssueId: customerIssue.id,
        customerIssueKey: customerIssue.key,
        fixIssueId: fixIssue.id,
        fixIssueKey: fixIssue.key,
        actorAccountId,
      },
      makeTransition: async (currentState) => {
        if (!currentState.confirmed) {
          throw new Error(`${fixIssueKey} is not currently confirmed as an actual fix.`);
        }

        if (currentState.completionApprovalEventKey) {
          const currentApproval = await readEvidenceEventAtKey(
            currentState.completionApprovalEventKey,
            currentState
          );
          if (
            currentApproval.eventType !== 'COMPLETION_APPROVED' ||
            currentApproval.eventId !== currentState.completionApprovalEventId ||
            currentApproval.confirmationEpochId !== currentState.confirmationEpochId ||
            currentApproval.completionEpochId !== currentState.completionEpochId
          ) {
            throw new Error('The active completion approval could not be verified in the audit history.');
          }
          if (
            currentApproval.actorAccountId === actorAccountId &&
            currentApproval.evidenceReference === (evidenceReference || null) &&
            currentApproval.evidenceExplanation === (evidenceExplanation || null) &&
            JSON.stringify(currentApproval.jiraSnapshot) === JSON.stringify(jiraSnapshot)
          ) {
            return { noChange: true };
          }
        }

        const completionEpochId = randomUUID();
        return {
          event: {
            eventType: 'COMPLETION_APPROVED',
            confirmationEpochId: currentState.confirmationEpochId,
            completionEpochId,
            evidenceReference: evidenceReference || null,
            evidenceExplanation: evidenceExplanation || null,
            jiraSnapshot,
          },
          state: {
            completionEpochId,
            legacySeeded: currentState.legacySeeded === true,
          },
        };
      },
    });

    return { ok: true };
  } catch (error) {
    const message = writeStarted
      ? writeFailureMessage(step, error)
      : getErrorMessage(error);
    console.error('Release Callbacks completion approval failed:', customerIssueKey, fixIssueKey, message);
    return { error: message };
  }
});

resolver.define('revokeCompletionAttestation', async ({ context, payload }) => {
  const projectKey = resolveProjectKey(context);
  const customerIssueKey = typeof payload?.customerIssueKey === 'string'
    ? payload.customerIssueKey.trim().toUpperCase()
    : '';
  const fixIssueKey = typeof payload?.fixIssueKey === 'string'
    ? payload.fixIssueKey.trim().toUpperCase()
    : '';
  const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
  const actorAccountId = typeof context?.accountId === 'string'
    ? context.accountId.trim()
    : '';

  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  if (!actorAccountId) return { error: 'Forge context did not provide the acting user account ID.' };
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(customerIssueKey) ||
      !/^[A-Z][A-Z0-9_]*-\d+$/.test(fixIssueKey)) {
    return { error: 'A valid customer issue key and linked issue key are required.' };
  }
  if (!reason) return { error: 'Provide a reason before revoking completion approval.' };

  let writeStarted = false;
  let step = 'project administrator authorization';
  try {
    await assertProjectAdministrator(projectKey);

    step = 'current Jira issue validation';
    const { customerIssue, fixIssue } = await getValidatedIssuePair(
      projectKey,
      customerIssueKey,
      fixIssueKey,
      { requireLink: false }
    );

    step = 'active completion approval validation';
    const state = await loadOrSeedEvidenceState({
      projectKey,
      customerIssueKey,
      fixIssueKey,
      customerIssueId: customerIssue.id,
      fixIssueId: fixIssue.id,
    });
    if (!state) {
      throw new Error(`${fixIssueKey} has no currently valid completion approval to revoke.`);
    }

    step = 'completion revocation transition';
    writeStarted = true;
    await commitEvidenceTransition({
      state,
      eventBase: {
        projectKey,
        customerIssueId: customerIssue.id,
        customerIssueKey: customerIssue.key,
        fixIssueId: fixIssue.id,
        fixIssueKey: fixIssue.key,
        actorAccountId,
      },
      makeTransition: async (currentState) => {
        if (
          !currentState.confirmed ||
          !currentState.completionApprovalEventId ||
          !currentState.completionApprovalEventKey
        ) {
          if (currentState.latestEventKey) {
            const latestEvent = await readEvidenceEventAtKey(
              currentState.latestEventKey,
              currentState
            );
            if (
              latestEvent.eventType === 'COMPLETION_REVOKED' &&
              latestEvent.actorAccountId === actorAccountId &&
              latestEvent.reason === reason
            ) {
              return { noChange: true };
            }
          }
          throw new Error(`${fixIssueKey} has no currently valid completion approval to revoke.`);
        }

        const approvalEvent = await readEvidenceEventAtKey(
          currentState.completionApprovalEventKey,
          currentState
        );
        if (
          approvalEvent.eventType !== 'COMPLETION_APPROVED' ||
          approvalEvent.eventId !== currentState.completionApprovalEventId ||
          approvalEvent.confirmationEpochId !== currentState.confirmationEpochId ||
          approvalEvent.completionEpochId !== currentState.completionEpochId ||
          approvalEvent.jiraSnapshot.matchingIssueLinks.length === 0
        ) {
          throw new Error('The active completion approval could not be verified in the audit history.');
        }

        const completionEpochId = randomUUID();
        return {
          event: {
            eventType: 'COMPLETION_REVOKED',
            confirmationEpochId: currentState.confirmationEpochId,
            completionEpochId,
            revokesApprovalEventId: approvalEvent.eventId,
            reason,
          },
          state: {
            completionEpochId,
            completionApprovalEventId: null,
            completionApprovalEventKey: null,
          },
        };
      },
    });

    return { ok: true };
  } catch (error) {
    const message = writeStarted
      ? writeFailureMessage(step, error)
      : getErrorMessage(error);
    console.error('Release Callbacks completion revocation failed:', customerIssueKey, fixIssueKey, message);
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
  const actorAccountId = typeof context?.accountId === 'string'
    ? context.accountId.trim()
    : '';

  if (!projectKey) return { error: 'Could not identify the current Jira project from Forge context.' };
  if (!actorAccountId) return { error: 'Forge context did not provide the acting user account ID.' };
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(customerIssueKey) ||
      !/^[A-Z][A-Z0-9_]*-\d+$/.test(fixIssueKey)) {
    return { error: 'A valid customer issue key and linked issue key are required.' };
  }

  let writeStarted = false;
  let step = 'current Jira issue validation';
  try {
    const { customerIssue, fixIssue } = await getValidatedIssuePair(
      projectKey,
      customerIssueKey,
      fixIssueKey,
      { requireLink: confirmed }
    );

    step = 'confirmation state read';
    let state = await loadOrSeedEvidenceState({
      projectKey,
      customerIssueKey,
      fixIssueKey,
      customerIssueId: customerIssue.id,
      fixIssueId: fixIssue.id,
      createIfMissing: confirmed,
    });
    if (!state) return { ok: true };

    step = 'fix confirmation transition';
    writeStarted = true;
    const transitionResult = await commitEvidenceTransition({
      state,
      eventBase: {
        projectKey,
        customerIssueId: customerIssue.id,
        customerIssueKey: customerIssue.key,
        fixIssueId: fixIssue.id,
        fixIssueKey: fixIssue.key,
        actorAccountId,
      },
      makeTransition: async (currentState) => {
        if (currentState.confirmed === confirmed) return { noChange: true };
        if (!confirmed && currentState.completionApprovalEventId) {
          await assertProjectAdministrator(projectKey);
        }

        const confirmationEpochId = randomUUID();
        const completionEpochId = randomUUID();
        return {
          event: {
            eventType: confirmed ? 'FIX_CONFIRMED' : 'FIX_UNCONFIRMED',
            confirmationEpochId,
            completionEpochId,
          },
          state: {
            confirmed,
            confirmationEpochId,
            completionEpochId,
            completionApprovalEventId: null,
            completionApprovalEventKey: null,
            legacySeeded: false,
          },
        };
      },
    });
    state = transitionResult.state;

    step = 'legacy confirmation compatibility update';
    await writeLegacyConfirmation(
      projectKey,
      customerIssueKey,
      fixIssueKey,
      confirmed
    );

    step = 'fix confirmation write verification';
    const savedState = await readEvidenceState(projectKey, customerIssue.id, fixIssue.id);
    const savedLegacyConfirmation = await readLegacyConfirmation(
      projectKey,
      customerIssueKey,
      fixIssueKey
    );
    if (
      !savedState ||
      savedState.confirmed !== confirmed ||
      savedLegacyConfirmation !== confirmed ||
      savedState.version < state.version
    ) {
      throw new Error('The saved fix confirmation does not match the requested state.');
    }

    return { ok: true };
  } catch (error) {
    const message = writeStarted
      ? writeFailureMessage(step, error)
      : getErrorMessage(error);
    console.error('Release Callbacks confirmation update failed:', customerIssueKey, fixIssueKey, message);
    return { error: message };
  }
});

export const handler = resolver.getDefinitions();
