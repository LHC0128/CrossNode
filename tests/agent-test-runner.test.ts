import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { build } from 'esbuild';

const compiled = await build({
  entryPoints: ['packages/agent-host/src/agent-test-runner.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  banner: {
    js: 'import {createRequire as crossnodeTestCreateRequire} from "node:module";const require=crossnodeTestCreateRequire(import.meta.url);',
  },
  write: false,
});
async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agent-call-test-'));
  const runner = path.join(directory, 'runner.mjs');
  await fs.writeFile(runner, compiled.outputFiles[0].contents);
  t.after(async () => {
    assert.equal(await fs.realpath(directory), path.resolve(directory));
    assert.equal(path.dirname(directory), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('crossnode-agent-call-test-'));
    await fs.rm(directory, { recursive: true });
  });
  return { directory, runner };
}
async function run(
  t: TestContext,
  mode: string,
  provider: 'claude' | 'codex' | 'dsh' = 'claude',
  timeout = 5000,
) {
  const f = await fixture(t);
  const nonce = randomBytes(32).toString('hex');
  const input = path.join(f.directory, 'input.json');
  await fs.writeFile(
    input,
    JSON.stringify({
      profile: {
        id: 'test-agent',
        name: 'Synthetic only',
        provider,
        node_id: 'local',
        executable: process.execPath,
        executable_args: [path.resolve('tests/fixtures/agent-call-test-' + provider + '.mjs')],
        environment_keys: ['AGENT_TEST_FIXTURE_MODE'],
        ...(provider === 'dsh'
          ? {
              model: 'fixture-model',
              dsh: {
                home: path.join(f.directory, 'dsh-home'),
                profile: 'crossnode',
                provider: 'deepseek-official',
              },
            }
          : {}),
      },
      nonce,
      timeout_ms: timeout,
      monitor_stdin: false,
    }),
  );
  let stdout = '',
    stderr = '';
  const child = spawn(process.execPath, [f.runner, input], {
    cwd: f.directory,
    windowsHide: true,
    env: { ...process.env, AGENT_TEST_FIXTURE_MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  const timer = setTimeout(() => child.kill(), 15000);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  clearTimeout(timer);
  const frames = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const result = frames.filter((frame) => frame.kind === 'agent_test.result');
  assert.equal(result.length, 1);
  assert.equal(stdout.includes(nonce), false, 'Raw nonce/response must not leave the runner');
  assert.equal(stdout.includes('PRIVATE'), false);
  assert.equal(stderr, '');
  return { ...f, nonce, frames, result: result[0] };
}
test('Agent test runner verifies one bounded Claude response and never emits raw provider output', async (t) => {
  const f = await run(t, 'success');
  assert.equal(f.result.status, 'succeeded');
  assert.equal(f.result.model_call_attempted, true);
  assert.equal(f.result.model_response_verified, true);
  assert.equal(f.result.tool_calls, 0);
  assert.equal(
    f.result.response_sha256,
    'sha256:' + createHash('sha256').update(f.nonce).digest('hex'),
  );
  assert.equal(f.result.settings_overrides.max_turns_enforced, true);
  assert.deepEqual(
    f.frames.map((x) => x.kind),
    ['agent_test.stage', 'agent_test.stage', 'agent_test.result'],
  );
});
test('Claude echo-only, mismatched, incomplete, malformed and nonzero runs never become verified model calls', async (t) => {
  for (const mode of ['echo', 'wrong', 'partial', 'malformed', 'nonzero']) {
    const f = await run(t, mode);
    assert.equal(f.result.status, 'failed', mode);
    assert.equal(f.result.model_response_verified, false, mode);
    if (mode === 'nonzero') assert.equal(f.result.exit_code, 7);
  }
});
test('Empty or whitespace Claude final results preserve a valid assistant response', async (t) => {
  for (const mode of ['empty_result', 'whitespace_result']) {
    const f = await run(t, mode);
    assert.equal(f.result.status, 'succeeded', mode);
    assert.equal(f.result.model_response_verified, true, mode);
    assert.deepEqual(f.result.response_diagnostics, {
      source: 'assistant',
      characters: f.nonce.length,
      empty: false,
      nonce_present: true,
      exact_match: true,
      match_format: 'exact',
      normal_finish: true,
      sha256: 'sha256:' + createHash('sha256').update(f.nonce).digest('hex'),
    });
  }
});
test('Empty Claude output is classified separately from a nonmatching response', async (t) => {
  const f = await run(t, 'empty_response');
  assert.equal(f.result.status, 'failed');
  assert.equal(f.result.reason, 'RESPONSE_EMPTY');
  assert.equal(f.result.model_response_verified, false);
  assert.deepEqual(f.result.response_diagnostics, {
    source: 'none',
    characters: 0,
    empty: true,
    nonce_present: false,
    exact_match: false,
    match_format: 'empty',
    normal_finish: true,
    sha256: null,
  });
});
test('A single labeled, quoted or fenced nonce verifies without disclosing response text', async (t) => {
  for (const [mode, format, wrap] of [
    ['wrapped_response', 'code_fence', (nonce: string) => '```text\n' + nonce + '\n```'],
    ['labeled_response', 'labeled', (nonce: string) => 'CROSSNODE_CONNECTION_TEST_NONCE=' + nonce],
    ['quoted_response', 'quoted', (nonce: string) => '"' + nonce + '"'],
    ['single_quoted_response', 'quoted', (nonce: string) => "'" + nonce + "'"],
  ] as const) {
    const f = await run(t, mode);
    assert.equal(f.result.status, 'succeeded', mode);
    assert.equal(f.result.reason, null, mode);
    assert.equal(f.result.model_response_verified, true, mode);
    assert.equal(
      f.result.response_sha256,
      'sha256:' + createHash('sha256').update(f.nonce).digest('hex'),
      mode,
    );
    assert.deepEqual(f.result.response_diagnostics, {
      source: 'result',
      characters: wrap(f.nonce).length,
      empty: false,
      nonce_present: true,
      exact_match: false,
      match_format: format,
      normal_finish: true,
      sha256: 'sha256:' + createHash('sha256').update(wrap(f.nonce)).digest('hex'),
    });
  }
});
test('Extra explanations, repeated values and the wrong labeled nonce remain unverified', async (t) => {
  for (const mode of ['explained_response', 'multiple_response', 'wrong_labeled_response']) {
    const f = await run(t, mode);
    assert.equal(f.result.status, 'failed', mode);
    assert.equal(f.result.reason, 'RESPONSE_MISMATCH', mode);
    assert.equal(f.result.model_response_verified, false, mode);
    assert.equal(f.result.response_diagnostics.match_format, 'unmatched', mode);
    assert.equal(f.result.response_diagnostics.exact_match, false, mode);
  }
});
test('A conflicting nonempty final result remains authoritative over a matching assistant response', async (t) => {
  const conflict = await run(t, 'wrong_result');
  assert.equal(conflict.result.status, 'failed');
  assert.equal(conflict.result.reason, 'RESPONSE_MISMATCH');
  assert.equal(conflict.result.model_response_verified, false);
  assert.equal(conflict.result.response_diagnostics.source, 'result');
  assert.equal(conflict.result.response_diagnostics.nonce_present, false);
  assert.equal(conflict.result.response_diagnostics.exact_match, false);
  assert.equal(conflict.result.response_diagnostics.match_format, 'unmatched');
  assert.equal(
    conflict.result.response_diagnostics.sha256,
    'sha256:' + createHash('sha256').update('not-the-requested-token').digest('hex'),
  );
});
test('Known CLI failures become fixed safe categories and unknown diagnostics do not guess authentication', async (t) => {
  for (const [mode, reason] of [
    ['auth_error', 'AUTHENTICATION_REQUIRED'],
    ['rate_error', 'RATE_LIMITED'],
    ['model_error', 'MODEL_UNAVAILABLE'],
    ['network_error', 'NETWORK_UNAVAILABLE'],
    ['args_error', 'CLI_ARGUMENTS_UNSUPPORTED'],
    ['unknown_error', 'AGENT_PROCESS_FAILED'],
  ]) {
    const f = await run(t, mode);
    assert.equal(f.result.status, 'failed', mode);
    assert.equal(f.result.reason, reason, mode);
    assert.equal(f.result.model_response_verified, false, mode);
    assert.equal(f.result.response_sha256, null, 'An error body is not an assistant response');
  }
  const success = await run(t, 'success_stderr401');
  assert.equal(success.result.status, 'succeeded');
  assert.equal(success.result.reason, null);
  const codex = await run(t, 'auth_error', 'codex');
  assert.equal(codex.result.model_response_verified, false);
  assert.equal(codex.result.reason, 'AUTHENTICATION_REQUIRED');
});
test('Agent tool attempts fail closed and an interrupted attempted call stays unknown', async (t) => {
  const tools = await run(t, 'tools');
  assert.notEqual(tools.result.status, 'succeeded');
  assert.equal(tools.result.model_response_verified, false);
  assert.ok(tools.result.tool_calls > 0);
  assert.equal(tools.result.reason, 'TEST_TOOLS_DISABLED');
  const hang = await run(t, 'hang', 'claude', 1000);
  assert.equal(hang.result.status, 'unknown');
  assert.equal(hang.result.model_call_attempted, true);
  assert.equal(hang.result.model_response_verified, false);
  assert.equal(hang.result.reason, 'TEST_TIMEOUT');
});
test('The existing Codex adapter completes a nonce turn with a disabled bridge and no project grant', async (t) => {
  const f = await run(t, 'success', 'codex');
  assert.equal(f.result.status, 'succeeded');
  assert.equal(f.result.model_response_verified, true);
  assert.equal(f.result.tool_calls, 0);
  assert.equal(
    f.result.response_sha256,
    'sha256:' + createHash('sha256').update(f.nonce).digest('hex'),
  );
});
test('The existing guarded DSH adapter completes its receipted nonce turn without a production Host', async (t) => {
  const f = await run(t, 'success', 'dsh');
  assert.equal(f.result.status, 'succeeded');
  assert.equal(f.result.model_response_verified, true);
  assert.equal(f.result.tool_calls, 0);
  assert.equal(f.result.settings_overrides.max_turns_enforced, false);
  assert.equal(
    f.result.response_sha256,
    'sha256:' + createHash('sha256').update(f.nonce).digest('hex'),
  );
});
test('The dedicated MCP advertises only its denied test tool and records attempts without executing them', async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.directory, 'agent-test-tools.log');
  await fs.writeFile(marker, '');
  const child = spawn(process.execPath, [f.runner, '--deny-tools'], {
    cwd: f.directory,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  child.stdin.end(
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'workspace_info', arguments: { path: 'never-open' } },
      },
    ]
      .map((v) => JSON.stringify(v))
      .join('\n') + '\n',
  );
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  assert.equal(stderr, '');
  const frames = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    frames[1].result.tools.map((tool: any) => tool.name),
    ['workspace_info'],
  );
  assert.equal(frames[2].result.isError, true);
  assert.equal(JSON.parse(frames[2].result.content[0].text).error.code, 'TEST_TOOLS_DISABLED');
  assert.equal(await fs.readFile(marker, 'utf8'), '1\n');
});

test('Closing the owned control pipe cancels an unlimited attempted call without verifying or retrying it', async (t) => {
  const f = await fixture(t);
  const input = path.join(f.directory, 'input.json');
  await fs.writeFile(
    input,
    JSON.stringify({
      profile: {
        id: 'test-agent',
        name: 'Synthetic',
        provider: 'claude',
        node_id: 'local',
        executable: process.execPath,
        executable_args: [path.resolve('tests/fixtures/agent-call-test-claude.mjs')],
        environment_keys: ['AGENT_TEST_FIXTURE_MODE'],
      },
      nonce: randomBytes(32).toString('hex'),
      timeout_ms: null,
      monitor_stdin: true,
    }),
  );
  const child = spawn(process.execPath, [f.runner, input], {
    cwd: f.directory,
    windowsHide: true,
    env: { ...process.env, AGENT_TEST_FIXTURE_MODE: 'hang' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '',
    sent = false;
  child.stdout.on('data', (b) => {
    stdout += b;
    if (!sent && stdout.includes('"stage":"calling"')) {
      sent = true;
      child.stdin.end();
    }
  });
  child.stderr.on('data', (b) => (stderr += b));
  const timer = setTimeout(() => child.kill(), 15000);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  clearTimeout(timer);
  assert.equal(stderr, '');
  const result = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((f) => f.kind === 'agent_test.result');
  assert.equal(sent, true);
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'TEST_CANCELLED');
  assert.equal(result.model_response_verified, false);
});

test('Qoder fails closed with no model attempt and no test-side files', async (t) => {
  const f = await fixture(t);
  const input = path.join(f.directory, 'input.json');
  await fs.writeFile(
    input,
    JSON.stringify({
      profile: {
        id: 'test-agent',
        name: 'Synthetic',
        provider: 'qoder',
        node_id: 'local',
        executable: process.execPath,
        executable_args: [path.resolve('tests/fixtures/agent-call-test-claude.mjs')],
        environment_keys: ['AGENT_TEST_FIXTURE_MODE'],
      },
      nonce: randomBytes(32).toString('hex'),
      timeout_ms: 5000,
      monitor_stdin: false,
    }),
  );
  let stdout = '',
    stderr = '';
  const child = spawn(process.execPath, [f.runner, input], {
    cwd: f.directory,
    windowsHide: true,
    env: { ...process.env, AGENT_TEST_FIXTURE_MODE: 'success' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  const timer = setTimeout(() => child.kill(), 15000);
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  clearTimeout(timer);
  assert.equal(stderr, '');
  const frames = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    frames.map((frame) => frame.kind),
    ['agent_test.stage', 'agent_test.result'],
  );
  const result = frames.at(-1)!;
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'INVALID_CONFIG');
  assert.equal(result.model_call_attempted, false);
  assert.equal(result.model_response_verified, false);
  assert.equal(result.exit_code, null);
  assert.equal(result.tool_calls, 0);
  assert.equal(result.response_sha256, null);
  // No marker, MCP config or child process: the runner stopped before any side effect.
  assert.deepEqual((await fs.readdir(f.directory)).sort(), ['input.json', 'runner.mjs']);
});

test('Unpinned native Codex configuration is rejected before any model attempt', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.directory, 'codex-home');
  await fs.mkdir(home);
  const input = path.join(f.directory, 'input.json');
  await fs.writeFile(
    input,
    JSON.stringify({
      profile: {
        id: 'test-agent',
        name: 'Synthetic',
        provider: 'codex',
        node_id: 'local',
        executable: process.execPath,
        executable_args: [path.resolve('tests/fixtures/agent-call-test-codex.mjs')],
        native_config: { kind: 'codex', home },
      },
      nonce: randomBytes(32).toString('hex'),
      timeout_ms: 5000,
      monitor_stdin: false,
    }),
  );
  let stdout = '',
    stderr = '';
  const child = spawn(process.execPath, [f.runner, input], {
    cwd: f.directory,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  assert.equal(stderr, '');
  const result = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((f) => f.kind === 'agent_test.result');
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'NATIVE_CONFIG_UNPINNED');
  assert.equal(result.model_call_attempted, false);
  assert.equal(result.model_response_verified, false);
});
