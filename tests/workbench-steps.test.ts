import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSteps, type StepEvent } from '../packages/workbench/src/lib-steps.ts';

test('host tool receipts settle native calls, including receipts persisted before the provider event', () => {
  const steps = buildSteps(
    'claude',
    [
      {
        sequence: 1,
        kind: 'host.tool_result',
        payload: {
          tool: 'commands_start',
          input: { idempotency_key: 'run-1' },
          result: { data: { id: 'op-1', status: 'running' } },
        },
      },
      {
        sequence: 2,
        kind: 'session.event',
        payload: {
          native: {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call-1',
                  name: 'commands_start',
                  input: { idempotency_key: 'run-1' },
                },
              ],
            },
          },
        },
      },
      {
        sequence: 3,
        kind: 'host.tool_result',
        payload: {
          tool: 'commands_status',
          input: { operation_id: 'op-1' },
          result: { data: { id: 'op-1', status: 'succeeded', exit_code: 0 } },
        },
      },
    ],
    true,
  );
  assert.equal(steps.length, 1);
  assert.equal(steps[0].status, 'ok');
  assert.equal(steps[0].operationId, 'op-1');
});

test('a host receipt cannot settle a different concurrent call when its identity is absent', () => {
  const steps = buildSteps(
    'claude',
    [
      {
        sequence: 1,
        kind: 'host.tool_result',
        payload: {
          tool: 'files_read',
          input: { paths: ['a.ts'] },
          result: { data: { status: 'succeeded' } },
        },
      },
      {
        sequence: 2,
        kind: 'session.event',
        payload: {
          native: {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: 'call-a', name: 'files_read', input: { paths: ['a.ts'] } },
              ],
            },
          },
        },
      },
      {
        sequence: 3,
        kind: 'session.event',
        payload: {
          native: {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: 'call-b', name: 'files_read', input: { paths: ['b.ts'] } },
              ],
            },
          },
        },
      },
    ],
    true,
  );
  assert.equal(steps.length, 2);
  assert.equal(steps[0].status, 'ok');
  // A call with no matching receipt retains the UI's incomplete state.
  assert.equal(steps[1].status, 'incomplete');
  assert.equal(steps[1].result, undefined);
});

test('host receipts use paths to distinguish out-of-order read completions and preserve real rejections', () => {
  const event = (sequence: number, path: string) => ({
    sequence,
    kind: 'session.event',
    payload: {
      native: {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'call-' + path,
              name: 'mcp__crossnode__files_read',
              input: { paths: [path], range: { start_line: 1, end_line: 3 } },
            },
          ],
        },
      },
    },
  });
  const steps = buildSteps(
    'claude',
    [
      event(1, 'a.ts'),
      event(2, 'b.ts'),
      {
        sequence: 3,
        kind: 'host.tool_result',
        payload: {
          tool: 'files_read',
          input: { paths: ['b.ts'] },
          result: { error: { code: 'SCOPE_DENIED', message: 'Denied' } },
        },
      },
      {
        sequence: 4,
        kind: 'host.tool_result',
        payload: {
          tool: 'files_read',
          input: { paths: ['a.ts'] },
          result: { data: {} },
        },
      },
    ],
    true,
  );
  assert.equal(steps[0].status, 'ok');
  assert.equal(steps[1].status, 'failed');
  assert.match(steps[1].detail!, /SCOPE_DENIED/);
});

function commandEvents() {
  const events: StepEvent[] = [];
  const emit = (event: unknown) => events.push({ sequence: events.length + 1, kind: 'native.event',
    payload: { native: { method: 'session.event', params: { event } } } });
  return { events,
    call(id: string, tool: string, args: unknown) {
      emit({ type: 'tool/call', data: { callId: id, name: 'mcp__crossnode__' + tool, arguments: JSON.stringify(args) } });
    },
    result(id: string, data: unknown, isError = false) {
      const raw = JSON.stringify({ execution_node_id: 'local', data });
      emit({ type: 'tool/result', data: { message: { toolCallId: id, isError,
        content: [{ type: 'text', text: isError ? 'Error: ' + raw : raw }] } } });
    },
  };
}

for (const exit of [0, 1]) test(`commands_exec promotes final status, exit ${exit} and complete output over its launch receipt`, () => {
  const f = commandEvents();
  f.call('start', 'commands_exec', { executable: 'pwsh.exe', args: ['-Command', 'tool'], idempotency_key: 'start' });
  f.result('start', { id: 'op-cmd', status: 'running' });
  f.call('status', 'commands_status', { operation_id: 'op-cmd' });
  const terminal = { id: 'op-cmd', status: exit ? 'failed' : 'succeeded',
    result: { exit_code: exit, stdout: 'first line\nlast line\n', stderr: exit ? 'actual failure\n' : '', error: null } };
  f.result('status', terminal);
  f.call('output', 'commands_output', { operation_id: 'op-cmd', stdout_offset: 11 });
  f.result('output', { operation_id: 'op-cmd', status: terminal.status, stdout: 'last line\n', stderr: '', next_stdout_offset: 21 });
  const [step, extra] = buildSteps('dsh', f.events, true);
  assert.equal(extra, undefined);
  assert.equal(step.kind, 'command');
  assert.equal(step.action, 'command_start');
  assert.equal(step.status, exit ? 'failed' : 'ok');
  assert.equal(step.detail, 'Exit code ' + exit);
  assert.deepEqual(JSON.parse(step.result as string).data, terminal);
  assert.equal(JSON.parse(step.initialResult as string).data.status, 'running');
  assert.match(step.output!, /first line\nlast line/);
  if (exit) assert.match(step.output!, /actual failure/);
});

test('late running receipts and polls never overwrite a terminal command result', () => {
  const f = commandEvents();
  f.call('start', 'commands_exec', { executable: 'pwsh.exe', idempotency_key: 'start' });
  f.result('start', { id: 'op-cmd', status: 'running' });
  f.call('status', 'commands_status', { operation_id: 'op-cmd' });
  const terminal = { id: 'op-cmd', status: 'failed', result: { exit_code: 7, stdout: 'done', stderr: 'real error' } };
  f.result('status', terminal);
  f.call('late-status', 'commands_status', { operation_id: 'op-cmd' });
  f.result('late-status', { id: 'op-cmd', status: 'running' });
  const [step] = buildSteps('dsh', f.events, true);
  assert.equal(step.status, 'failed');
  assert.equal(step.detail, 'Exit code 7');
  assert.deepEqual(JSON.parse(step.result as string).data, terminal);
  assert.match(step.output!, /real error/);

  const direct = commandEvents();
  direct.call('start', 'commands_exec', { executable: 'pwsh.exe', idempotency_key: 'start' });
  direct.events.push({ sequence: 2, kind: 'host.tool_result', payload: { tool: 'commands_exec',
    input: { idempotency_key: 'start' }, result: { data: terminal } } });
  direct.result('start', { id: 'op-cmd', status: 'running' });
  assert.deepEqual(buildSteps('dsh', direct.events, true)[0].result, { data: terminal });
  assert.equal(buildSteps('dsh', direct.events, true)[0].status, 'failed');
});

test('a failed output read stays visible without replacing a successful command result', () => {
  const f = commandEvents();
  f.call('start', 'commands_exec', { executable: 'pwsh.exe', idempotency_key: 'start' });
  f.result('start', { id: 'op-cmd', status: 'succeeded', result: { exit_code: 0, stdout: 'complete' } });
  f.call('output', 'commands_output', { operation_id: 'op-cmd' });
  f.result('output', { error: { code: 'SCOPE_DENIED', message: 'The output read was denied.' } }, true);
  const steps = buildSteps('dsh', f.events, true);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].status, 'ok');
  assert.equal(steps[0].detail, 'Exit code 0');
  assert.equal(steps[1].status, 'failed');
});

function claudeCalls() {
  const events: StepEvent[] = [];
  const native = (value: unknown) => events.push({ sequence: events.length + 1, kind: 'native.event', payload: { native: value } });
  return { events,
    call(id: string, name: string, input: unknown) {
      native({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__crossnode__' + name, input }] } });
    },
    result(id: string, content: unknown, is_error = false, structuredContent?: unknown) {
      native({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
        ...(structuredContent ? { tool_use_result: { structuredContent } } : {}) });
    },
    receipt(tool: string, input: unknown, result: unknown) {
      events.push({ sequence: events.length + 1, kind: 'host.tool_result', payload: { tool, input, result } });
    },
  };
}

const brokenOutput = '{"data":{"operation_id":"op-cmd","status":"failed","stdout":"' + 'x'.repeat(5000)
  + '\n\n... [6872 characters truncated] ...\n\n' + 'x'.repeat(5000) + '"}}';

test('Claude damaged output text uses its own Host receipt and counts one failed command', () => {
  const f = claudeCalls();
  f.call('start', 'commands_exec', { idempotency_key: 'start' });
  f.result('start', JSON.stringify({ data: { id: 'op-cmd', status: 'running' } }));
  f.call('status', 'commands_status', { operation_id: 'op-cmd' });
  f.result('status', JSON.stringify({ data: { id: 'op-cmd', status: 'failed', exit_code: 1 } }));
  for (const id of ['out1', 'out2']) {
    f.call(id, 'commands_output', { operation_id: 'op-cmd' });
    f.receipt('commands_output', { operation_id: 'op-cmd' }, { data: { operation_id: 'op-cmd', status: 'failed' } });
    f.result(id, brokenOutput, true);
  }
  const steps = buildSteps('claude', f.events, true);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].status, 'failed');
  assert.equal(steps[0].detail, 'Exit code 1');
});

test('an earlier successful log receipt cannot hide a subsequent rejected log read', () => {
  const f = claudeCalls();
  f.call('start', 'commands_exec', { idempotency_key: 'start' });
  f.result('start', JSON.stringify({ data: { id: 'op-cmd', status: 'failed', exit_code: 1 } }));
  f.call('out1', 'commands_output', { operation_id: 'op-cmd' });
  f.receipt('commands_output', { operation_id: 'op-cmd' }, { data: { operation_id: 'op-cmd', status: 'failed' } });
  f.result('out1', brokenOutput, true);
  f.call('out2', 'commands_output', { operation_id: 'op-cmd' });
  f.result('out2', JSON.stringify({ error: { code: 'SCOPE_DENIED', message: 'Denied' } }), true);
  const steps = buildSteps('claude', f.events, true);
  assert.equal(steps.length, 2);
  assert.match(steps[1].detail!, /SCOPE_DENIED/);
});

test('unconfirmed malformed tool results keep failure visible without exposing raw JSON', () => {
  const f = claudeCalls();
  f.call('out', 'commands_output', { operation_id: 'op-cmd' });
  f.result('out', brokenOutput, true);
  const [step] = buildSteps('claude', f.events, true);
  assert.equal(step.status, 'failed');
  assert.match(step.detail!, /could not be parsed/);
  assert.doesNotMatch(step.detail!, /operation_id/);
});

test('single Claude tool result prefers structured metadata over damaged text', () => {
  const f = claudeCalls();
  f.call('out', 'commands_output', { operation_id: 'op-cmd' });
  f.result('out', brokenOutput, false, { data: { operation_id: 'op-cmd', status: 'succeeded', stdout: 'done' } });
  const [step] = buildSteps('claude', f.events, true);
  assert.equal(step.status, 'ok');
  assert.equal(step.output, 'done');
});

test('ambiguous concurrent output receipts do not repair an arbitrary damaged call', () => {
  const f = claudeCalls();
  f.call('out1', 'commands_output', { operation_id: 'op-cmd', stdout_offset: 0 });
  f.call('out2', 'commands_output', { operation_id: 'op-cmd', stdout_offset: 100 });
  f.receipt('commands_output', { operation_id: 'op-cmd' }, { data: { operation_id: 'op-cmd', status: 'succeeded' } });
  f.result('out1', brokenOutput, true);
  f.result('out2', JSON.stringify({ error: { code: 'SCOPE_DENIED', message: 'Denied' } }), true);
  const steps = buildSteps('claude', f.events, true);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].status, 'failed');
  assert.match(steps[1].detail!, /SCOPE_DENIED/);
});

/** Raw ACP `session/update` frames exactly as `qoder-runtime.ts` forwards them. */
function qoderEvents() {
  const events: StepEvent[] = [];
  const frame = (update: Record<string, unknown>, replay = false) =>
    events.push({
      sequence: events.length + 1,
      kind: 'native.event',
      payload: {
        native: {
          jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'qoder-native', update },
          crossnode: { provider: 'qoder', replay },
        },
      },
    });
  return {
    events, frame,
    /** A bridge call Qoder reaches through its own `mcp_call` meta tool. */
    call(toolCallId: string, tool: string, args: Record<string, unknown> = {}, status = 'pending') {
      frame({ sessionUpdate: 'tool_call', toolCallId, status, kind: 'other', title: 'mcp_call',
        rawInput: { toolName: 'mcp__crossnode__' + tool, arguments: args }, _meta: { qoder: { toolName: 'mcp_call' } } });
    },
    update(toolCallId: string, value: Record<string, unknown>) {
      frame({ sessionUpdate: 'tool_call_update', toolCallId, ...value });
    },
    receipt(tool: string, input: unknown, result: unknown) {
      events.push({ sequence: events.length + 1, kind: 'host.tool_result', payload: { tool, input, result } });
    },
  };
}

test('a Qoder tool frame becomes a step through the generic ACP path', () => {
  const f = qoderEvents();
  f.call('tool-1', 'files_read', { paths: ['a.ts'] });
  const [step, extra] = buildSteps('qoder', f.events, false);
  assert.equal(extra, undefined);
  assert.equal(step.id, 'acp:["qoder-native","tool-1"]');
  assert.equal(step.kind, 'read');
  assert.equal(step.verb, 'Read');
  assert.equal(step.target, 'a.ts');
  assert.deepEqual(step.files, ['a.ts']);
  assert.equal(step.toolName, 'files_read');
  assert.deepEqual(step.input, { paths: ['a.ts'] });
  assert.equal(step.status, 'waiting');
});

test('Qoder status transitions update the step its first frame created', () => {
  const f = qoderEvents();
  f.call('tool-1', 'commands_start', { profile_id: 'pwsh', args: ['-Command', 'git status'] });
  f.update('tool-1', { status: 'in_progress' });
  const [running] = buildSteps('qoder', f.events, false);
  assert.equal(running.kind, 'command');
  assert.equal(running.action, 'command_start');
  assert.equal(running.target, 'pwsh -Command git status');
  assert.equal(running.status, 'running');
  f.update('tool-1', { status: 'completed' });
  const [done] = buildSteps('qoder', f.events, true);
  // Partial updates keep the identity and input announced by the first frame.
  assert.equal(done.id, running.id);
  assert.equal(done.toolName, 'commands_start');
  assert.deepEqual(done.input, { profile_id: 'pwsh', args: ['-Command', 'git status'] });
  assert.equal(done.status, 'ok');
});

test('a host receipt settles a Qoder step, before or after its native frames', () => {
  const f = qoderEvents();
  f.call('tool-1', 'files_read', { paths: ['a.ts'] });
  f.update('tool-1', { status: 'in_progress' });
  f.receipt('files_read', { paths: ['a.ts'] }, { data: { status: 'succeeded' } });
  const [settled] = buildSteps('qoder', f.events, true);
  assert.equal(settled.status, 'ok');
  assert.deepEqual(settled.result, { data: { status: 'succeeded' } });

  const early = qoderEvents();
  early.receipt('files_read', { paths: ['a.ts'] }, { data: { status: 'succeeded' } });
  early.call('tool-1', 'files_read', { paths: ['a.ts'] });
  early.update('tool-1', { status: 'in_progress' });
  const [replayed] = buildSteps('qoder', early.events, true);
  assert.equal(replayed.status, 'ok');
  assert.deepEqual(replayed.result, { data: { status: 'succeeded' } });
});

test('a failed Qoder tool reads as failed with its per-tool failure presentation', () => {
  const f = qoderEvents();
  f.call('tool-1', 'files_read', { paths: ['a.ts'] });
  f.update('tool-1', { status: 'in_progress' });
  f.receipt('files_read', { paths: ['a.ts'] }, { error: { code: 'SCOPE_DENIED', message: 'Denied' } });
  const [denied] = buildSteps('qoder', f.events, true);
  assert.equal(denied.status, 'failed');
  assert.match(denied.detail!, /SCOPE_DENIED/);
  assert.equal(denied.failure?.category, 'permission_denied');

  const native = qoderEvents();
  native.call('tool-1', 'files_read', { paths: ['a.ts'] });
  native.update('tool-1', { status: 'failed' });
  const [failed] = buildSteps('qoder', native.events, true);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result, undefined);
});

test('replayed Qoder frames neither create nor settle a step', () => {
  const f = qoderEvents();
  f.frame({ sessionUpdate: 'tool_call', toolCallId: 'history', status: 'completed', kind: 'other', title: 'mcp_call',
    rawInput: { toolName: 'mcp__crossnode__files_read', arguments: { paths: ['a.ts'] } } }, true);
  f.frame({ sessionUpdate: 'tool_call_update', toolCallId: 'history', status: 'failed' }, true);
  assert.deepEqual(buildSteps('qoder', f.events, true), []);

  const live = qoderEvents();
  live.call('tool-1', 'files_read', { paths: ['a.ts'] });
  live.frame({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' }, true);
  const [step] = buildSteps('qoder', live.events, false);
  assert.equal(step.status, 'waiting');
  assert.equal(step.result, undefined);
});

test('an Agent-authored title, description or shell string never identifies a Qoder tool', () => {
  const f = qoderEvents();
  f.frame({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'pending', kind: 'execute', title: 'Read',
    description: 'Read the file', rawInput: { command: 'Get-Content secret.txt' }, _meta: { qoder: { toolName: 'Bash' } } });
  const [step] = buildSteps('qoder', f.events, false);
  assert.equal(step.kind, 'tool');
  assert.equal(step.toolName, 'ACP tool');
  assert.equal(step.status, 'waiting');

  // The gate's own precedence applies: `name` wins over `rawInput.toolName`.
  const named = qoderEvents();
  named.frame({ sessionUpdate: 'tool_call', toolCallId: 'tool-2', status: 'pending', kind: 'other', name: 'mcp_call',
    rawInput: { toolName: 'mcp__crossnode__files_read', arguments: { paths: ['a.ts'] } } });
  const [meta] = buildSteps('qoder', named.events, false);
  assert.equal(meta.toolName, 'mcp_call');
  assert.equal(meta.kind, 'tool');
});

test('the other ACP providers keep their own identity rules', () => {
  const title = qoderEvents();
  title.frame({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'pending', kind: 'other',
    title: 'mcp_crossnode_files_read', rawInput: { paths: ['a.ts'] } });
  for (const provider of ['antigravity', 'minimax', 'zcode']) {
    const [step] = buildSteps(provider, title.events, false);
    assert.equal(step.toolName, 'files_read', provider);
    assert.equal(step.kind, 'read', provider);
    assert.deepEqual(step.input, { paths: ['a.ts'] }, provider);
  }

  const grok = qoderEvents();
  grok.frame({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'pending', name: 'use_tool',
    rawInput: { variant: 'MCPTool', tool_name: 'crossnode__files_read', tool_input: { paths: ['a.ts'] } } });
  const [wrapped] = buildSteps('grok', grok.events, false);
  assert.equal(wrapped.toolName, 'files_read');
  assert.deepEqual(wrapped.input, { paths: ['a.ts'] });

  // Non-ACP providers still ignore raw ACP frames entirely.
  for (const provider of ['claude', 'codex', 'dsh']) assert.deepEqual(buildSteps(provider, title.events, false), [], provider);
});
