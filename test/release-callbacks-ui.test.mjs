import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertCompletionMutationSucceeded,
  getCompletionControlState,
} from '../src/frontend/release-callbacks/completion-attestation-ui.mjs';

const controls = (overrides = {}) => getCompletionControlState({
  confirmed: true,
  status: 'missing',
  canManage: true,
  permissionStatus: 'allowed',
  ...overrides,
});

test('confirmed fix with no attestation shows approval controls to a project admin', () => {
  const state = controls();

  assert.equal(state.showSection, true);
  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, false);
  assert.equal(state.unavailableReason, null);
});

test('unconfirmed fix does not show completion controls', () => {
  const state = controls({ confirmed: false });

  assert.equal(state.showSection, false);
  assert.equal(state.showControls, false);
  assert.equal(state.showRevoke, false);
  assert.match(state.unavailableReason, /Confirm this linked engineering issue/);
});

test('project admin can manage an active attestation and revoke it', () => {
  const state = controls({ status: 'active' });

  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, true);
});

test('non-admin sees why completion controls are unavailable', () => {
  const state = controls({
    canManage: false,
    permissionStatus: 'denied',
  });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /Project administrator permission is required/);
});

test('unverifiable permission does not expose completion controls', () => {
  const state = controls({
    canManage: false,
    permissionStatus: 'unavailable',
  });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /could not be verified/);
});

test('unverifiable attestation state disables controls for an administrator', () => {
  const state = controls({ status: 'unavailable' });

  assert.equal(state.showControls, false);
  assert.match(state.unavailableReason, /saved evidence state can be verified/);
});

test('stale attestation can be re-attested or revoked by an administrator', () => {
  const state = controls({ status: 'stale' });

  assert.equal(state.showControls, true);
  assert.equal(state.showRevoke, true);
});

test('failed resolver response is surfaced instead of treated as success', () => {
  assert.throws(
    () => assertCompletionMutationSucceeded({ error: 'SQL write failed' }, 'approve'),
    /SQL write failed/
  );
  assert.throws(
    () => assertCompletionMutationSucceeded({ ok: false }, 'revoke'),
    /Could not revoke completion evidence/
  );
  assert.doesNotThrow(() =>
    assertCompletionMutationSucceeded({ ok: true }, 'approve')
  );
});

test('issue panel uses the callbacks resource and resolver without the stale resource wiring', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const issuePanel = manifest.match(
    /  jira:issuePanel:\s*([\s\S]*?)\n  jira:projectPage:/
  )?.[1];

  assert.ok(issuePanel, 'jira:issuePanel module must exist');
  assert.match(issuePanel, /resource: release-callbacks\/entry/);
  assert.match(issuePanel, /function: callbacksfn/);
  assert.doesNotMatch(manifest, /resource: release-loop-panel\/entry/);
  assert.match(
    manifest,
    /path: src\/frontend\/release-callbacks\s+entry:\s+entry: release-callbacks\.jsx/
  );
  const callbacksFrontend = readFileSync(
    new URL('../src/frontend/release-callbacks/release-callbacks.jsx', import.meta.url),
    'utf8'
  );
  assert.match(callbacksFrontend, /invoke\('getIssueEvidence', \{ issueKey \}\)/);
  assert.match(callbacksFrontend, /setCustomerIssueDesignation/);
  assert.match(callbacksFrontend, /Engineering fix \(human-confirmed\)/);
  assert.match(callbacksFrontend, /Status unavailable:/);
  assert.doesNotMatch(callbacksFrontend, /invoke\('setCustomerIssueTypes'/);
  assert.match(callbacksFrontend, /Current issue evidence/);
});
