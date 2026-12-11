import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  findQoderSessionTranscript,
  newQoderSessionCursor,
  qoderHomeDirectory,
  readQoderSession,
} from '../packages/agent-host/src/qoder-session-store.ts';
import { QoderDashboardCollector } from '../packages/agent-host/src/dashboard-qoder.ts';
import type { DashboardUpdate } from '../packages/contracts/src/dashboard.ts';

const SESSION = 'a1bdfa9b-b4c8-4649-b481-1fb4c5ed055b';

const user = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', uuid: `u-${text.length}-${Math.random()}`, message: { role: 'user', content: text }, ...extra });
const assistant = (usage: Record<string, unknown>, uuid = `a-${Math.random()}`) =>
  JSON.stringify({ type: 'assistant', uuid, message: { role: 'assistant', content: [], usage } });

async function home(t: TestContext, lines: string[] = []) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-qoder-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'C--probe-cwd');
  await fs.mkdir(project, { recursive: true });
  const file = path.join(project, `${SESSION}.jsonl`);
  if (lines.length) await fs.writeFile(file, lines.join('\n') + '\n');
  return { root, file, env: { QODER_CONFIG_DIR: root } as NodeJS.ProcessEnv };
}

test('the transcript is found under the configured root and its title is the newest human message', async t => {
  const h = await home(t, [
    user('first question'),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'tool output' }] }] } }),
    user('[SYSTEM NOTIFICATION - NOT USER INPUT]\nautomated'),
    user('ignored meta', { isMeta: true }),
    assistant({ context_usage_ratio: 0.1, credits: 0.25, request_id: 'r1' }),
    user('second question'),
    assistant({ context_usage_ratio: 0.42, credits: 0.5, request_id: 'r2' }),
  ]);
  assert.equal(qoderHomeDirectory(h.env), h.root);
  assert.equal(await findQoderSessionTranscript(SESSION, h.env), h.file);
  const reading = await readQoderSession({ nativeSessionId: SESSION, env: h.env, cursor: newQoderSessionCursor() });
  assert.deepEqual(reading, { context_usage_ratio: 0.42, credits: 0.75, title: 'second question' });
});

test('a repeated request is counted once and an appended turn is read incrementally', async t => {
  const h = await home(t, [
    user('hello'),
    assistant({ context_usage_ratio: 0.2, credits: 1, request_id: 'r1' }),
    assistant({ context_usage_ratio: 0.2, credits: 1, request_id: 'r1' }),
  ]);
  const cursor = newQoderSessionCursor();
  const first = await readQoderSession({ nativeSessionId: SESSION, env: h.env, cursor });
  assert.deepEqual(first, { context_usage_ratio: 0.2, credits: 1, title: 'hello' });
  await fs.appendFile(h.file, [user('next turn'), assistant({ context_usage_ratio: 0.5, credits: 2, request_id: 'r2' })].join('\n') + '\n');
  const second = await readQoderSession({ nativeSessionId: SESSION, env: h.env, cursor });
  assert.deepEqual(second, { context_usage_ratio: 0.5, credits: 3, title: 'next turn' });
});

test('a truncated transcript resets the cursor instead of reading past the end', async t => {
  const h = await home(t, [user('hello'), assistant({ context_usage_ratio: 0.3, credits: 5, request_id: 'r1' })]);
  const cursor = newQoderSessionCursor();
  await readQoderSession({ nativeSessionId: SESSION, env: h.env, cursor });
  await fs.writeFile(h.file, user('replacement') + '\n');
  const reading = await readQoderSession({ nativeSessionId: SESSION, env: h.env, cursor });
  assert.deepEqual(reading, { context_usage_ratio: null, credits: null, title: 'replacement' });
});

test('an unknown session, a hostile id and an aborted read never touch the filesystem', async t => {
  const h = await home(t, [user('hello')]);
  assert.equal(await readQoderSession({ nativeSessionId: 'missing-session', env: h.env, cursor: newQoderSessionCursor() }), null);
  assert.equal(await findQoderSessionTranscript('../../etc/passwd', h.env), null);
  const controller = new AbortController();
  controller.abort();
  assert.equal(await readQoderSession({ nativeSessionId: SESSION, env: h.env, signal: controller.signal, cursor: newQoderSessionCursor() }), null);
});

test('the collector publishes only the context ratio and the credits window', async t => {
  const updates: DashboardUpdate[] = [];
  const collector = new QoderDashboardCollector({
    emit: update => updates.push(update),
    sessionId: () => SESSION,
    model: () => 'mmodel_latest',
  });
  collector.publish(null);
  collector.publish({ context_usage_ratio: null, credits: null, title: 'x' });
  assert.equal(updates.length, 0);
  collector.publish({ context_usage_ratio: 0.01869, credits: 0.2891945664, title: 'hi' });
  assert.equal(updates.length, 1);
  const [update] = updates;
  assert.equal(update.provider, 'qoder');
  assert.equal(update.native_session_id, SESSION);
  assert.equal(update.model, 'mmodel_latest');
  assert.deepEqual(update.context, { used_tokens: null, window_tokens: null, used_percent: 1.87, quality: 'reported' });
  assert.deepEqual(update.quota, { status: 'available', windows: [{ id: 'session_credits', unit: 'credits', used: 0.2891945664 }] });
  assert.equal(update.speed, undefined);
  assert.equal(update.usage, undefined);
});
