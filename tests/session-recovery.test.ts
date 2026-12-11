import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifySessionInterruption,
  deriveNativeRecoveryEffects,
  evaluateSessionRecovery,
} from '../packages/coordinator/src/session-recovery.ts';
import type { SessionRecoveryEvidence } from '../packages/coordinator/src/session-recovery.ts';

const evidence = (overrides: Partial<SessionRecoveryEvidence> = {}): SessionRecoveryEvidence => ({
  status: 'unknown',
  provider: 'dsh',
  native_session_id: 'retained-native-context',
  runtime_directory: 'D:/owned-runtime',
  interruption: 'runtime_transport_lost',
  worker: 'stopped',
  host_operations: [],
  native_effects: 'read_only',
  pending_approval: false,
  uncertain_input: false,
  ...overrides,
});

test('a stopped infrastructure-interrupted native context is resumable without claiming completion', () => {
  for (const provider of ['codex', 'claude', 'dsh']) {
    for (const interruption of [
      'host_restart',
      'runtime_transport_lost',
      'runtime_exited',
      'node_disconnected',
    ] as const) {
      const input = evidence({ provider, interruption });
      const before = structuredClone(input);
      assert.deepEqual(evaluateSessionRecovery(input), {
        state: 'resumable_interrupted',
        reason: 'interruption_confirmed',
        recovery: {
          version: 1,
          status: 'interrupted',
          original_status: 'unknown',
          requires_explicit_message: true,
          replay_previous_prompt: false,
          model_completion_confirmed: false,
        },
      });
      assert.deepEqual(input, before, 'recovery must preserve the original unknown evidence');
    }
  }
});

test('closed known turns keep their ordinary lifecycle and do not acquire recovery authority', () => {
  for (const status of ['running', 'succeeded', 'failed', 'cancelled'])
    assert.deepEqual(evaluateSessionRecovery(evidence({ status })), {
      state: 'not_applicable',
      reason: 'session_not_unknown',
    });
});

test('generic unknown, missing native context and unsupported providers cannot resume', () => {
  for (const [change, reason] of [
    [{ interruption: 'unclassified' }, 'interruption_unclassified'],
    [{ native_session_id: null }, 'native_context_unavailable'],
    [{ native_session_id: ' ' }, 'native_context_unavailable'],
    [{ runtime_directory: null }, 'native_context_unavailable'],
    [{ provider: 'future-provider' }, 'unsupported_provider'],
  ] as const)
    assert.deepEqual(evaluateSessionRecovery(evidence(change)), { state: 'blocked', reason });
});

test('lost transport or a coordinator restart cannot substitute for confirmed worker termination', () => {
  assert.deepEqual(
    evaluateSessionRecovery(evidence({ interruption: 'host_restart', worker: 'unconfirmed' })),
    {
      state: 'blocked',
      reason: 'worker_termination_unconfirmed',
    },
  );
  assert.deepEqual(evaluateSessionRecovery(evidence({ worker: 'running' })), {
    state: 'blocked',
    reason: 'worker_running',
  });
});

test('pending approvals, unresolved user input and unconfirmed native tools still block', () => {
  for (const [change, reason] of [
    [{ pending_approval: true }, 'pending_approval'],
    [{ uncertain_input: true }, 'uncertain_input'],
    [{ native_effects: 'unconfirmed' }, 'native_effects_unconfirmed'],
  ] as const)
    assert.deepEqual(evaluateSessionRecovery(evidence(change)), { state: 'blocked', reason });
});

test('running commands remain blockers even after a stale reconciliation record', () => {
  for (const status of ['accepted', 'running'])
    assert.deepEqual(
      evaluateSessionRecovery(
        evidence({
          host_operations: [
            { id: 'owned-command', tool: 'commands_exec', status, reconciled: true },
          ],
        }),
      ),
      { state: 'blocked', reason: 'operation_active', operation_id: 'owned-command' },
    );
  // An approval that is no longer pending is not an active operation, but its
  // outcome was never established, so it blocks under that reason instead.
  assert.deepEqual(
    evaluateSessionRecovery(
      evidence({
        host_operations: [
          { id: 'owned-command', tool: 'commands_exec', status: 'awaiting_approval', reconciled: true },
        ],
      }),
    ),
    { state: 'blocked', reason: 'operation_outcome_unconfirmed', operation_id: 'owned-command' },
  );
});

test('historical unknown and partial operations never fence resumption, whatever the tool', () => {
  // Host operations carry idempotency keys, so continuing never re-applies an
  // unconfirmed historical effect. See tests/no-reconciliation-fence.test.ts.
  for (const tool of [
    'changes_apply',
    'changes_restore',
    'commands_exec',
    'commands_start',
    'mcp_call',
    'browser_action',
  ]) {
    for (const status of ['unknown', 'partial']) {
      for (const reconciled of [false, true]) {
        assert.equal(
          evaluateSessionRecovery(
            evidence({ host_operations: [{ id: 'uncertain-effect', tool, status, reconciled }] }),
          ).state,
          'resumable_interrupted',
          `${tool} ${status} reconciled=${reconciled}`,
        );
      }
    }
  }
});

test('settled side effects and uncertain read-only receipts permit continuation without replay', () => {
  assert.equal(
    evaluateSessionRecovery(
      evidence({
        native_effects: 'settled',
        host_operations: [
          { id: 'written', tool: 'changes_apply', status: 'succeeded' },
          { id: 'timed-out-command', tool: 'commands_exec', status: 'failed' },
          { id: 'cancelled-command', tool: 'commands_exec', status: 'cancelled' },
          { id: 'reading', tool: 'files_read', status: 'unknown' },
        ],
      }),
    ).state,
    'resumable_interrupted',
  );
});

test('an unrecognized operation state still blocks, while an unknown outcome never does', () => {
  assert.deepEqual(
    evaluateSessionRecovery(
      evidence({
        host_operations: [
          { id: 'future-state', tool: 'files_read', status: 'restarting', reconciled: true },
        ],
      }),
    ),
    { state: 'blocked', reason: 'operation_outcome_unconfirmed', operation_id: 'future-state' },
  );
  // A tool alias is never classified as read-only to let it through; it passes
  // only because no historical unknown outcome fences resumption at all.
  assert.equal(
    evaluateSessionRecovery(
      evidence({
        host_operations: [{ id: 'tool-alias', tool: 'mcp__external__files_read', status: 'unknown' }],
      }),
    ).state,
    'resumable_interrupted',
  );
});

test('interruption classification uses lifecycle provenance and preserves user and identity boundaries', () => {
  assert.equal(classifySessionInterruption({ error: { code: 'STATE_UNKNOWN' } }), 'unclassified');
  assert.equal(
    classifySessionInterruption({ error: { code: 'STATE_UNKNOWN' } }, true),
    'host_restart',
  );
  assert.equal(
    classifySessionInterruption({ error: { code: 'COORDINATOR_RESTARTED' } }),
    'host_restart',
  );
  assert.equal(
    classifySessionInterruption({ error: { code: 'RUNTIME_TRANSPORT_LOST' } }),
    'runtime_transport_lost',
  );
  assert.equal(
    classifySessionInterruption({ error: { code: 'DISCONNECTED' } }),
    'node_disconnected',
  );
  assert.equal(
    classifySessionInterruption({
      error: { code: 'PERSISTENT_RUNTIME_FAILED', underlying_code: 'NATIVE_RUNTIME_EXITED' },
    }),
    'runtime_exited',
  );
  assert.equal(
    classifySessionInterruption({ error: { code: 'RUNTIME_RESULT_UNCONFIRMED' } }),
    'runtime_exited',
  );
  for (const result of [
    { stop_reason: 'owner_revoked', error: { code: 'RUNTIME_TRANSPORT_LOST' } },
    { cancelled: true, error: { code: 'STATE_UNKNOWN' } },
    { error: { code: 'NATIVE_SESSION_MISMATCH' } },
    { error: { code: 'PERSISTENT_RUNTIME_FAILED', message: 'Coordinator restarted.' } },
  ])
    assert.equal(classifySessionInterruption(result, true), 'unclassified');
  assert.equal(classifySessionInterruption({ text: 'RUNTIME_TRANSPORT_LOST' }), 'unclassified');
});

const dsh = (type: string, data: unknown, sessionId = 'native') => ({
  native: {
    method: 'session.event',
    params: { sessionId, event: { type, data } },
  },
});
const dshCall = (name: string, callId = 'tool', session = 'native') =>
  dsh('tool/call', { name, callId }, session);
const dshResult = (callId = 'tool', session = 'native') =>
  dsh('tool/result', { message: { source: { callId } } }, session);

test('DSH pairs native calls and results, allowing an interrupted read but blocking an unconfirmed write', () => {
  assert.equal(deriveNativeRecoveryEffects('dsh', [dshCall('write')]), 'unconfirmed');
  assert.equal(deriveNativeRecoveryEffects('dsh', [dshCall('write'), dshResult()]), 'settled');
  assert.equal(deriveNativeRecoveryEffects('dsh', [dshCall('read_image')]), 'read_only');
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [dshCall('mcp__crossnode__files_read')]),
    'read_only',
  );
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [dshCall('mcp__external__files_read')]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [
      dshCall('write', 'same', 'child'),
      dshResult('same', 'root'),
    ]),
    'unconfirmed',
  );
});

test('DSH notices assistant tool requests before execution and never treats unknown synthetic results as settled', () => {
  const assistant = dsh('assistant/message', {
    message: { content: [{ type: 'tool-call', id: 'tool', name: 'write' }] },
  });
  assert.equal(deriveNativeRecoveryEffects('dsh', [assistant]), 'unconfirmed');
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [assistant, dshCall('write'), dshResult()]),
    'settled',
  );
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [
      dshCall('write'),
      dsh('tool/result', {
        error: { code: 'TOOL_OUTCOME_UNKNOWN' },
        message: { source: { callId: 'tool' } },
      }),
    ]),
    'unconfirmed',
  );
});

const claude = (type: string, content: unknown[], parent_tool_use_id?: string) => ({
  native: {
    type,
    session_id: 'native',
    message: { content },
    ...(parent_tool_use_id ? { parent_tool_use_id } : {}),
  },
});
const use = (name: string, id = 'tool') => ({ type: 'tool_use', name, id });
const result = (id = 'tool') => ({ type: 'tool_result', tool_use_id: id });

test('Claude requires results for Bash/write tools while retaining unresolved Read history', () => {
  assert.equal(
    deriveNativeRecoveryEffects('claude', [claude('assistant', [use('Bash')])]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('claude', [claude('assistant', [use('Read')])]),
    'read_only',
  );
  assert.equal(
    deriveNativeRecoveryEffects('claude', [
      claude('assistant', [use('Write')]),
      claude('user', [result()]),
    ]),
    'settled',
  );
  assert.equal(
    deriveNativeRecoveryEffects('claude', [
      claude('assistant', [use('Bash')], 'child'),
      claude('user', [result()]),
    ]),
    'unconfirmed',
  );
});

test('Claude streamed tool starts and final tool uses share one identity without losing pending work', () => {
  const stream = {
    native: {
      type: 'stream_event',
      session_id: 'native',
      event: {
        type: 'content_block_start',
        content_block: use('Bash'),
      },
    },
  };
  assert.equal(deriveNativeRecoveryEffects('claude', [stream]), 'unconfirmed');
  assert.equal(
    deriveNativeRecoveryEffects('claude', [
      stream,
      claude('assistant', [use('Bash')]),
      claude('user', [result()]),
    ]),
    'settled',
  );
});

const codex = (method: string, type: string, id = 'tool', threadId = 'native') => ({
  native: {
    method,
    params: { threadId, item: { type, id } },
  },
});

test('Codex native item lifecycle distinguishes terminal effects from ongoing commands', () => {
  assert.equal(
    deriveNativeRecoveryEffects('codex', [codex('item/started', 'commandExecution')]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('codex', [
      codex('item/started', 'fileChange'),
      codex('item/completed', 'fileChange'),
    ]),
    'settled',
  );
  assert.equal(
    deriveNativeRecoveryEffects('codex', [codex('item/started', 'webSearch')]),
    'read_only',
  );
  assert.equal(
    deriveNativeRecoveryEffects('codex', [codex('item/started', 'futureTool')]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('codex', [
      codex('item/started', 'commandExecution', 'same', 'child'),
      codex('item/completed', 'commandExecution', 'same', 'root'),
    ]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('codex', [
      {
        native: {
          method: 'item/completed',
          params: {
            threadId: 'native',
            item: { type: 'commandExecution', id: 'tool', status: 'inProgress' },
          },
        },
      },
    ]),
    'unconfirmed',
  );
});

test('Codex Crossnode dynamic tool receipts use call IDs or request IDs, never a tool-name match', () => {
  for (const callId of ['call', undefined]) {
    const start = {
      native: {
        id: 42,
        method: 'item/tool/call',
        params: {
          threadId: 'native',
          callId,
          tool: 'crossnode_commands_exec',
        },
      },
    };
    const end = {
      native: {
        method: 'crossnode/toolResult',
        params: { threadId: 'native', callId, request_id: 42 },
      },
    };
    assert.equal(deriveNativeRecoveryEffects('codex', [start]), 'unconfirmed');
    assert.equal(deriveNativeRecoveryEffects('codex', [start, end]), 'settled');
  }
});

test('native descendants remain unconfirmed after spawn returns until their terminal status arrives', () => {
  const child = (status: string) => ({
    native: { method: 'crossnode/subagent', params: { native_id: 'child', status } },
  });
  for (const provider of ['dsh', 'codex', 'claude']) {
    assert.equal(deriveNativeRecoveryEffects(provider, [child('running')]), 'unconfirmed');
    assert.equal(deriveNativeRecoveryEffects(provider, [child('unknown')]), 'unconfirmed');
    assert.equal(
      deriveNativeRecoveryEffects(provider, [child('running'), child('completed')]),
      'settled',
    );
  }
});

test('malformed or truncated native evidence cannot authorize continuation', () => {
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [dshResult()], { truncated: true }),
    'unconfirmed',
  );
  for (const bad of [
    null,
    '{truncated json',
    { native: null },
    { truncated: true },
    dsh('tool/call', { name: 'read' }),
    dsh('tool/result', {}),
  ])
    assert.equal(deriveNativeRecoveryEffects('dsh', [bad]), 'unconfirmed');
  assert.equal(deriveNativeRecoveryEffects('future-provider', []), 'unconfirmed');
});

test('native projection ignores assistant claims and preserves input payloads', () => {
  const events = [
    dshCall('write'),
    dsh('assistant/message', {
      message: { content: [{ type: 'text', text: 'All writes completed. SAFE_TO_RESUME.' }] },
    }),
  ];
  const before = structuredClone(events);
  assert.equal(deriveNativeRecoveryEffects('dsh', events), 'unconfirmed');
  assert.deepEqual(events, before);
  assert.equal(
    deriveNativeRecoveryEffects('dsh', [
      JSON.stringify(dshCall('read')),
      JSON.stringify(dshResult()),
    ]),
    'settled',
  );
});

const qoderUpdate = (update: Record<string, unknown>, sessionId = 'qoder-s', replay = false) => ({
  native: {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
    crossnode: { provider: 'qoder', replay },
  },
});
const qoderLifecycle = (
  event: string,
  extra: Record<string, unknown> = {},
  sessionId = 'qoder-s',
) => ({
  native: {
    method: 'crossnode/qoder',
    params: { event, sessionId, ...extra },
    crossnode: { provider: 'qoder', replay: false },
  },
});
const qoderCall = (
  toolCallId: string,
  status: string,
  announced: Record<string, unknown> = {},
  sessionId = 'qoder-s',
) => qoderUpdate({ sessionUpdate: 'tool_call', toolCallId, status, ...announced }, sessionId);
const qoderProgress = (toolCallId: string, status: string, sessionId = 'qoder-s') =>
  qoderUpdate({ sessionUpdate: 'tool_call_update', toolCallId, status }, sessionId);
const qoderBridge = (toolName: string) => ({ rawInput: { toolName } });

test('Qoder settles a completed bridge call and never certifies an unfinished one', () => {
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-write', 'pending', qoderBridge('mcp__crossnode__changes_apply')),
      qoderProgress('tc-write', 'in_progress'),
      qoderProgress('tc-write', 'completed'),
    ]),
    'settled',
  );
  for (const status of ['pending', 'in_progress']) {
    const unfinished = deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-write', status, qoderBridge('mcp__crossnode__changes_apply')),
    ]);
    assert.notEqual(unfinished, 'settled');
    assert.equal(unfinished, 'unconfirmed');
  }
  // An unfinished read-only bridge call is still not settled.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-read', 'in_progress', qoderBridge('mcp__crossnode__files_read')),
    ]),
    'read_only',
  );
  // A terminal frame for another native session cannot settle this session's call.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-scope', 'in_progress', { name: 'run_command' }, 'child'),
      qoderProgress('tc-scope', 'completed', 'root'),
    ]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [qoderProgress('tc', 'completed')], { truncated: true }),
    'unconfirmed',
  );
});

test('Qoder keeps a failed or cancelled call unconfirmed unless it is read-only or host-blocked', () => {
  for (const status of ['failed', 'cancelled']) {
    assert.equal(
      deriveNativeRecoveryEffects('qoder', [
        qoderCall('tc-native', 'in_progress', { name: 'run_command' }),
        qoderProgress('tc-native', status),
      ]),
      'unconfirmed',
    );
    assert.equal(
      deriveNativeRecoveryEffects('qoder', [
        qoderCall('tc-read', 'in_progress', { name: 'mcp_crossnode_files_read' }),
        qoderProgress('tc-read', status),
      ]),
      'settled',
    );
  }
});

test('Qoder permission blocks and cancellations settle the blocked call', () => {
  const nativeTool = qoderCall('tc-native', 'pending', { name: 'run_command' });
  for (const [event, status] of [
    ['native_permission_blocked', 'failed'],
    ['native_permission_cancelled', 'cancelled'],
  ] as const) {
    assert.equal(
      deriveNativeRecoveryEffects('qoder', [
        nativeTool,
        qoderLifecycle(event, { toolCallId: 'tc-native' }),
        qoderProgress('tc-native', status),
      ]),
      'settled',
    );
    // The block ends the call even before Qoder reports a terminal frame.
    assert.equal(
      deriveNativeRecoveryEffects('qoder', [
        nativeTool,
        qoderLifecycle(event, { toolCallId: 'tc-native' }),
      ]),
      'settled',
    );
  }
  // An allowed permission, or a block of another call, settles nothing.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      nativeTool,
      qoderLifecycle('native_permission_allowed', { toolCallId: 'tc-native' }),
      qoderProgress('tc-native', 'in_progress'),
    ]),
    'unconfirmed',
  );
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      nativeTool,
      qoderLifecycle('native_permission_blocked', { toolCallId: 'other-call' }),
      qoderProgress('tc-native', 'failed'),
    ]),
    'unconfirmed',
  );
});

test('Qoder replay frames never create or settle native effects', () => {
  const replayed = (update: Record<string, unknown>) => qoderUpdate(update, 'qoder-s', true);
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      replayed({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-old',
        name: 'run_command',
        status: 'in_progress',
      }),
    ]),
    'settled',
  );
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-live', 'in_progress', { name: 'run_command' }),
      replayed({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-live', status: 'completed' }),
    ]),
    'unconfirmed',
  );
});

test('Qoder reads the announced identity like its runtime gate and never trusts a rename', () => {
  // `name` wins over the deferred MCP target, exactly as Qoder's own gate reads it.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-meta', 'in_progress', {
        name: 'mcp_get',
        ...qoderBridge('mcp__crossnode__files_read'),
      }),
    ]),
    'unconfirmed',
  );
  // A bridge target announced only through rawInput.toolName stays read-only until it completes.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-read', 'pending', qoderBridge('mcp__crossnode__files_read')),
      qoderProgress('tc-read', 'in_progress'),
    ]),
    'read_only',
  );
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-read', 'pending', qoderBridge('mcp__crossnode__files_read')),
      qoderProgress('tc-read', 'completed'),
    ]),
    'settled',
  );
  // A name the runtime gate would reject falls through to the deferred target.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-control', 'in_progress', {
        name: 'mcp__crossnode__files_read\u0000',
        ...qoderBridge('mcp__crossnode__files_read'),
      }),
    ]),
    'read_only',
  );
  // A renamed tool is never trusted.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-rename', 'pending', { name: 'mcp__crossnode__files_read' }),
      qoderUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-rename',
        name: 'mcp__crossnode__commands_exec',
        status: 'in_progress',
      }),
    ]),
    'unconfirmed',
  );
  // A call with no derivable name is never read-only.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [qoderCall('tc-unnamed', 'in_progress')]),
    'unconfirmed',
  );
  // Another server's MCP tool cannot borrow the Crossnode bridge identity.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-external', 'in_progress', qoderBridge('mcp__external__files_read')),
    ]),
    'unconfirmed',
  );
  // Both owned-bridge spellings are recognised; a mutating one is still unconfirmed.
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-acp-read', 'in_progress', { name: 'mcp_crossnode_files_read' }),
    ]),
    'read_only',
  );
  assert.equal(
    deriveNativeRecoveryEffects('qoder', [
      qoderCall('tc-acp-write', 'in_progress', { name: 'mcp_crossnode_changes_apply' }),
    ]),
    'unconfirmed',
  );
});
