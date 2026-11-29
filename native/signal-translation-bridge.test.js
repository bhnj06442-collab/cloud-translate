'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const bridgePath = path.join(__dirname, 'signal-translation-bridge.ps1');
const bridgeSource = fs.readFileSync(bridgePath, 'utf8');
const MAX_TEXT_BYTES = 64 * 1024;
const ALLOWED_COMMANDS = [
  'inspect',
  'readCurrentComposer',
  'readVisibleMessages',
  'pasteDraft',
  'prepareSend',
  'sendDraft'
];

function encodeText(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function decodeTextBase64(value) {
  assert.match(value, /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
  const bytes = Buffer.from(value, 'base64');
  assert.ok(bytes.length <= MAX_TEXT_BYTES, 'text fields must be no larger than 64 KiB');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

class MockBridgeSession {
  constructor() {
    this.binding = { pid: 4120, hwnd: '140737488355328' };
    this.visible = true;
    this.foreground = true;
    this.composer = '';
    this.confirmations = new Map();
  }

  requireBinding(request) {
    assert.ok(Number.isInteger(request.pid) && request.pid > 0);
    assert.match(String(request.hwnd), /^\d+$/);
    assert.equal(request.pid, this.binding.pid);
    assert.equal(String(request.hwnd), this.binding.hwnd);
    assert.equal(this.visible, true);
    assert.equal(this.foreground, true);
  }

  pasteDraft(request) {
    this.requireBinding(request);
    this.composer = decodeTextBase64(request.textBase64);
    return { ok: true, operation: 'pasteDraft', verified: true, sent: false };
  }

  prepareSend(request) {
    this.requireBinding(request);
    const expected = decodeTextBase64(request.expectedTextBase64);
    assert.equal(this.composer, expected, 'prepareSend must bind confirmation to the current composer');
    const confirmationToken = 'mock-once-token';
    this.confirmations.set(confirmationToken, { hash: expected });
    return { ok: true, confirmationToken, userConfirmationRequired: true };
  }

  sendDraft(request) {
    this.requireBinding(request);
    assert.equal(request.userConfirmed, true, 'send requires explicit independent confirmation');
    const expected = decodeTextBase64(request.expectedTextBase64);
    const session = this.confirmations.get(request.confirmationToken);
    assert.ok(session, 'send requires a live prepareSend token');
    assert.equal(session.hash, expected, 'token must be bound to the exact expected draft');
    assert.equal(this.composer, expected, 'changed composer invalidates the pending send');
    this.confirmations.delete(request.confirmationToken);
    return { ok: true, operation: 'sendDraft', invoked: true, deliveryConfirmed: false };
  }
}

test('PowerShell bridge exposes only the fixed UIA commands', () => {
  const match = bridgeSource.match(/ValidateSet\(([^)]*)\)/s);
  assert.ok(match, 'bridge must declare a fixed ValidateSet');
  const declared = [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]);
  assert.deepEqual(declared, ALLOWED_COMMANDS);
  for (const command of ALLOWED_COMMANDS) assert.match(bridgeSource, new RegExp(`'${command}'`));
});

test('text protocol uses strict UTF-8 Base64 and a 64 KiB field cap', () => {
  assert.match(bridgeSource, /Decode-TextBase64/);
  assert.match(bridgeSource, /MaxTextBytes\s*=\s*64\s*\*\s*1024/);
  assert.match(bridgeSource, /strict UTF-8/);
  const text = '中文 Signal draft';
  assert.equal(decodeTextBase64(encodeText(text)), text);
  assert.throws(() => decodeTextBase64(encodeText('x'.repeat(MAX_TEXT_BYTES + 1))), /64 KiB/);
});

test('bridge is scoped to Signal PID/HWND and has foreground/window checks', () => {
  assert.match(bridgeSource, /GetWindowThreadProcessId/);
  assert.match(bridgeSource, /ProcessName -notmatch '\(\?i\)\^signal\$'/i);
  assert.match(bridgeSource, /UI Automation root PID does not match/i);
  assert.match(bridgeSource, /Require-Foreground/);
  assert.match(bridgeSource, /Test-ContextForegroundNow/);
  assert.match(bridgeSource, /window-not-foreground/);
  assert.match(bridgeSource, /IsWindowVisible/);
});

test('bridge does not implement global keyboard injection, remote debugging, or Signal CLI', () => {
  assert.doesNotMatch(bridgeSource, /\b(?:SendKeys|SendInput|keybd_event)\s*\(/i);
  assert.doesNotMatch(bridgeSource, /--remote-debugging-port/i);
  assert.doesNotMatch(bridgeSource, /(?:^|[\r\n])\s*(?:&\s*)?signal-cli(?:\s|$)/im);
  assert.match(bridgeSource, /ValuePattern\]::Pattern/);
  assert.match(bridgeSource, /InvokePattern\]::Pattern/);
});

test('mock transaction requires paste verification and independent prepare-confirm-send', () => {
  const session = new MockBridgeSession();
  const base = { pid: 4120, hwnd: '140737488355328' };
  const draft = 'Hello from Cloud Translate';
  const pasted = session.pasteDraft({ ...base, textBase64: encodeText(draft) });
  assert.deepEqual(pasted, { ok: true, operation: 'pasteDraft', verified: true, sent: false });

  const prepared = session.prepareSend({ ...base, expectedTextBase64: encodeText(draft) });
  assert.equal(prepared.userConfirmationRequired, true);
  assert.throws(() => session.sendDraft({ ...base, expectedTextBase64: encodeText(draft), confirmationToken: prepared.confirmationToken, userConfirmed: false }), /explicit independent confirmation/);

  const sent = session.sendDraft({ ...base, expectedTextBase64: encodeText(draft), confirmationToken: prepared.confirmationToken, userConfirmed: true });
  assert.equal(sent.invoked, true);
  assert.equal(sent.deliveryConfirmed, false);
  assert.throws(() => session.sendDraft({ ...base, expectedTextBase64: encodeText(draft), confirmationToken: prepared.confirmationToken, userConfirmed: true }), /live prepareSend token/);
});

test('mock transaction invalidates confirmation when composer changes', () => {
  const session = new MockBridgeSession();
  const base = { pid: 4120, hwnd: '140737488355328' };
  session.pasteDraft({ ...base, textBase64: encodeText('first') });
  const prepared = session.prepareSend({ ...base, expectedTextBase64: encodeText('first') });
  session.composer = 'changed by user';
  assert.throws(() => session.sendDraft({ ...base, expectedTextBase64: encodeText('first'), confirmationToken: prepared.confirmationToken, userConfirmed: true }), /changed composer/);
});
