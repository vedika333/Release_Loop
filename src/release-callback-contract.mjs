export const CALLBACK_LIFECYCLE_STAGES = Object.freeze([
  'Ready',
  'Draft prepared',
  'Approved',
  'Contacted',
  'Customer resolved',
]);

export const CALLBACK_READINESS_STATES = Object.freeze([
  'eligible',
  'ineligible',
  'unverified',
]);

export const CALLBACK_RELEASE_VERDICTS = Object.freeze([
  'Fix Released',
  'Partial',
  'Unverified',
  'Not Released',
]);

const MAX_INT = 2_147_483_647;
const MAX_SIGNED_BIGINT = 9_223_372_036_854_775_807n;
const MAX_TEXT_BYTES = 65_535;
const utf8Encoder = new TextEncoder();

function assertValid(condition, field, requirement) {
  if (!condition) {
    throw new Error(`Callback ${field} ${requirement}.`);
  }
}

function characterLength(value) {
  return Array.from(value).length;
}

function assertString(value, field, maxCharacters) {
  assertValid(
    typeof value === 'string' &&
      value.trim().length > 0 &&
      characterLength(value) <= maxCharacters,
    field,
    `must be a non-empty string of at most ${maxCharacters} characters`
  );
}

function assertText(value, field) {
  assertValid(
    typeof value === 'string' &&
      value.trim().length > 0 &&
      utf8Encoder.encode(value).length <= MAX_TEXT_BYTES,
    field,
    `must be non-empty text of at most ${MAX_TEXT_BYTES} UTF-8 bytes`
  );
}

function assertMember(value, field, allowedValues) {
  assertValid(
    allowedValues.includes(value),
    field,
    `must be one of: ${allowedValues.join(', ')}`
  );
}

function assertNonNegativeSignedBigint(value, field) {
  let integer;

  if (typeof value === 'bigint') {
    integer = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    integer = BigInt(value);
  } else if (
    typeof value === 'string' &&
    /^(0|[1-9]\d*)$/.test(value)
  ) {
    integer = BigInt(value);
  }

  assertValid(
    integer !== undefined &&
      integer >= 0n &&
      integer <= MAX_SIGNED_BIGINT,
    field,
    'must be a non-negative signed BIGINT'
  );
}

function assertInt(value, field, minimum) {
  assertValid(
    Number.isInteger(value) &&
      value >= minimum &&
      value <= MAX_INT,
    field,
    `must be an integer from ${minimum} through ${MAX_INT}`
  );
}

export function validateCallbackRecord(record) {
  assertValid(
    record !== null && typeof record === 'object' && !Array.isArray(record),
    'record',
    'must be an object'
  );

  assertString(record.projectKey, 'projectKey', 255);
  assertString(record.customerIssueId, 'customerIssueId', 255);
  assertMember(
    record.lifecycleStage,
    'lifecycleStage',
    CALLBACK_LIFECYCLE_STAGES
  );
  assertMember(
    record.readinessState,
    'readinessState',
    CALLBACK_READINESS_STATES
  );
  assertText(record.readinessReason, 'readinessReason');
  assertValid(
    typeof record.evidenceFingerprint === 'string' &&
      /^[0-9a-f]{64}$/i.test(record.evidenceFingerprint),
    'evidenceFingerprint',
    'must be a 64-character hexadecimal SHA-256 fingerprint'
  );
  assertMember(record.verdict, 'verdict', CALLBACK_RELEASE_VERDICTS);
  assertInt(record.draftRevision, 'draftRevision', 0);
  assertValid(
    record.lifecycleStage === 'Ready' || record.draftRevision > 0,
    'draftRevision',
    'must be positive after the Ready lifecycle stage'
  );
  assertInt(record.priorityRank, 'priorityRank', 1);
  assertText(record.priorityReason, 'priorityReason');
  assertString(record.createdActor, 'createdActor', 255);
  assertNonNegativeSignedBigint(record.createdAtMs, 'createdAtMs');
  assertString(record.updatedActor, 'updatedActor', 255);
  assertNonNegativeSignedBigint(record.updatedAtMs, 'updatedAtMs');
  assertNonNegativeSignedBigint(record.stateVersion, 'stateVersion');
  assertString(record.latestAuditEventKey, 'latestAuditEventKey', 768);

  return record;
}
