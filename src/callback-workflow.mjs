import { createHash, randomUUID } from 'node:crypto';
import {
  CALLBACK_LIFECYCLE_STAGES,
  validateCallbackRecord,
} from './release-callback-contract.mjs';

export const CALLBACK_AUDIT_EVENT_TYPES = Object.freeze([
  'CALLBACK_CREATED',
  'DRAFT_PREPARED',
  'DRAFT_EDITED',
  'CALLBACK_APPROVED',
  'CALLBACK_APPROVAL_INVALIDATED',
  'CUSTOMER_CONTACT_RECORDED',
  'CUSTOMER_RESOLVED',
]);

const CALLBACK_AUDIT_EVENT_TYPE_SET = new Set(CALLBACK_AUDIT_EVENT_TYPES);
const LIFECYCLE_STAGE_SET = new Set(CALLBACK_LIFECYCLE_STAGES);
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_AUDIT_DETAILS_BYTES = 65_535;
const MAX_DRAFT_CONTENT_BYTES = 16_384;
const utf8Encoder = new TextEncoder();

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function compareText(left, right) {
  const first = String(left ?? '');
  const second = String(right ?? '');
  if (first < second) return -1;
  if (first > second) return 1;
  return 0;
}

function parseNonNegativeBigInt(value, field) {
  let integer;
  if (typeof value === 'bigint') {
    integer = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    integer = BigInt(value);
  } else if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    integer = BigInt(value);
  }

  if (integer === undefined || integer < 0n) {
    throw new Error(`Callback ${field} must be a non-negative integer.`);
  }
  return integer;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createCallbackDraftFingerprint(draftContent) {
  if (!isNonEmptyString(draftContent)) {
    throw new Error('Callback draft content must be non-empty text.');
  }
  return sha256(draftContent);
}

export function createCallbackEvidenceFingerprint(projectKey, issue) {
  if (
    !isNonEmptyString(projectKey) ||
    !isNonEmptyString(issue?.id) ||
    !isNonEmptyString(issue?.key) ||
    !Array.isArray(issue?.confirmedFixKeys) ||
    !Array.isArray(issue?.fixes)
  ) {
    throw new Error('Current callback evidence is required for a fingerprint.');
  }

  const confirmedKeys = new Set(issue.confirmedFixKeys);
  const confirmedFixes = issue.fixes
    .filter((fix) => confirmedKeys.has(fix.key))
    .map((fix) => ({
      id: fix.id ?? null,
      key: fix.key,
      status: fix.status ?? null,
      statusCategory: fix.statusCategory ?? null,
      resolution: fix.resolution ?? null,
      fixVersions: (Array.isArray(fix.fixVersions) ? fix.fixVersions : [])
        .map((version) => ({
          id: version.id ?? null,
          name: version.name ?? null,
          released: version.released === true,
          releaseDate: version.releaseDate ?? null,
        }))
        .sort((left, right) =>
          compareText(left.id, right.id) ||
          compareText(left.name, right.name)
        ),
      completionAttestationStatus: fix.completionAttestationStatus ?? null,
      completionApprovalEventId: fix.completionApprovalEventId ?? null,
      completionApprovedBy: fix.completionApprovedBy ?? null,
      completionApprovedAt: fix.completionApprovedAt ?? null,
      completionEvidenceReference: fix.completionEvidenceReference ?? null,
      completionEvidenceExplanation: fix.completionEvidenceExplanation ?? null,
      completionRevocationReason: fix.completionRevocationReason ?? null,
    }))
    .sort((left, right) => compareText(left.key, right.key));

  return sha256(JSON.stringify({
    projectKey,
    customerIssueId: String(issue.id),
    customerIssueKey: issue.key,
    verdict: issue.verdict,
    readinessState: issue.callbackEligibility?.readinessState ?? 'unverified',
    confirmedFixes,
  }));
}

export function validateCallbackWorkflowRecord(record) {
  validateCallbackRecord(record);

  const hasApprovalData = [
    record.approvedDraftRevision,
    record.approvedEvidenceFingerprint,
    record.approvedDraftFingerprint,
    record.approvalActor,
    record.approvalAtMs,
  ].some((value) => value !== null && value !== undefined);
  const approvalRequired = [
    'Approved',
    'Contacted',
    'Customer resolved',
  ].includes(record.lifecycleStage);

  if (record.lifecycleStage === 'Ready') {
    if (record.draftContent !== null) {
      throw new Error('A Ready callback cannot contain a prepared draft.');
    }
  } else if (
    !isNonEmptyString(record.draftContent) ||
    utf8Encoder.encode(record.draftContent).length > MAX_DRAFT_CONTENT_BYTES
  ) {
    throw new Error(`A callback past Ready must contain draft text of at most ${MAX_DRAFT_CONTENT_BYTES} UTF-8 bytes.`);
  }

  if (approvalRequired) {
    if (
      record.approvedDraftRevision !== record.draftRevision ||
      record.approvedEvidenceFingerprint !== record.evidenceFingerprint ||
      !SHA256_PATTERN.test(record.approvedDraftFingerprint || '') ||
      !isNonEmptyString(record.approvalActor) ||
      Array.from(record.approvalActor || '').length > 255 ||
      record.approvalAtMs === null ||
      record.approvalAtMs === undefined
    ) {
      throw new Error('An approved callback must be bound to its current draft revision and evidence fingerprint.');
    }
    parseNonNegativeBigInt(record.approvalAtMs, 'approvalAtMs');
    const expectedDraftFingerprint = createCallbackDraftFingerprint(record.draftContent);
    if (record.approvedDraftFingerprint !== expectedDraftFingerprint) {
      throw new Error('Callback approval does not match the saved draft content.');
    }
  } else if (hasApprovalData) {
    throw new Error('A callback without an active approval cannot retain approval fields.');
  }

  return record;
}

export function createCallbackAuditEvent(input) {
  const recordedAtMs = Date.now();
  const event = {
    schemaVersion: 1,
    eventId: randomUUID(),
    eventType: input.eventType,
    projectKey: input.projectKey,
    customerIssueId: input.customerIssueId,
    actorAccountId: input.actorAccountId,
    recordedAt: new Date(recordedAtMs).toISOString(),
    recordedAtMs,
    stateVersion: String(parseNonNegativeBigInt(input.stateVersion, 'stateVersion')),
    previousEventKey: input.previousEventKey ?? null,
    fromStage: input.fromStage ?? null,
    toStage: input.toStage,
    draftRevision: input.draftRevision,
    evidenceFingerprint: input.evidenceFingerprint,
    details: input.details,
  };
  event.eventHash = sha256(canonicalJson(event));
  validateCallbackAuditEvent(event);
  return event;
}

export function callbackAuditEventKey(event) {
  return `release-loop:callback-event:v1:${event.projectKey}:${event.customerIssueId}:${event.stateVersion}:${event.eventId}`;
}

export function validateCallbackAuditEvent(event) {
  if (
    !isRecord(event) ||
    event.schemaVersion !== 1 ||
    typeof event.eventId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.eventId) ||
    !CALLBACK_AUDIT_EVENT_TYPE_SET.has(event.eventType) ||
    !isNonEmptyString(event.projectKey) ||
    !isNonEmptyString(event.customerIssueId) ||
    !isNonEmptyString(event.actorAccountId) ||
    !Number.isSafeInteger(event.recordedAtMs) ||
    event.recordedAtMs < 0 ||
    event.recordedAt !== new Date(event.recordedAtMs).toISOString() ||
    (
      event.previousEventKey !== null &&
      event.previousEventKey !== undefined &&
      !isNonEmptyString(event.previousEventKey)
    ) ||
    (
      event.fromStage !== null &&
      !LIFECYCLE_STAGE_SET.has(event.fromStage)
    ) ||
    !LIFECYCLE_STAGE_SET.has(event.toStage) ||
    !Number.isInteger(event.draftRevision) ||
    event.draftRevision < 0 ||
    !SHA256_PATTERN.test(event.evidenceFingerprint || '') ||
    !SHA256_PATTERN.test(event.eventHash || '') ||
    !isRecord(event.details)
  ) {
    throw new Error('Callback audit event has an invalid schema.');
  }

  parseNonNegativeBigInt(event.stateVersion, 'audit stateVersion');
  if (utf8Encoder.encode(JSON.stringify(event.details)).length > MAX_AUDIT_DETAILS_BYTES) {
    throw new Error('Callback audit details exceed the supported text size.');
  }
  const { eventHash, ...unsignedEvent } = event;
  if (eventHash !== sha256(canonicalJson(unsignedEvent))) {
    throw new Error('Callback audit event hash does not match its contents.');
  }
  return event;
}
