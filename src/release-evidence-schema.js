import { Queue } from '@forge/events';
import { migrationRunner, sql } from '@forge/sql';

const migrationQueue = new Queue({ key: 'rl-sql-migrations' });
const migrationConcurrency = {
  key: 'release-loop-sql-migrations',
  limit: 1,
};
const migrationEventBody = {
  concurrencyKey: migrationConcurrency.key,
  concurrencyLimit: migrationConcurrency.limit,
};
const migrationRetryTimeoutMs = 60_000;
const migrationRetryDelayMs = 2_000;
const workflowMigrationName = 'v3-add-callback-workflow-fields';

const createEvidenceStateTable = `
  CREATE TABLE IF NOT EXISTS release_loop_evidence_state (
    project_key VARCHAR(255) NOT NULL,
    customer_issue_id VARCHAR(255) NOT NULL,
    fix_issue_id VARCHAR(255) NOT NULL,
    schema_version INT NOT NULL,
    confirmed BOOLEAN NOT NULL,
    confirmation_epoch_id CHAR(36) NOT NULL,
    completion_epoch_id CHAR(36) NOT NULL,
    completion_approval_event_id CHAR(36) NULL,
    completion_approval_event_key VARCHAR(768) NULL,
    latest_event_key VARCHAR(768) NULL,
    state_version INT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    legacy_seeded BOOLEAN NOT NULL,
    PRIMARY KEY (project_key, customer_issue_id, fix_issue_id)
  )
`;

const createCallbackTable = `
  CREATE TABLE IF NOT EXISTS release_loop_callbacks (
    project_key VARCHAR(255) NOT NULL,
    customer_issue_id VARCHAR(255) NOT NULL,
    lifecycle_stage VARCHAR(32) NOT NULL,
    readiness_state VARCHAR(16) NOT NULL,
    readiness_reason TEXT NOT NULL,
    evidence_fingerprint CHAR(64) NOT NULL,
    verdict VARCHAR(32) NOT NULL,
    draft_revision INT NOT NULL DEFAULT 0,
    priority_rank INT NOT NULL,
    priority_reason TEXT NOT NULL,
    created_actor VARCHAR(255) NOT NULL,
    created_at_ms BIGINT NOT NULL,
    updated_actor VARCHAR(255) NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    state_version BIGINT NOT NULL DEFAULT 0,
    latest_audit_event_key VARCHAR(768) NOT NULL,
    PRIMARY KEY (project_key, customer_issue_id),
    KEY idx_release_loop_callbacks_queue (
      project_key,
      readiness_state,
      priority_rank,
      created_at_ms,
      customer_issue_id
    )
  )
`;

const callbackWorkflowColumns = [
  { name: 'draft_content', acceptedTypes: ['text'], definition: 'draft_content TEXT NULL' },
  {
    name: 'approved_draft_revision',
    acceptedTypes: ['int', 'int(11)'],
    definition: 'approved_draft_revision INT NULL',
  },
  {
    name: 'approved_evidence_fingerprint',
    acceptedTypes: ['char(64)'],
    definition: 'approved_evidence_fingerprint CHAR(64) NULL',
  },
  {
    name: 'approved_draft_fingerprint',
    acceptedTypes: ['char(64)'],
    definition: 'approved_draft_fingerprint CHAR(64) NULL',
  },
  {
    name: 'approval_actor',
    acceptedTypes: ['varchar(255)'],
    definition: 'approval_actor VARCHAR(255) NULL',
  },
  {
    name: 'approval_at_ms',
    acceptedTypes: ['bigint', 'bigint(20)'],
    definition: 'approval_at_ms BIGINT NULL',
  },
];

function buildCallbackWorkflowMigration(columns) {
  return `ALTER TABLE release_loop_callbacks
    ${columns.map(({ definition }) => `ADD COLUMN ${definition}`).join(',\n    ')}`;
}

const addCallbackWorkflowColumns = buildCallbackWorkflowMigration(callbackWorkflowColumns);

const evidenceMigrations = migrationRunner.enqueue(
  'v1-create-release-loop-evidence-state',
  createEvidenceStateTable
).enqueue(
  'v2-create-release-loop-callbacks',
  createCallbackTable
).enqueue(
  workflowMigrationName,
  addCallbackWorkflowColumns
);

export async function enqueueEvidenceSchemaMigration() {
  const { jobId } = await migrationQueue.push({
    body: { ...migrationEventBody },
    concurrency: migrationConcurrency,
  });
  return jobId;
}

async function prepareCallbackWorkflowMigration() {
  const result = await sql.prepare(`
    SELECT COLUMN_NAME AS column_name,
           COLUMN_TYPE AS column_type,
           IS_NULLABLE AS is_nullable
    FROM information_schema.columns
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = ?
  `).bindParams('release_loop_callbacks').execute();

  if (!Array.isArray(result?.rows)) {
    throw new Error('Forge SQL returned an invalid callback schema result.');
  }

  const columns = new Map();
  for (const row of result.rows) {
    if (
      typeof row?.column_name !== 'string'
      || typeof row?.column_type !== 'string'
      || typeof row?.is_nullable !== 'string'
    ) {
      throw new Error('Forge SQL returned invalid callback column metadata.');
    }

    const expected = callbackWorkflowColumns.find(({ name }) => name === row.column_name);
    if (!expected) {
      continue;
    }

    if (
      !expected.acceptedTypes.includes(row.column_type.toLowerCase())
      || row.is_nullable.toUpperCase() !== 'YES'
    ) {
      throw new Error(`Unexpected schema for callback workflow column ${expected.name}.`);
    }
    columns.set(expected.name, expected);
  }

  const missingColumns = callbackWorkflowColumns.filter(({ name }) => !columns.has(name));
  const workflowMigration = migrationRunner
    .getEnqueued()
    .find(({ name }) => name === workflowMigrationName);

  if (!workflowMigration) {
    throw new Error(`Migration ${workflowMigrationName} is not enqueued.`);
  }

  // The installed SDK returns its live migration array; a no-op CREATE safely checkpoints a completed v3.
  workflowMigration.statement = missingColumns.length
    ? buildCallbackWorkflowMigration(missingColumns)
    : createCallbackTable;
}

function sanitizeDiagnosticText(value) {
  if (typeof value !== 'string') return undefined;
  return value.replace(/'[^']*'/g, "'[redacted]'").slice(0, 300);
}

function safeMigrationError(error, operation) {
  const cause = error?.cause;
  const diagnostic = cause || error;
  const causeMessage = cause && cause !== error && typeof cause?.message === 'string'
    ? sanitizeDiagnosticText(cause.message)
    : undefined;
  return {
    operation,
    name: typeof error?.name === 'string' ? error.name : 'Error',
    message: sanitizeDiagnosticText(error?.message) || 'Migration failed.',
    causeMessage: causeMessage !== error?.message ? causeMessage : undefined,
    migrationName: typeof error?.migrationName === 'string' ? error.migrationName : undefined,
    code: typeof diagnostic?.code === 'string' ? diagnostic.code : undefined,
    status: Number.isInteger(diagnostic?.responseDetails?.status)
      ? diagnostic.responseDetails.status
      : undefined,
    traceId: typeof diagnostic?.responseDetails?.traceId === 'string'
      ? diagnostic.responseDetails.traceId
      : undefined,
    debug: sanitizeDiagnosticText(diagnostic?.context?.debug),
  };
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runMigrationsWithRetry(event) {
  const deadline = Date.now() + migrationRetryTimeoutMs;
  let lastError;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt += 1;
    let operation = 'prepareCallbackWorkflowMigration';
    try {
      await prepareCallbackWorkflowMigration();
      operation = 'evidenceMigrations.run';
      const appliedMigrations = await evidenceMigrations.run();
      console.info('Release Loop SQL migrations completed.', {
        jobId: event?.jobId,
        appliedMigrations,
      });
      return appliedMigrations;
    } catch (error) {
      lastError = error;
      const remainingMs = deadline - Date.now();
      console.warn('Release Loop SQL migration attempt failed.', {
        attempt,
        retryCount: event?.retryContext?.retryCount ?? 0,
        jobId: event?.jobId,
        ...safeMigrationError(error, operation),
      });

      if (remainingMs <= 0) {
        break;
      }
      await sleep(Math.min(migrationRetryDelayMs, remainingMs));
    }
  }

  throw lastError || new Error('Release Loop SQL migration retry window expired.');
}

function hasSerializedMigrationMetadata(event) {
  const hasConcurrencyHeader = (
    event?.concurrency?.key === migrationConcurrency.key
    && event?.concurrency?.limit === migrationConcurrency.limit
  );
  const hasBodyMarker = (
    event?.body?.concurrencyKey === migrationConcurrency.key
    && event?.body?.concurrencyLimit === migrationConcurrency.limit
  );
  return hasConcurrencyHeader || hasBodyMarker;
}

export async function runEvidenceSchemaMigration(event) {
  if (!hasSerializedMigrationMetadata(event)) {
    const jobId = await enqueueEvidenceSchemaMigration();
    console.warn('Requeued a legacy SQL migration event with serialized concurrency.', {
      jobId,
      originalJobId: event?.jobId,
    });
    return;
  }

  return runMigrationsWithRetry(event);
}
