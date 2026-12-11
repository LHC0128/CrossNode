import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeQoderEvent } from '../packages/agent-host/src/qoder-events.ts';
import { buildQoderResidentCatalog, qoderModels, qoderReasoningEfforts } from '../packages/agent-host/src/qoder-model-catalog.ts';
import { emptyModelCatalog, modelCatalogSchema, readLocalModelCatalog } from '../packages/agent-host/src/model-catalog.ts';
import { projectAssistantOutput, assistantOutputView } from '../packages/coordinator/src/assistant-output.ts';
import { projectConversationOutput } from '../packages/coordinator/src/conversation-output.ts';
import { nativeSessionActivity } from '../packages/coordinator/src/session-activity.ts';

const crossnode = { provider: 'qoder', replay: false };
const lifecycle = (params: Record<string, unknown>) =>
  ({ method: 'crossnode/qoder', params: { sessionId: 'qoder-native', ...params }, crossnode });
const update = (value: Record<string, unknown>) =>
  ({ method: 'session/update', params: { sessionId: 'qoder-native', update: value }, crossnode });
const text = (value: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });

test('normalizeQoderEvent keeps Qoder distinct from Antigravity and its own envelope', () => {
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'session_started' })),
    { kind: 'session.started', native_session_id: 'qoder-native' });
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'turn_finished', status: 'completed', stopReason: 'end_turn' })),
    { kind: 'turn.finished', native_session_id: 'qoder-native', status: 'completed' });
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'turn_finished', status: 'completed', stopReason: 'max_tokens' })),
    { kind: 'turn.finished', native_session_id: 'qoder-native', status: 'unverified' });
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'turn_finished', status: 'cancelled', stopReason: 'cancelled' })),
    { kind: 'turn.finished', native_session_id: 'qoder-native', status: 'cancelled' });
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'turn_finished', status: 'failed', stopReason: 'error',
    error: { code: 'QODER_MODE_DRIFT', message: 'drift' } })),
    { kind: 'turn.finished', native_session_id: 'qoder-native', status: 'failed', error: { code: 'QODER_MODE_DRIFT', message: 'drift' } });
  assert.deepEqual(normalizeQoderEvent(text('hello')), { kind: 'message.delta', text: 'hello' });
  assert.deepEqual(normalizeQoderEvent(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })),
    { kind: 'reasoning.delta', text: 'thinking' });
  assert.deepEqual(normalizeQoderEvent(update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'mcp_call' })),
    { kind: 'tool.requested', tool: 'mcp_call', tool_call_id: 'tool-1' });
  assert.deepEqual(normalizeQoderEvent({ ...text('hi'), crossnode: { provider: 'qoder', replay: true } }),
    { kind: 'native.event', native_type: 'qoder.history_replay' });
  assert.deepEqual(normalizeQoderEvent({ method: 'crossnode/antigravity', params: { event: 'session_started', sessionId: 'qoder-native' } }),
    { kind: 'native.event', native_type: 'crossnode/antigravity' });
});

test('the transcript title becomes a provider native title without the Crossnode prompt context', () => {
  assert.deepEqual(
    normalizeQoderEvent(lifecycle({ event: 'native_title', title: '你好 [Crossnode current-turn authorization] {"permission_mode":"full_access"}' })),
    { kind: 'title', title: '你好', native_session_id: 'qoder-native', native_title_source: 'provider' });
  assert.deepEqual(normalizeQoderEvent(lifecycle({ event: 'native_title', title: '   ' })),
    { kind: 'native.event', native_type: 'crossnode/qoder' });
});

test('assistant output certifies only a completed end_turn and splits on tool boundaries', () => {
  let projection = projectAssistantOutput('qoder', null, { kind: 'session.started', event_seq: 1, native: lifecycle({ event: 'session_started' }) });
  projection = projectAssistantOutput('qoder', projection, { kind: 'message.delta', text: 'before', event_seq: 2, native: text('before') });
  projection = projectAssistantOutput('qoder', projection, { kind: 'tool.requested', event_seq: 3,
    native: update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'other' }) });
  projection = projectAssistantOutput('qoder', projection, { kind: 'message.delta', text: 'after', event_seq: 4, native: text('after') });
  projection = projectAssistantOutput('qoder', projection, { kind: 'turn.finished', status: 'completed', event_seq: 5,
    native: lifecycle({ event: 'turn_finished', status: 'completed', stopReason: 'end_turn' }) });
  const view = assistantOutputView(projection);
  assert.deepEqual(view.messages.map(message => message.text), ['before', 'after']);
  assert.equal(view.status, 'completed');
  assert.equal(view.final_message_id, view.messages[1].id);
});

test('an unverified or failed Qoder turn is never certified as an answer', () => {
  for (const [params, status] of [
    [{ event: 'turn_finished', status: 'completed', stopReason: 'max_tokens' }, 'unknown'],
    [{ event: 'turn_finished', status: 'unverified', stopReason: 'end_turn' }, 'unknown'],
    [{ event: 'turn_finished', status: 'failed', stopReason: 'error' }, 'interrupted'],
  ] as const) {
    let projection = projectAssistantOutput('qoder', null, { kind: 'session.started', event_seq: 1, native: lifecycle({ event: 'session_started' }) });
    projection = projectAssistantOutput('qoder', projection, { kind: 'message.delta', text: 'partial', event_seq: 2, native: text('partial') });
    projection = projectAssistantOutput('qoder', projection, {
      kind: 'turn.finished', status: params.status === 'failed' ? 'failed' : 'unverified', event_seq: 3, native: lifecycle(params),
    });
    assert.equal(projection.status, status);
    assert.equal(projection.final_message_id, null);
  }
});

test('replayed Qoder frames never reach the visible projection', () => {
  let projection = projectAssistantOutput('qoder', null, { kind: 'session.started', event_seq: 1, native: lifecycle({ event: 'session_started' }) });
  projection = projectAssistantOutput('qoder', projection, { kind: 'message.delta', text: 'history', event_seq: 2,
    native: { ...text('history'), crossnode: { provider: 'qoder', replay: true } } });
  assert.deepEqual(projection.messages, []);
});

test('conversation output appends only this native session after session_started', () => {
  let state = projectConversationOutput('qoder', null, { kind: 'message.delta', text: 'ignored', native: text('ignored') });
  assert.equal(state.text, '');
  state = projectConversationOutput('qoder', state, { kind: 'session.started', native: lifecycle({ event: 'session_started' }) });
  state = projectConversationOutput('qoder', state, { kind: 'message.delta', text: 'one ', native: text('one ') });
  state = projectConversationOutput('qoder', state, { kind: 'message.delta', text: 'two', native: text('two') });
  assert.equal(state.text, 'one two');
  assert.equal(state.qoder_session_id, 'qoder-native');
  const foreign = projectConversationOutput('qoder', state, { kind: 'message.delta', text: 'no',
    native: { method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'no' } } }, crossnode } });
  assert.equal(foreign.text, 'one two');
});

test('native activity maps Qoder ACP frames without reading model prose', () => {
  assert.deepEqual(nativeSessionActivity('qoder', 'message.delta', text('hello')), { phase: 'responding', source: 'native', tool: null, command_profile: null });
  assert.deepEqual(nativeSessionActivity('qoder', 'reasoning.delta', update({ sessionUpdate: 'agent_thought_chunk' })),
    { phase: 'thinking', source: 'native', tool: null, command_profile: null });
  assert.equal(nativeSessionActivity('qoder', 'tool.requested', update({ sessionUpdate: 'tool_call', kind: 'execute', status: 'pending' }))?.phase, 'running_command');
  assert.equal(nativeSessionActivity('qoder', 'tool.requested', update({ sessionUpdate: 'tool_call', kind: 'edit', status: 'pending' }))?.phase, 'editing');
  assert.equal(nativeSessionActivity('qoder', 'tool.requested', update({ sessionUpdate: 'tool_call_update', status: 'completed' }))?.phase, 'waiting_model');
  assert.equal(nativeSessionActivity('qoder', 'native.event', { ...text('x'), crossnode: { provider: 'qoder', replay: true } }), undefined);
});

test('the resident catalog exposes exactly the advertised Qoder model option', () => {
  const session = {
    modes: { currentModeId: 'default' },
    configOptions: [
      { type: 'select', id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
      { type: 'select', id: 'model', category: 'model', currentValue: 'qmodel', options: [
        { value: 'auto', name: 'Auto (default)', description: 'Reasoning · Vision' },
        { value: 'qmodel', name: 'Qwen4-Max' },
      ] },
    ],
    models: { availableModels: [{ modelId: 'auto', name: 'Auto' }, { modelId: 'qmodel', name: 'Qwen4-Max' }, { modelId: 'extra', name: 'Extra' }],
      currentModelId: 'qmodel' },
  };
  const catalog = buildQoderResidentCatalog(session)!;
  assert.equal(catalog.provider, 'qoder');
  assert.equal(catalog.source, 'agent');
  assert.equal(catalog.reason, null);
  assert.deepEqual(catalog.models.map(model => model.id), ['auto', 'qmodel']);
  assert.equal(catalog.current_model, 'qmodel');
  assert.equal(catalog.models.find(model => model.id === 'auto')!.description, 'Reasoning · Vision');
  // A session that advertises no thought_level dimension keeps an empty effort list.
  assert.ok(catalog.models.every(model => model.reasoning_efforts.length === 0 && model.default_reasoning_effort === null));
  assert.equal(catalog.current_reasoning_effort, null);
  assert.equal(buildQoderResidentCatalog({ configOptions: [], models: { availableModels: [] } }), null);
  assert.equal(qoderModels({}).reason, 'MODEL_CATALOG_EMPTY');
  assert.equal(qoderModels(null).reason, 'MODEL_CATALOG_INVALID');
  // A degraded session without a model option still projects the announced list.
  const degraded = qoderModels({ models: { availableModels: [{ modelId: 'auto', name: 'Auto' }], currentModelId: 'auto' } });
  assert.deepEqual(degraded.models.map(model => model.id), ['auto']);
  assert.equal(degraded.current_model, 'auto');
});

test('the resident catalog exposes the advertised Qoder reasoning-effort dimension', () => {
  const withEffort = buildQoderResidentCatalog({
    configOptions: [
      { type: 'select', id: 'model', category: 'model', currentValue: 'qmodel_latest', options: [
        { value: 'qmodel_latest', name: 'Qwen Latest' }, { value: 'jmodel', name: 'J' },
      ] },
      { type: 'select', id: 'reasoning_effort', category: 'thought_level', currentValue: 'xhigh', options: [
        { value: 'xhigh', name: 'XHigh' }, { value: 'high' }, { value: 'low' }, { value: 'none' },
      ] },
    ],
  })!;
  assert.deepEqual(withEffort.models.map(model => model.reasoning_efforts), [
    [{ id: 'xhigh', name: 'XHigh' }, { id: 'high', name: 'high' }, { id: 'low', name: 'low' }, { id: 'none', name: 'none' }],
    [{ id: 'xhigh', name: 'XHigh' }, { id: 'high', name: 'high' }, { id: 'low', name: 'low' }, { id: 'none', name: 'none' }],
  ]);
  assert.ok(withEffort.models.every(model => model.default_reasoning_effort === 'xhigh'));
  assert.equal(withEffort.current_reasoning_effort, 'xhigh');
  assert.deepEqual(modelCatalogSchema.safeParse(withEffort).success, true);

  // A current value Qoder no longer lists never becomes a selectable default.
  const stale = qoderReasoningEfforts([{ type: 'select', id: 'reasoning_effort', category: 'thought_level', currentValue: 'gone',
    options: [{ value: 'high' }] }]);
  assert.deepEqual(stale, { efforts: [{ id: 'high', name: 'high' }], current: null });
  // A value outside the shared effort-id shape is never offered to the picker.
  assert.deepEqual(qoderReasoningEfforts([{ type: 'select', id: 'reasoning_effort', category: 'thought_level', currentValue: 'high',
    options: [{ value: 'not a level' }, { value: 'high' }] }]).efforts, [{ id: 'high', name: 'high' }]);
  assert.deepEqual(qoderReasoningEfforts(undefined), { efforts: [], current: null });
});

test('the cold Qoder catalog read fails closed instead of launching the CLI', async () => {
  const catalog = await readLocalModelCatalog({
    provider: 'qoder', node_id: 'local', executable: 'qoderclicn', executable_args: [], environment_keys: [],
  } as never);
  assert.deepEqual(catalog, { ...emptyModelCatalog('qoder', 'MODEL_CATALOG_UNAVAILABLE'), checked_at: catalog.checked_at });
  assert.equal(catalog.source, 'unavailable');
  assert.equal(catalog.reason, 'MODEL_CATALOG_UNAVAILABLE');
});
