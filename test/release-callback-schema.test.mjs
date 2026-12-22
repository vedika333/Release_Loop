import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import { migrationRunner, sql } from '@forge/sql';

const queuePushes = [];

class Queue {
  constructor(options) {
    this.options = options;
  }

  async push(event) {
    const jobId = `migration-job-${queuePushes.length + 1}`;
    queuePushes.push({ queueKey: this.options.key, event, jobId });
    return { jobId };
  }
}

mock.module('@forge/events', { exports: { Queue } });

const { enqueueEvidenceSchemaMigration, runEvidenceSchemaMigration } = await import(
  '../src/release-evidence-schema.js'
);

const enqueuedMigrations = migrationRunner.getEnqueued();
const migrationNames = [
  'v1-create-release-loop-evidence-state',
  'v2-create-release-loop-callbacks',
  'v3-add-callback-workflow-fields',
];
const workflowColumnDefinitions = [
  { name: 'draft_content', type: 'text' },
  { name: 'approved_draft_revision', type: 'int' },
  { name: 'approved_evidence_fingerprint', type: 'char(64)' },
  { name: 'approved_draft_fingerprint', type: 'char(64)' },
  { name: 'approval_actor', type: 'varchar(255)' },
  { name: 'approval_at_ms', type: 'bigint' },
];
const migrationEvent = {
  body: {},
  concurrency: { key: 'release-loop-sql-migrations', limit: 1 },
  jobId: 'serialized-migration-job',
};

function installFakeDatabase(t, initialState = {}) {
  const originalExecuteDdl = sql.executeDDL;
  const originalPrepare = sql.prepare;
  const executeDdlWasOwnProperty = Object.hasOwn(sql, 'executeDDL');
  const prepareWasOwnProperty = Object.hasOwn(sql, 'prepare');
  const state = {
    evidenceTable: initialState.evidenceTable ?? false,
    callbackTable: initialState.callbackTable ?? false,
    evidenceRows: structuredClone(initialState.evidenceRows ?? []),
    workflowColumns: new Map(
      Object.entries(initialState.workflowColumns ?? {}).map(([name, value]) => [
        name,
        { type: value.type, nullable: value.nullable ?? 'YES' },
      ])
    ),
    checkpoints: new Set(initialState.checkpoints ?? []),
    checkpointFailures: new Map(Object.entries(initialState.checkpointFailures ?? {})),
    partialDdlFailures: initialState.partialDdlFailures ?? 0,
    failInfoSchemaAlways: initialState.failInfoSchemaAlways ?? false,
    infoSchemaReads: 0,
    executedDdl: [],
  };

  t.after(() => {
    if (executeDdlWasOwnProperty) {
      sql.executeDDL = originalExecuteDdl;
    } else {
      delete sql.executeDDL;
    }
    if (prepareWasOwnProperty) {
      sql.prepare = originalPrepare;
    } else {
      delete sql.prepare;
    }
  });

  sql.executeDDL = async (statement) => {
    const normalized = statement.replace(/\s+/g, ' ').trim();
    state.executedDdl.push(normalized);

    if (/^CREATE TABLE IF NOT EXISTS __migrations\b/i.test(normalized)) {
      return { rows: [] };
    }
    if (/^SELECT id, name, migratedAt FROM __migrations\b/i.test(normalized)) {
      return {
        rows: [...state.checkpoints].map((name, index) => ({
          id: index + 1,
          name,
          migratedAt: '2026-01-01T00:00:00.000Z',
        })),
      };
    }
    if (/^CREATE TABLE IF NOT EXISTS release_loop_evidence_state\b/i.test(normalized)) {
      state.evidenceTable = true;
      return { rows: [] };
    }
    if (/^CREATE TABLE IF NOT EXISTS release_loop_callbacks\b/i.test(normalized)) {
      state.callbackTable = true;
      return { rows: [] };
    }
    if (/^ALTER TABLE release_loop_callbacks\b/i.test(normalized)) {
      if (!state.callbackTable) {
        throw new Error('Callback table does not exist.');
      }

      const additions = [
        ...normalized.matchAll(
          /\bADD COLUMN\s+([a-z_]+)\s+(TEXT|INT|CHAR\(64\)|VARCHAR\(255\)|BIGINT)\s+NULL\b/gi
        ),
      ];
      if (additions.length === 0) {
        throw new Error('No callback workflow columns were requested.');
      }

      const countToApply = state.partialDdlFailures > 0
        ? Math.min(2, additions.length)
        : additions.length;
      for (const [, name, type] of additions.slice(0, countToApply)) {
        if (state.workflowColumns.has(name)) {
          throw new Error(`Duplicate column ${name}.`);
        }
        state.workflowColumns.set(name, { type: type.toLowerCase(), nullable: 'YES' });
      }

      if (state.partialDdlFailures > 0) {
        state.partialDdlFailures -= 1;
        throw new Error('Injected partial ALTER failure.');
      }
      return { rows: [] };
    }

    throw new Error(`Unexpected DDL statement: ${normalized}`);
  };

  sql.prepare = (query) => {
    let params = [];
    return {
      bindParams(...values) {
        params = values;
        return this;
      },
      async execute() {
        if (/INFORMATION_SCHEMA\.COLUMNS/i.test(query)) {
          state.infoSchemaReads += 1;
          if (state.failInfoSchemaAlways) {
            throw new Error('Injected schema inspection failure.');
          }
          assert.match(query, /TABLE_SCHEMA\s*=\s*DATABASE\(\)/i);
          assert.equal(params[0], 'release_loop_callbacks');
          return {
            rows: [...state.workflowColumns].map(([column_name, value]) => ({
              column_name,
              column_type: value.type,
              is_nullable: value.nullable,
            })),
          };
        }

        if (/INSERT INTO __migrations/i.test(query)) {
          const [name] = params;
          const failuresRemaining = Number(state.checkpointFailures.get(name) ?? 0);
          if (failuresRemaining > 0) {
            state.checkpointFailures.set(name, failuresRemaining - 1);
            throw new Error('Injected migration checkpoint failure.');
          }
          state.checkpoints.add(name);
          return { rows: [], affectedRows: 1 };
        }

        throw new Error(`Unexpected prepared SQL statement: ${query}`);
      },
    };
  };

  return state;
}

function enableFastRetries(t) {
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    callback();
    return 0;
  });
}

test('preserves the installed SDK migration names, order, and v1 SQL', () => {
  assert.equal(migrationRunner.getEnqueued(), enqueuedMigrations);
  assert.deepEqual(enqueuedMigrations.map(({ name }) => name), migrationNames);

  const v1Sql = enqueuedMigrations[0].statement.replace(/\s+/g, ' ').trim();
  assert.match(v1Sql, /^CREATE TABLE IF NOT EXISTS release_loop_evidence_state /);
  assert.match(enqueuedMigrations[1].statement, /CREATE TABLE IF NOT EXISTS release_loop_callbacks/);
  assert.doesNotMatch(enqueuedMigrations[1].statement, /\b(?:ALTER|DROP|DELETE)\b/i);
  assert.match(enqueuedMigrations[2].statement, /^ALTER TABLE release_loop_callbacks/);
  assert.doesNotMatch(enqueuedMigrations[2].statement, /ADD COLUMN IF NOT EXISTS/i);
});

test('creates the fresh schema in order and records migration checkpoints', async (t) => {
  const state = installFakeDatabase(t);

  await runEvidenceSchemaMigration(migrationEvent);

  assert.equal(state.evidenceTable, true);
  assert.equal(state.callbackTable, true);
  assert.deepEqual([...state.workflowColumns.keys()], workflowColumnDefinitions.map(({ name }) => name));
  assert.deepEqual([...state.checkpoints], migrationNames);
  assert.ok(state.executedDdl.findIndex((query) => query.includes('release_loop_evidence_state'))
    < state.executedDdl.findIndex((query) => query.includes('release_loop_callbacks')));
});

test('adds only missing v3 columns when the callback schema is partially present', async (t) => {
  const existingColumns = {
    draft_content: { type: 'text' },
    approved_draft_revision: { type: 'int' },
  };
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    callbackTable: true,
    checkpoints: migrationNames.slice(0, 2),
    workflowColumns: existingColumns,
  });

  await runEvidenceSchemaMigration(migrationEvent);

  assert.deepEqual([...state.workflowColumns.keys()], workflowColumnDefinitions.map(({ name }) => name));
  const alter = state.executedDdl.find((query) => query.startsWith('ALTER TABLE release_loop_callbacks'));
  assert.ok(alter);
  assert.doesNotMatch(alter, /ADD COLUMN draft_content\b/);
  assert.doesNotMatch(alter, /ADD COLUMN approved_draft_revision\b/);
  assert.equal(state.checkpoints.has(migrationNames[2]), true);
});

test('recovers after partial v3 DDL by inspecting columns before retrying', async (t) => {
  enableFastRetries(t);
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    callbackTable: true,
    checkpoints: migrationNames.slice(0, 2),
    partialDdlFailures: 1,
  });

  await runEvidenceSchemaMigration(migrationEvent);

  const alterStatements = state.executedDdl.filter((query) =>
    query.startsWith('ALTER TABLE release_loop_callbacks')
  );
  assert.equal(alterStatements.length, 2);
  assert.equal((alterStatements[0].match(/ADD COLUMN/g) ?? []).length, 6);
  assert.equal((alterStatements[1].match(/ADD COLUMN/g) ?? []).length, 4);
  assert.deepEqual([...state.workflowColumns.keys()], workflowColumnDefinitions.map(({ name }) => name));
  assert.equal(state.checkpoints.has(migrationNames[2]), true);
});

test('recovers when v3 DDL succeeds but its checkpoint insert fails', async (t) => {
  enableFastRetries(t);
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    callbackTable: true,
    checkpoints: migrationNames.slice(0, 2),
    checkpointFailures: { [migrationNames[2]]: 1 },
  });

  await runEvidenceSchemaMigration(migrationEvent);

  const alterStatements = state.executedDdl.filter((query) =>
    query.startsWith('ALTER TABLE release_loop_callbacks')
  );
  assert.equal(alterStatements.length, 1);
  assert.deepEqual([...state.workflowColumns.keys()], workflowColumnDefinitions.map(({ name }) => name));
  assert.equal(state.checkpoints.has(migrationNames[2]), true);
  assert.ok(state.executedDdl.some((query) =>
    query.startsWith('CREATE TABLE IF NOT EXISTS release_loop_callbacks')
  ));
});

test('duplicate migration events are safe after the first run completes', async (t) => {
  const state = installFakeDatabase(t);

  await runEvidenceSchemaMigration(migrationEvent);
  const workflowColumnsAfterFirstRun = [...state.workflowColumns.entries()];
  const ddlCountAfterFirstRun = state.executedDdl.length;

  const result = await runEvidenceSchemaMigration(migrationEvent);

  assert.deepEqual(result, []);
  assert.deepEqual([...state.workflowColumns.entries()], workflowColumnsAfterFirstRun);
  assert.ok(state.executedDdl.length > ddlCountAfterFirstRun);
  assert.deepEqual([...state.checkpoints], migrationNames);
});

test('all enqueue paths attach the same per-install concurrency limit and legacy jobs are requeued', async (t) => {
  const state = installFakeDatabase(t);
  queuePushes.length = 0;

  const jobId = await enqueueEvidenceSchemaMigration();
  assert.equal(jobId, queuePushes[0].jobId);
  assert.deepEqual(queuePushes[0].event, {
    body: {
      concurrencyKey: 'release-loop-sql-migrations',
      concurrencyLimit: 1,
    },
    concurrency: { key: 'release-loop-sql-migrations', limit: 1 },
  });

  await runEvidenceSchemaMigration({ body: {}, jobId: 'legacy-unkeyed-job' });

  assert.equal(queuePushes.length, 2);
  assert.deepEqual(queuePushes[1].event.concurrency, {
    key: 'release-loop-sql-migrations',
    limit: 1,
  });
  assert.equal(state.executedDdl.length, 0);
});

test('scheduled and installed/upgrade triggers route only through the existing enqueue function', async () => {
  const manifest = await readFile(new URL('../manifest.yml', import.meta.url), 'utf8');

  assert.match(manifest, /avi:forge:installed:app/);
  assert.match(manifest, /avi:forge:upgraded:app/);
  assert.match(
    manifest,
    /scheduledTrigger:\s+- key: release-loop-sql-migration-schedule\s+function: rl-sql-enqueue\s+interval: hour/
  );
  assert.match(manifest, /queue: rl-sql-migrations\s+function: rl-sql-migrate/);
});

test('leaves existing evidence table records unchanged while applying callback migrations', async (t) => {
  const evidenceRows = [
    { project_key: 'REL', customer_issue_id: 'REL-1', fix_issue_id: 'REL-2', state_version: 4 },
  ];
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    evidenceRows,
    checkpoints: [migrationNames[0]],
  });

  await runEvidenceSchemaMigration(migrationEvent);

  assert.deepEqual(state.evidenceRows, evidenceRows);
  assert.equal(state.evidenceTable, true);
  assert.equal(
    state.executedDdl.some((query) => query.includes('release_loop_evidence_state')),
    false
  );
});

test('propagates persistent SQL inspection failures after the bounded retry window', async (t) => {
  enableFastRetries(t);
  t.mock.method(Date, 'now', (() => {
    let now = -15_000;
    return () => {
      now += 15_000;
      return now;
    };
  })());
  const state = installFakeDatabase(t, { failInfoSchemaAlways: true });
  const errorLog = t.mock.method(console, 'warn', () => {});

  await assert.rejects(
    runEvidenceSchemaMigration(migrationEvent),
    /Injected schema inspection failure/
  );
  assert.ok(state.infoSchemaReads >= 2);
  assert.equal(
    state.executedDdl.some((query) => query.includes('release_loop_callbacks')),
    false
  );
  assert.ok(errorLog.mock.calls.length >= 2);
});

test('runs migrations when Forge consumer event omits event.concurrency and preserves body marker', async (t) => {
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    checkpoints: [migrationNames[0]],
  });
  queuePushes.length = 0;

  await enqueueEvidenceSchemaMigration();
  const pushedEvent = queuePushes[0].event;
  // Simulate Forge Async Events runtime delivering body without concurrency metadata.
  await runEvidenceSchemaMigration({
    body: pushedEvent.body,
    jobId: queuePushes[0].jobId,
    eventId: 'runtime-event-1',
    queueName: 'rl-sql-migrations',
  });

  assert.equal(queuePushes.length, 1);
  assert.equal(state.callbackTable, true);
  assert.deepEqual([...state.workflowColumns.keys()], workflowColumnDefinitions.map(({ name }) => name));
  assert.deepEqual([...state.checkpoints], migrationNames);
});

test('accepts TiDB/MySQL display-width COLUMN_TYPE values during partial v3 recovery', async (t) => {
  const state = installFakeDatabase(t, {
    evidenceTable: true,
    callbackTable: true,
    checkpoints: migrationNames.slice(0, 2),
    workflowColumns: {
      draft_content: { type: 'text' },
      approved_draft_revision: { type: 'int(11)' },
      approval_at_ms: { type: 'bigint(20)' },
    },
  });

  await runEvidenceSchemaMigration(migrationEvent);

  const alter = state.executedDdl.find((query) => query.startsWith('ALTER TABLE release_loop_callbacks'));
  assert.ok(alter);
  assert.doesNotMatch(alter, /ADD COLUMN draft_content\b/);
  assert.doesNotMatch(alter, /ADD COLUMN approved_draft_revision\b/);
  assert.doesNotMatch(alter, /ADD COLUMN approval_at_ms\b/);
  assert.match(alter, /ADD COLUMN approved_evidence_fingerprint\b/);
  assert.equal(state.checkpoints.has(migrationNames[2]), true);
});
