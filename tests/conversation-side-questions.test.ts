import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Backend } from '../packages/coordinator/src/backend.ts';
import {
  ConversationSideQuestions,
  SIDE_QUESTION_SUPPORTED_PROVIDERS,
  supportsSideQuestions,
} from '../packages/coordinator/src/conversation-side-questions.ts';
import type { AgentProvider } from '../packages/agent-host/src/profile.ts';
import {
  addComposerQuote,
  clearComposerQuotes,
  composerQuoteDraftKey,
  composerSegmentsLength,
  composerSegmentsQuotes,
  formatComposerSegments,
  formatQuotedMessage,
  insertQuoteIntoSegments,
  normalizeQuoteText,
  parseQuotedMessageSegments,
  parseQuotedUserMessage,
  quoteHasMultiLineOrLongText,
  quoteSingleLinePreview,
  readComposerQuotes,
  removeComposerQuote,
  removeQuoteFromSegments,
  segmentsFromTextOrMarkdown,
  sliceComposerSegments,
  supportsAgcQuoteAndSideQuestion,
  supportsQuoteAndSideQuestion,
  type ComposerSegment,
} from '../packages/workbench/src/lib-quote.ts';

const ACTIVE = new Set(['accepted', 'preparing', 'running', 'cancelling']);

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await delay(30);
  }
  throw new Error('Timed out waiting for: ' + label);
}

const fakeAcpServerScript = (logPath: string) => `import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
let sessionSeq = 0;
let activeSessionId = null;

const configOptions = [
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  },
];

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    send({
      id: f.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
        },
      },
    });
    return;
  }
  if (f.method === 'session/new') {
    activeSessionId = 'agy-sess-' + process.pid + '-' + (++sessionSeq);
    send({
      id: f.id,
      result: {
        sessionId: activeSessionId,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
        configOptions,
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Compact context' }],
        },
      },
    });
    return;
  }
  if (f.method === 'session/load') {
    activeSessionId = f.params?.sessionId || ('agy-loaded-' + process.pid);
    send({
      id: f.id,
      result: {
        sessionId: activeSessionId,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
        configOptions,
      },
    });
    return;
  }
  if (f.method === 'session/set_mode' || f.method === 'session/set_config_option' || f.method === 'session/close') {
    send({ id: f.id, result: {} });
    return;
  }
  if (f.method === 'session/prompt') {
    const blocks = Array.isArray(f.params?.prompt) ? f.params.prompt : [];
    const promptText = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n');
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, sessionId: f.params?.sessionId, promptText }) + '\\n');
    const tags = [...promptText.matchAll(/TAG:([A-Za-z0-9_-]+)/g)];
    const reply = 'AGY_REPLY:' + (tags.length ? tags[tags.length - 1][1] : 'ok');
    send({
      method: 'session/update',
      params: {
        sessionId: f.params?.sessionId || activeSessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    });
    send({ id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`;

const fakeClaudeServerScript = (logPath: string) => `import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let turnSeq = 0;
const sessionId = 'claude-sess-' + process.pid;

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...m }) + '\\n');
  if (m.type === 'control_request') {
    if (m.request?.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: { commands: [{ name: 'compact', builtin: true }] },
        },
      });
      return;
    }
    if (m.request?.subtype === 'set_permission_mode') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: { mode: m.request.mode },
        },
      });
      return;
    }
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: m.request_id, response: {} },
    });
    return;
  }
  if (m.type === 'user') {
    turnSeq++;
    const content = m.message?.content;
    const promptText = Array.isArray(content)
      ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n')
      : String(content ?? '');
    const tags = [...promptText.matchAll(/TAG:([A-Za-z0-9_-]+)/g)];
    const reply = 'CLAUDE_REPLY:' + (tags.length ? tags[tags.length - 1][1] : 'ok');
    send({ type: 'system', subtype: 'init', session_id: sessionId });
    send({ ...m, session_id: sessionId });
    send({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'claude-msg-' + process.pid + '-' + turnSeq,
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
      },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      uuid: 'claude-result-' + process.pid + '-' + turnSeq,
      result: reply,
    });
  }
});
`;

const fakeCodexServerScript = (logPath: string) => `import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.includes('generate-json-schema')) {
  const dir = process.argv[process.argv.indexOf('--out') + 1];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ClientRequest.json'), '{}');
  process.exit(0);
}

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let threadSeq = 0;
let turnSeq = 0;
let activeThreadId = null;

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...m }) + '\\n');
  if (m.method === 'initialize') {
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === 'config/read') {
    send({ id: m.id, result: { config: {} } });
    return;
  }
  if (m.method === 'configRequirements/read') {
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    activeThreadId = m.params?.threadId || ('codex-thread-' + process.pid + '-' + (++threadSeq));
    send({
      id: m.id,
      result: {
        thread: { id: activeThreadId },
        model: 'gpt-5.4',
        reasoningEffort: null,
        approvalPolicy: m.params?.approvalPolicy ?? 'never',
        sandbox: m.params?.sandbox ?? 'read-only',
      },
    });
    return;
  }
  if (m.method === 'turn/start') {
    const turnId = 'codex-turn-' + process.pid + '-' + (++turnSeq);
    const threadId = m.params?.threadId || activeThreadId;
    const inputs = Array.isArray(m.params?.input) ? m.params.input : [];
    const promptText = inputs.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n');
    const tags = [...promptText.matchAll(/TAG:([A-Za-z0-9_-]+)/g)];
    const reply = 'CODEX_REPLY:' + (tags.length ? tags[tags.length - 1][1] : 'ok');
    send({ id: m.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-' + turnId, delta: reply } });
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { id: 'msg-' + turnId, type: 'agentMessage', phase: 'final_answer', text: reply },
      },
    });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    return;
  }
  if (m.id !== undefined) {
    send({ id: m.id, result: {} });
  }
});
`;

const fakeDshServerScript = (logPath: string) => `import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let sessionId = null;
let seq = 0;
let msgSeq = 0;
let done = false;
let waiter = null;
const event = (type, data) => send({ method: 'session.event', params: { sessionId, event: { seq: ++seq, type, data } } });

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...m }) + '\\n');
  if (m.method === 'initialize') {
    send({
      method: 'crossnode.safety',
      params: { version: 1, executor_guard: true, native_permissions: true, ready: true, tools: ['mcp__crossnode__workspace_info'] },
    });
    send({
      id: m.id,
      result: {
        serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
        crossnodeControls: { version: 1, native_permissions: true, plan: true, compact: true },
      },
    });
    return;
  }
  if (m.method === 'crossnode/setMode') {
    send({ id: m.id, result: { mode: m.params?.mode ?? 'default' } });
    return;
  }
  if (m.method === 'crossnode/setPermissions') {
    send({ id: m.id, result: m.params ?? {} });
    return;
  }
  if (m.method === 'session/prompt') {
    sessionId = m.params.sessionId;
    const blocks = Array.isArray(m.params?.contentBlocks) ? m.params.contentBlocks : [];
    const promptText = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n');
    const tags = [...promptText.matchAll(/TAG:([A-Za-z0-9_-]+)/g)];
    const reply = 'DSH_REPLY:' + (tags.length ? tags[tags.length - 1][1] : 'ok');
    const msgId = 'dsh-msg-' + (++msgSeq);
    done = false;
    send({ id: m.id, result: { messageId: msgId } });
    event('agent/inbox/spliced', { inserted: [{ id: msgId }] });
    event('assistant/message', { message: { content: [{ type: 'text', text: reply }] } });
    event('turn/end', { reason: { kind: 'completed' } });
    done = true;
    if (waiter !== null) {
      const id = waiter;
      waiter = null;
      send({ id, result: {} });
    }
    return;
  }
  if (m.method === 'session/wait') {
    if (done) {
      done = false;
      send({ id: m.id, result: {} });
    } else {
      waiter = m.id;
    }
    return;
  }
  if (m.method === 'shutdown') {
    send({ id: m.id, result: {} });
    process.exit(0);
  }
  if (m.id !== undefined) {
    send({ id: m.id, result: {} });
  }
});
`;

const fakeQoderServerScript = (logPath: string) => `import fs from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
let sessionSeq = 0;

const option = (id, category, values) => ({
  id, name: id, category, type: 'select', currentValue: values[0],
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = [
  option('mode', 'mode', ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']),
  option('model', 'model', ['qmodel']),
  option('reasoning_effort', 'thought_level', ['high', 'low']),
];
const modes = {
  currentModeId: 'default',
  availableModes: [{ id: 'default' }, { id: 'acceptEdits' }, { id: 'auto' }, { id: 'dontAsk' }, { id: 'yolo' }],
};

// Crossnode must always launch Qoder with its built-in tools disabled.
log({ launch: true, argv: process.argv.slice(2) });

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  log(f);
  if (f.method === 'initialize') {
    send({
      id: f.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qoder-cli-cn', version: '1.1.107' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {} },
          promptCapabilities: { image: true },
          _meta: { qoder: { promptQueueing: true } },
        },
      },
    });
    return;
  }
  if (f.method === 'session/new' || f.method === 'session/load') {
    const sessionId = f.method === 'session/load'
      ? f.params?.sessionId
      : 'qoder-sess-' + process.pid + '-' + (++sessionSeq);
    send({ id: f.id, result: { sessionId, modes, configOptions } });
    return;
  }
  if (f.method === 'session/set_mode') {
    modes.currentModeId = f.params?.modeId;
    send({ id: f.id, result: {} });
    return;
  }
  if (f.method === 'session/set_config_option') {
    const row = configOptions.find((entry) => entry.id === f.params?.configId);
    if (!row || !row.options.some((entry) => entry.value === f.params?.value)) {
      send({ id: f.id, error: { code: -32602, message: 'invalid' } });
      return;
    }
    row.currentValue = f.params.value;
    send({ id: f.id, result: { configOptions } });
    return;
  }
  if (f.method === 'session/prompt') {
    const blocks = Array.isArray(f.params?.prompt) ? f.params.prompt : [];
    const promptText = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n');
    const tags = [...promptText.matchAll(/TAG:([A-Za-z0-9_-]+)/g)];
    const reply = 'QODER_REPLY:' + (tags.length ? tags[tags.length - 1][1] : 'ok');
    send({
      method: 'session/update',
      params: {
        sessionId: f.params?.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    });
    send({ id: f.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (f.id !== undefined) send({ id: f.id, result: {} });
});
`;

async function setup(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-sq-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(directory, 'service'),
  });
  t.after(async () => {
    await backend.close();
    await host.close();
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('crossnode-sq-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });

  const promptLog = path.join(directory, 'acp-prompts.jsonl');
  const claudeLog = path.join(directory, 'claude-wire.jsonl');
  const codexLog = path.join(directory, 'codex-wire.jsonl');
  const dshLog = path.join(directory, 'dsh-wire.jsonl');
  const qoderLog = path.join(directory, 'qoder-wire.jsonl');
  const fakeAgyScript = path.join(directory, 'fake-agy.mjs');
  const fakeClaudeScript = path.join(directory, 'fake-claude.mjs');
  const fakeCodexScript = path.join(directory, 'fake-codex.mjs');
  const fakeQoderScript = path.join(directory, 'fake-qoder.mjs');
  const dshRuntimeDir = path.join(directory, 'dsh-runtime');
  const fakeDshScript = path.join(dshRuntimeDir, 'fake-dsh.mjs');
  const dshHome = path.join(directory, 'dsh-home');
  const geminiDir = path.join(directory, '.gemini');
  await fs.mkdir(geminiDir, { recursive: true });
  await fs.mkdir(dshRuntimeDir, { recursive: true });
  await fs.mkdir(dshHome, { recursive: true });
  for (const pkg of [
    'sdk-jsonrpc-server', 'sdk-protocol', 'token-meter', 'compaction-basic', 'llm',
    'sandbox-policy', 'user-approval', 'fs-sandbox', 'tool-fs', 'sandbox-local',
    'subprocess-local', 'shell-env',
    process.platform === 'win32' ? 'pwsh-sandbox' : 'bash-sandbox',
    process.platform === 'win32' ? 'tool-pwsh' : 'tool-bash',
  ]) {
    const pkgDir = path.join(dshRuntimeDir, 'node_modules', '@deepseek-ai', 'dsh-' + pkg);
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-' + pkg, type: 'module', main: 'index.js' }));
    await fs.writeFile(path.join(pkgDir, 'index.js'), 'export default {};');
  }
  await fs.writeFile(fakeAgyScript, fakeAcpServerScript(promptLog));
  await fs.writeFile(fakeClaudeScript, fakeClaudeServerScript(claudeLog));
  await fs.writeFile(fakeCodexScript, fakeCodexServerScript(codexLog));
  await fs.writeFile(fakeDshScript, fakeDshServerScript(dshLog));
  await fs.writeFile(fakeQoderScript, fakeQoderServerScript(qoderLog));

  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const res = (await backend.invoke({
      api_version: '1',
      request_id: randomUUID(),
      method,
      params,
    })) as { ok: boolean; data?: any; error?: { code: string; message: string } };
    if (!res.ok) {
      const err = new Error(res.error?.message || 'RPC failed') as Error & { code?: string };
      err.code = res.error?.code;
      throw err;
    }
    return res.data;
  };

  await call('agent_profiles.create', {
    id: 'agent-agc',
    name: 'Antigravity Test',
    provider: 'antigravity',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [fakeAgyScript],
    model: 'gemini-4-neon',
    native_config: { kind: 'antigravity', gemini_dir: geminiDir },
  });

  await call('agent_profiles.create', {
    id: 'agent-claude',
    name: 'Claude Test',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [fakeClaudeScript],
    model: 'synthetic-claude',
  });

  await call('agent_profiles.create', {
    id: 'agent-codex',
    name: 'Codex Test',
    provider: 'codex',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [fakeCodexScript],
    model: 'gpt-5.4',
  });

  await call('agent_profiles.create', {
    id: 'agent-dsh',
    name: 'DeepSeek Test',
    provider: 'dsh',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [fakeDshScript],
    model: 'deepseek-reasoner',
    dsh: { home: dshHome, profile: 'crossnode', provider: 'deepseek-official', patches: [] },
  });

  // Qoder has no `native_config` arm and is local-only.
  await call('agent_profiles.create', {
    id: 'agent-qoder',
    name: 'Qoder Test',
    provider: 'qoder',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [fakeQoderScript],
    model: 'qmodel',
  });

  const agcChat = await call('conversations.create', {
    id: 'chat-agc-1',
    project_id: fixture.config.workspace.id,
    agent_profile_id: 'agent-agc',
    expected_profile_revision: 1,
  });

  const claudeChat = await call('conversations.create', {
    id: 'chat-claude-1',
    project_id: fixture.config.workspace.id,
    agent_profile_id: 'agent-claude',
    expected_profile_revision: 1,
  });

  const codexChat = await call('conversations.create', {
    id: 'chat-codex-1',
    project_id: fixture.config.workspace.id,
    agent_profile_id: 'agent-codex',
    expected_profile_revision: 1,
  });

  const dshChat = await call('conversations.create', {
    id: 'chat-dsh-1',
    project_id: fixture.config.workspace.id,
    agent_profile_id: 'agent-dsh',
    expected_profile_revision: 1,
  });

  const qoderChat = await call('conversations.create', {
    id: 'chat-qoder-1',
    project_id: fixture.config.workspace.id,
    agent_profile_id: 'agent-qoder',
    expected_profile_revision: 1,
  });

  const readJsonl = async <T = any>(filePath: string): Promise<T[]> => {
    const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  const readPrompts = () =>
    readJsonl<{ pid: number; sessionId: string; promptText: string }>(promptLog);

  return {
    directory,
    fixture,
    host,
    backend,
    call,
    agcChat,
    claudeChat,
    codexChat,
    dshChat,
    qoderChat,
    readPrompts,
    readClaudeWire: () => readJsonl(claudeLog),
    readCodexWire: () => readJsonl(codexLog),
    readDshWire: () => readJsonl(dshLog),
    readQoderWire: () => readJsonl(qoderLog),
  };
}

test('lib-quote formats, parses, detects overflow, and supports every admitted provider', () => {
  assert.equal(supportsQuoteAndSideQuestion('antigravity'), true);
  assert.equal(supportsQuoteAndSideQuestion('claude'), true);
  assert.equal(supportsQuoteAndSideQuestion('codex'), true);
  assert.equal(supportsQuoteAndSideQuestion('dsh'), true);
  assert.equal(supportsQuoteAndSideQuestion('minimax'), true);
  assert.equal(supportsQuoteAndSideQuestion('zcode'), true);
  assert.equal(supportsQuoteAndSideQuestion('grok'), true);
  assert.equal(supportsQuoteAndSideQuestion('qoder'), true);
  assert.equal(supportsQuoteAndSideQuestion('unknown'), false);
  assert.equal(supportsQuoteAndSideQuestion(undefined), false);
  assert.equal(supportsQuoteAndSideQuestion(null), false);
  assert.equal(supportsAgcQuoteAndSideQuestion('claude'), true);
  assert.equal(supportsAgcQuoteAndSideQuestion('qoder'), true);

  const multiline = '第一行内容\n\n\n第二行内容   \r\n第三行';
  const normalized = normalizeQuoteText(multiline);
  assert.equal(normalized, '第一行内容\n\n第二行内容   \n第三行');
  assert.equal(quoteSingleLinePreview(normalized), '第一行内容 第二行内容 第三行');
  assert.equal(quoteHasMultiLineOrLongText(normalized), true);
  assert.equal(quoteHasMultiLineOrLongText('简短引用'), false);

  const formatted = formatQuotedMessage(
    [{ text: '第一段\n\n第二段' }, { text: '第二处引用' }],
    '请解释这两处的区别',
  );
  const parsed = parseQuotedUserMessage(formatted);
  assert.deepEqual(parsed.quotes, ['第一段\n\n第二段', '第二处引用']);
  assert.equal(parsed.body, '请解释这两处的区别');

  // Unquoted message stays untouched
  assert.deepEqual(parseQuotedUserMessage('普通消息'), { quotes: [], body: '普通消息' });

  // Quote draft store deduplicates and clears cleanly
  const key = composerQuoteDraftKey('proj-1', 'conversation:chat-1');
  clearComposerQuotes(key);
  addComposerQuote(key, { text: '片段 A', turnId: 'turn-1', role: 'assistant' }, 'q-1');
  addComposerQuote(key, { text: '片段 B', turnId: 'turn-1', role: 'assistant' }, 'q-2');
  addComposerQuote(key, { text: '片段 A', turnId: 'turn-1', role: 'assistant' }, 'q-3');
  assert.deepEqual(
    readComposerQuotes(key).map((item) => item.text),
    ['片段 B', '片段 A'],
  );
  removeComposerQuote(key, 'q-2');
  assert.deepEqual(
    readComposerQuotes(key).map((item) => item.text),
    ['片段 A'],
  );
  clearComposerQuotes(key);
  assert.equal(readComposerQuotes(key).length, 0);

  // Inline quote segment document operations (equal-to-text model)
  let doc: ComposerSegment[] = [{ type: 'text', text: '第一行\n前文后文' }];
  // Insert quote right between "前文" and "后文" (offset 6 = '第一行\n前文'.length)
  const midInsert = insertQuoteIntoSegments(
    doc,
    { id: 'iq-1', text: '机械物理同步：车轮转速与路面虚线位移严格满足无打滑' },
    { start: 6, end: 6 },
  );
  doc = midInsert.segments;
  assert.equal(midInsert.caret, 7);
  assert.equal(doc.length, 3);
  assert.equal(doc[0]?.type === 'text' ? doc[0].text : '', '第一行\n前文');
  assert.equal(doc[1]?.type === 'quote' ? doc[1].quote.id : '', 'iq-1');
  assert.equal(doc[2]?.type === 'text' ? doc[2].text : '', '后文');

  // Inserting the same quote text a second time at another position keeps BOTH instances
  const secondInsert = insertQuoteIntoSegments(
    doc,
    { id: 'iq-2', text: '机械物理同步：车轮转速与路面虚线位移严格满足无打滑' },
    { start: composerSegmentsLength(doc), end: composerSegmentsLength(doc) },
  );
  doc = secondInsert.segments;
  assert.equal(composerSegmentsQuotes(doc).length, 2);

  // Slice across text + quote + text
  const sliced = sliceComposerSegments(doc, 4, 8);
  assert.deepEqual(
    sliced.map((seg) => (seg.type === 'text' ? `T:${seg.text}` : `Q:${seg.quote.id}`)),
    ['T:前文', 'Q:iq-1', 'T:后'],
  );

  // Outbound Markdown serialization preserves exact narrative order & round-trips cleanly
  const outbound = formatComposerSegments(doc);
  assert.equal(
    outbound,
    '第一行\n前文\n\n> 机械物理同步：车轮转速与路面虚线位移严格满足无打滑\n\n后文\n\n> 机械物理同步：车轮转速与路面虚线位移严格满足无打滑',
  );
  const parsedSegments = parseQuotedMessageSegments(outbound);
  assert.deepEqual(parsedSegments, [
    { type: 'text', text: '第一行\n前文' },
    { type: 'quote', text: '机械物理同步：车轮转速与路面虚线位移严格满足无打滑' },
    { type: 'text', text: '后文' },
    { type: 'quote', text: '机械物理同步：车轮转速与路面虚线位移严格满足无打滑' },
  ]);

  // Code fences containing lines starting with `>` must NEVER be misparsed as quotes
  const codeWithGt = '看下日志：\n```txt\n> not a quote\n```\n结束';
  assert.deepEqual(parseQuotedMessageSegments(codeWithGt), [{ type: 'text', text: codeWithGt }]);

  // Removing a quote returns the exact caret offset and merges adjacent text cleanly
  const removed = removeQuoteFromSegments(doc, 'iq-1');
  assert.equal(removed.caret, 6);
  assert.equal(removed.segments[0]?.type === 'text' ? removed.segments[0].text : '', '第一行\n前文后文');
  assert.equal(composerSegmentsQuotes(removed.segments).length, 1);

  // Restoring quoted Markdown back into inline segments preserves both quotes & prose
  let seq = 0;
  const restored = segmentsFromTextOrMarkdown(outbound, () => `restored-${++seq}`);
  assert.equal(composerSegmentsQuotes(restored).length, 2);
  assert.equal(formatComposerSegments(restored), outbound);
});

test('Side questions run isolated read-only sidecars without polluting main context across Antigravity, Claude, Codex, and DeepSeek (DSH)', async (t) => {
  const f = await setup(t);

  // 1. Run primary turn 1 on AGC main conversation
  await f.call('conversations.send', {
    conversation_id: f.agcChat.id,
    id: 'turn-main-1',
    expected_revision: f.agcChat.revision,
    text: 'TAG:MAIN1 主会话第一轮问题',
    idempotency_key: 'idem-main-1',
  });
  await until(
    () => f.call('conversations.get', { conversation_id: f.agcChat.id }),
    (chat) => chat.turn_count === 1 && !ACTIVE.has(chat.status) && !chat.active_session_id,
    'main turn 1 finished',
  );
  const mainMsgs1 = await f.call('conversations.messages', { conversation_id: f.agcChat.id });
  assert.equal(mainMsgs1[0]?.status, 'succeeded', 'main turn 1 succeeded: ' + JSON.stringify(mainMsgs1[0]?.error));

  // 2. Create a Side Question quoting from main turn 1
  const created = await f.call('conversations.side_questions.create', {
    conversation_id: f.agcChat.id,
    id: 'sq-1',
    source_turn_id: 'turn-main-1',
    source_role: 'assistant',
    quoted_text: '正在从你本机运行中的 Antigravity 2.0 摘录这段说明',
  });
  assert.equal(created.id, 'sq-1');
  assert.equal(created.host_conversation_id, f.agcChat.id);
  assert.equal(created.source_turn_id, 'turn-main-1');
  assert.equal(created.quoted_text, '正在从你本机运行中的 Antigravity 2.0 摘录这段说明');

  // Sidecar conversation must never leak into conversations.list
  const listedChats = await f.call('conversations.list', {
    project_id: f.fixture.config.workspace.id,
  });
  assert.equal(
    listedChats.some((chat: { id: string }) => chat.id === created.sidecar_conversation_id),
    false,
  );

  // 3. Send turn 1 in the Side Question
  await f.call('conversations.side_questions.send', {
    conversation_id: f.agcChat.id,
    side_question_id: 'sq-1',
    id: 'sqturn-1',
    idempotency_key: 'sqturn-1-idem',
    text: 'TAG:SIDE1 解释一下这段引用的细节',
  });
  const sqAfterTurn1 = await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.agcChat.id })).items[0],
    (item) => item && item.turn_count === 1 && !ACTIVE.has(item.status) && !item.active_session_id,
    'side question turn 1 finished',
  );
  assert.equal(sqAfterTurn1.title, 'TAG:SIDE1 解释一下这段引用的细节');

  // Verify the sidecar received read-only side_question_notice + host context snapshot + quoted_excerpt
  const promptsAfterSide1 = await f.readPrompts();
  const sidePrompt1 = promptsAfterSide1.find((entry) => entry.promptText.includes('TAG:SIDE1'));
  assert.ok(sidePrompt1, 'side question turn 1 prompt recorded');
  assert.match(sidePrompt1.promptText, /<side_question_notice>/);
  assert.match(sidePrompt1.promptText, /<primary_conversation_context/);
  assert.match(sidePrompt1.promptText, /TAG:MAIN1/);
  assert.match(sidePrompt1.promptText, /<quoted_excerpt role="assistant" turn_id="turn-main-1">/);
  assert.match(sidePrompt1.promptText, /正在从你本机运行中的 Antigravity 2\.0 摘录这段说明/);
  assert.match(sidePrompt1.promptText, /"permission_mode":"read_only"/);

  // Verify stored sidecar turn text stays clean (not XML-polluted)
  const sqMessages1 = await f.call('conversations.messages', {
    conversation_id: created.sidecar_conversation_id,
  });
  assert.equal(sqMessages1.length, 1);
  assert.equal(sqMessages1[0].text, 'TAG:SIDE1 解释一下这段引用的细节');
  assert.equal(sqMessages1[0].assistant_text, 'AGY_REPLY:SIDE1');

  // 4. Send a follow-up turn in the same Side Question (resumes sidecar ACP session)
  await f.call('conversations.side_questions.send', {
    conversation_id: f.agcChat.id,
    side_question_id: 'sq-1',
    id: 'sqturn-2',
    idempotency_key: 'sqturn-2-idem',
    text: 'TAG:SIDE2 再追问一个细节',
  });
  await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.agcChat.id })).items[0],
    (item) => item && item.turn_count === 2 && !ACTIVE.has(item.status) && !item.active_session_id,
    'side question turn 2 finished',
  );

  const promptsAfterSide2 = await f.readPrompts();
  const sidePrompt2 = promptsAfterSide2.find((entry) => entry.promptText.includes('TAG:SIDE2'));
  assert.ok(sidePrompt2, 'side question turn 2 prompt recorded');
  assert.equal(sidePrompt2.sessionId, sidePrompt1.sessionId, 'follow-up reuses same sidecar session');
  assert.doesNotMatch(
    sidePrompt2.promptText,
    /<primary_conversation_context/,
    'follow-up does not repeat initial host snapshot',
  );

  // 5. Verify main conversation stays 100% isolated from side questions
  const refreshedMain = await f.call('conversations.get', { conversation_id: f.agcChat.id });
  await f.call('conversations.send', {
    conversation_id: f.agcChat.id,
    id: 'turn-main-2',
    expected_revision: refreshedMain.revision,
    text: 'TAG:MAIN2 主会话第二轮问题',
    idempotency_key: 'idem-main-2',
  });
  await until(
    () => f.call('conversations.get', { conversation_id: f.agcChat.id }),
    (chat) => chat.turn_count === 2 && !ACTIVE.has(chat.status) && !chat.active_session_id,
    'main turn 2 finished',
  );

  const allPrompts = await f.readPrompts();
  const mainPrompt2 = allPrompts.find((entry) => entry.promptText.includes('TAG:MAIN2'));
  assert.ok(mainPrompt2, 'main turn 2 prompt recorded');
  assert.notEqual(mainPrompt2.sessionId, sidePrompt1.sessionId, 'main and sidecar use separate ACP sessions');
  assert.doesNotMatch(mainPrompt2.promptText, /TAG:SIDE1|TAG:SIDE2|<called_agents_results>/);

  // 6. Verify delete removes side question cleanly
  const deleted = await f.call('conversations.side_questions.delete', {
    conversation_id: f.agcChat.id,
    side_question_id: 'sq-1',
  });
  assert.equal(deleted.deleted, true);
  const afterDelete = await f.call('conversations.side_questions.list', {
    conversation_id: f.agcChat.id,
  });
  assert.equal(afterDelete.items.length, 0);

  // 7. Claude side question: runs in native plan mode + read_only grant without ExitPlanMode or crossnode_read_only rejection
  const claudeSq = await f.call('conversations.side_questions.create', {
    conversation_id: f.claudeChat.id,
    id: 'sq-claude-1',
    quoted_text: 'Claude 摘录片段：验证旁路只读兼容',
  });
  assert.equal(claudeSq.provider, 'claude');
  assert.equal(claudeSq.agent_name, 'Claude Test');
  const claudeSidecar = await f.call('conversations.get', { conversation_id: claudeSq.sidecar_conversation_id });
  assert.equal(claudeSidecar.settings.work_mode, 'plan');
  assert.equal(claudeSidecar.settings.native_controls?.permission_mode, 'default');

  await f.call('conversations.side_questions.send', {
    conversation_id: f.claudeChat.id,
    side_question_id: 'sq-claude-1',
    id: 'sqturn-claude-1',
    idempotency_key: 'sqturn-claude-1-idem',
    text: 'TAG:CLAUDE_SIDE1 解释一下 Claude 引用',
  });
  await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.claudeChat.id })).items[0],
    (item) => item && item.turn_count === 1 && !ACTIVE.has(item.status) && !item.active_session_id,
    'claude side question turn 1 finished',
  );
  const claudeMsgs = await f.call('conversations.messages', {
    conversation_id: claudeSq.sidecar_conversation_id,
  });
  assert.equal(claudeMsgs[0]?.status, 'succeeded', 'claude side question succeeded: ' + JSON.stringify(claudeMsgs[0]?.error));
  assert.equal(claudeMsgs[0]?.text, 'TAG:CLAUDE_SIDE1 解释一下 Claude 引用');
  assert.equal(claudeMsgs[0]?.assistant_text, 'CLAUDE_REPLY:CLAUDE_SIDE1');

  const claudeWire = await f.readClaudeWire();
  const claudeModeIdx = claudeWire.findIndex(
    (entry) => entry.type === 'control_request' && entry.request?.subtype === 'set_permission_mode',
  );
  const claudeUserIdx = claudeWire.findIndex((entry) => entry.type === 'user');
  assert.ok(claudeModeIdx >= 0 && claudeUserIdx > claudeModeIdx, 'Claude switched to plan mode before user prompt');
  assert.equal(claudeWire[claudeModeIdx].request.mode, 'plan');
  const claudePromptText = Array.isArray(claudeWire[claudeUserIdx].message?.content)
    ? claudeWire[claudeUserIdx].message.content.map((b: any) => b.text ?? '').join('\n')
    : String(claudeWire[claudeUserIdx].message?.content ?? '');
  assert.match(claudePromptText, /<side_question_notice>/);
  assert.match(claudePromptText, /ExitPlanMode/);
  assert.match(claudePromptText, /<quoted_excerpt>/);
  assert.match(claudePromptText, /Claude 摘录片段：验证旁路只读兼容/);
  assert.match(claudePromptText, /"permission_mode":"read_only"/);
  assert.equal((await f.call('conversations.messages', { conversation_id: f.claudeChat.id })).length, 0);

  // 8. Codex side question: runs in native read-only sandbox + approvalPolicy never without prompting
  const codexSq = await f.call('conversations.side_questions.create', {
    conversation_id: f.codexChat.id,
    id: 'sq-codex-1',
    quoted_text: 'Codex 摘录片段：验证只读沙盒兼容',
  });
  assert.equal(codexSq.provider, 'codex');
  assert.equal(codexSq.agent_name, 'Codex Test');
  const codexSidecar = await f.call('conversations.get', { conversation_id: codexSq.sidecar_conversation_id });
  assert.equal(codexSidecar.settings.work_mode, 'default');
  assert.equal(codexSidecar.settings.native_controls?.sandbox_mode, 'read-only');
  assert.equal(codexSidecar.settings.native_controls?.approval_policy, 'never');
  assert.equal(codexSidecar.settings.authorization.permission_mode, 'read_only');

  await f.call('conversations.side_questions.send', {
    conversation_id: f.codexChat.id,
    side_question_id: 'sq-codex-1',
    id: 'sqturn-codex-1',
    idempotency_key: 'sqturn-codex-1-idem',
    text: 'TAG:CODEX_SIDE1 解释一下 Codex 引用',
  });
  await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.codexChat.id })).items[0],
    (item) => item && item.turn_count === 1 && !ACTIVE.has(item.status) && !item.active_session_id,
    'codex side question turn 1 finished',
  );
  const codexMsgs = await f.call('conversations.messages', {
    conversation_id: codexSq.sidecar_conversation_id,
  });
  assert.equal(codexMsgs[0]?.status, 'succeeded', 'codex side question succeeded: ' + JSON.stringify(codexMsgs[0]?.error));
  assert.equal(codexMsgs[0]?.text, 'TAG:CODEX_SIDE1 解释一下 Codex 引用');
  assert.equal(codexMsgs[0]?.assistant_text, 'CODEX_REPLY:CODEX_SIDE1');

  const codexWire = await f.readCodexWire();
  const codexThreadStart = codexWire.find((entry) => entry.method === 'thread/start');
  assert.ok(codexThreadStart, 'Codex thread/start recorded');
  assert.equal(codexThreadStart.params?.sandbox, 'read-only');
  assert.equal(codexThreadStart.params?.approvalPolicy, 'never');
  const codexTurnStart = codexWire.find((entry) => entry.method === 'turn/start');
  assert.ok(codexTurnStart, 'Codex turn/start recorded');
  const codexPromptText = (codexTurnStart.params?.input ?? []).map((b: any) => b.text ?? '').join('\n');
  assert.match(codexPromptText, /<side_question_notice>/);
  assert.match(codexPromptText, /Codex 摘录片段：验证只读沙盒兼容/);
  assert.match(codexPromptText, /"permission_mode":"read_only"/);
  assert.equal((await f.call('conversations.messages', { conversation_id: f.codexChat.id })).length, 0);

  // 9. DeepSeek (dsh) side question: runs in native read-only sandbox + approval_policy never
  const dshSq = await f.call('conversations.side_questions.create', {
    conversation_id: f.dshChat.id,
    id: 'sq-dsh-1',
    quoted_text: 'DeepSeek 摘录片段：验证 DSH 旁路兼容',
  });
  assert.equal(dshSq.provider, 'dsh');
  assert.equal(dshSq.agent_name, 'DeepSeek Test');
  const dshSidecar = await f.call('conversations.get', { conversation_id: dshSq.sidecar_conversation_id });
  assert.equal(dshSidecar.settings.work_mode, 'default');
  assert.equal(dshSidecar.settings.native_controls?.sandbox_mode, 'read-only');
  assert.equal(dshSidecar.settings.native_controls?.approval_policy, 'never');
  assert.equal(dshSidecar.settings.authorization.permission_mode, 'read_only');

  await f.call('conversations.side_questions.send', {
    conversation_id: f.dshChat.id,
    side_question_id: 'sq-dsh-1',
    id: 'sqturn-dsh-1',
    idempotency_key: 'sqturn-dsh-1-idem',
    text: 'TAG:DSH_SIDE1 解释一下 DeepSeek 引用',
  });
  await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.dshChat.id })).items[0],
    (item) => item && item.turn_count === 1 && !ACTIVE.has(item.status) && !item.active_session_id,
    'dsh side question turn 1 finished',
  );
  const dshMsgs = await f.call('conversations.messages', {
    conversation_id: dshSq.sidecar_conversation_id,
  });
  assert.equal(dshMsgs[0]?.status, 'succeeded', 'dsh side question succeeded: ' + JSON.stringify(dshMsgs[0]?.error));
  assert.equal(dshMsgs[0]?.text, 'TAG:DSH_SIDE1 解释一下 DeepSeek 引用');
  assert.equal(dshMsgs[0]?.assistant_text, 'DSH_REPLY:DSH_SIDE1');

  const dshWire = await f.readDshWire();
  const dshPromptCall = dshWire.find((entry) => entry.method === 'session/prompt');
  assert.ok(dshPromptCall, 'DSH session/prompt recorded');
  const dshPromptText = (dshPromptCall.params?.contentBlocks ?? []).map((b: any) => b.text ?? '').join('\n');
  assert.match(dshPromptText, /<side_question_notice>/);
  assert.match(dshPromptText, /DeepSeek 摘录片段：验证 DSH 旁路兼容/);
  assert.match(dshPromptText, /"permission_mode":"read_only"/);
  assert.equal((await f.call('conversations.messages', { conversation_id: f.dshChat.id })).length, 0);

  // Clean up all three additional provider side questions
  for (const [cid, sqId] of [
    [f.claudeChat.id, 'sq-claude-1'],
    [f.codexChat.id, 'sq-codex-1'],
    [f.dshChat.id, 'sq-dsh-1'],
  ] as const) {
    const res = await f.call('conversations.side_questions.delete', {
      conversation_id: cid,
      side_question_id: sqId,
    });
    assert.equal(res.deleted, true);
  }
});

test('Qoder side questions run an isolated read-only sidecar with no native Qoder tool surface', async (t) => {
  const f = await setup(t);

  // 1. Run a primary turn on the Qoder main conversation so the side question has host context.
  await f.call('conversations.send', {
    conversation_id: f.qoderChat.id,
    id: 'turn-qoder-main-1',
    expected_revision: f.qoderChat.revision,
    text: 'TAG:QMAIN1 主会话第一轮问题',
    idempotency_key: 'idem-qoder-main-1',
  });
  await until(
    () => f.call('conversations.get', { conversation_id: f.qoderChat.id }),
    (chat) => chat.turn_count === 1 && !ACTIVE.has(chat.status) && !chat.active_session_id,
    'qoder main turn 1 finished',
  );
  const qoderMainMsgs = await f.call('conversations.messages', { conversation_id: f.qoderChat.id });
  assert.equal(
    qoderMainMsgs[0]?.status,
    'succeeded',
    'qoder main turn 1 succeeded: ' + JSON.stringify(qoderMainMsgs[0]?.error),
  );

  // 2. Qoder is admitted and the sidecar carries Crossnode-enforced read-only settings.
  const qoderSq = await f.call('conversations.side_questions.create', {
    conversation_id: f.qoderChat.id,
    id: 'sq-qoder-1',
    source_turn_id: 'turn-qoder-main-1',
    source_role: 'assistant',
    quoted_text: 'Qoder 摘录片段：验证旁路只读兼容',
  });
  assert.equal(qoderSq.id, 'sq-qoder-1');
  assert.equal(qoderSq.provider, 'qoder');
  assert.equal(qoderSq.agent_name, 'Qoder Test');
  assert.equal(qoderSq.source_turn_id, 'turn-qoder-main-1');
  assert.equal(qoderSq.source_role, 'assistant');
  assert.equal(qoderSq.quoted_text, 'Qoder 摘录片段：验证旁路只读兼容');

  const qoderSidecar = await f.call('conversations.get', {
    conversation_id: qoderSq.sidecar_conversation_id,
  });
  assert.equal(qoderSidecar.settings.work_mode, 'default');
  // Qoder advertises no native read-only mode: `default` is the only mode that still
  // routes every tool call through Crossnode, so read-only is enforced by the grant.
  assert.equal(qoderSidecar.settings.native_controls?.provider, 'qoder');
  assert.equal(qoderSidecar.settings.native_controls?.permission_mode, 'default');
  assert.equal(qoderSidecar.settings.native_controls?.sandbox_mode, undefined);
  assert.equal(qoderSidecar.settings.native_controls?.approval_policy, undefined);
  assert.equal(qoderSidecar.settings.authorization.permission_mode, 'read_only');
  assert.deepEqual(qoderSidecar.settings.authorization.modes, ['read']);
  assert.equal(qoderSidecar.settings.authorization.full_access_confirmed, false);

  // The sidecar never leaks into conversations.list.
  const listedChats = await f.call('conversations.list', {
    project_id: f.fixture.config.workspace.id,
  });
  assert.equal(
    listedChats.some((chat: { id: string }) => chat.id === qoderSq.sidecar_conversation_id),
    false,
  );

  // 3. Send turn 1 inside the side question.
  await f.call('conversations.side_questions.send', {
    conversation_id: f.qoderChat.id,
    side_question_id: 'sq-qoder-1',
    id: 'sqturn-qoder-1',
    idempotency_key: 'sqturn-qoder-1-idem',
    text: 'TAG:QODER_SIDE1 解释一下 Qoder 引用',
  });
  const qoderSqAfter1 = await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.qoderChat.id })).items[0],
    (item) => item && item.turn_count === 1 && !ACTIVE.has(item.status) && !item.active_session_id,
    'qoder side question turn 1 finished',
  );
  assert.equal(qoderSqAfter1.title, 'TAG:QODER_SIDE1 解释一下 Qoder 引用');

  const qoderSideMsgs = await f.call('conversations.messages', {
    conversation_id: qoderSq.sidecar_conversation_id,
  });
  assert.equal(
    qoderSideMsgs[0]?.status,
    'succeeded',
    'qoder side question succeeded: ' + JSON.stringify(qoderSideMsgs[0]?.error),
  );
  // Stored sidecar turn text stays clean (not XML-polluted).
  assert.equal(qoderSideMsgs[0]?.text, 'TAG:QODER_SIDE1 解释一下 Qoder 引用');
  assert.equal(qoderSideMsgs[0]?.assistant_text, 'QODER_REPLY:QODER_SIDE1');

  // 4. Verify the wire: read-only grant, side-question prompt, no native tool surface.
  const qoderWire = await f.readQoderWire();
  const launches = qoderWire.filter((entry) => entry.launch);
  assert.ok(launches.length >= 1, 'Qoder launches recorded');
  for (const launch of launches) {
    assert.deepEqual(
      launch.argv.slice(-3),
      ['--acp', '--tools', ''],
      'Qoder must always launch with every built-in tool disabled',
    );
  }

  const sidePromptCall = qoderWire.find(
    (entry) =>
      entry.method === 'session/prompt' &&
      (entry.params?.prompt ?? []).some((b: any) => (b?.text ?? '').includes('TAG:QODER_SIDE1')),
  );
  assert.ok(sidePromptCall, 'Qoder side-question session/prompt recorded');
  const sidePromptText = (sidePromptCall.params?.prompt ?? []).map((b: any) => b.text ?? '').join('\n');
  assert.match(sidePromptText, /<side_question_notice>/);
  assert.match(sidePromptText, /<primary_conversation_context/);
  assert.match(sidePromptText, /TAG:QMAIN1/);
  assert.match(sidePromptText, /<quoted_excerpt role="assistant" turn_id="turn-qoder-main-1">/);
  assert.match(sidePromptText, /Qoder 摘录片段：验证旁路只读兼容/);
  assert.match(sidePromptText, /"permission_mode":"read_only"/);
  assert.doesNotMatch(sidePromptText, /"permission_mode":"full_access"/);

  // Every Qoder session is pinned to the Crossnode-enforced `default` mode; the CLI
  // never answers permission requests itself.
  const setModes = qoderWire.filter((entry) => entry.method === 'session/set_mode');
  for (const entry of setModes) assert.equal(entry.params?.modeId, 'default');
  const sideNew = qoderWire.find(
    (entry) =>
      entry.method === 'session/new' &&
      entry.pid === sidePromptCall.pid,
  );
  assert.ok(sideNew, 'Qoder sidecar session/new recorded');

  // 5. Send a follow-up in the same side question: it resumes its OWN sidecar session.
  await f.call('conversations.side_questions.send', {
    conversation_id: f.qoderChat.id,
    side_question_id: 'sq-qoder-1',
    id: 'sqturn-qoder-2',
    idempotency_key: 'sqturn-qoder-2-idem',
    text: 'TAG:QODER_SIDE2 再追问一个细节',
  });
  await until(
    async () =>
      (await f.call('conversations.side_questions.list', { conversation_id: f.qoderChat.id })).items[0],
    (item) => item && item.turn_count === 2 && !ACTIVE.has(item.status) && !item.active_session_id,
    'qoder side question turn 2 finished',
  );

  const wireAfter2 = await f.readQoderWire();
  const followUp = wireAfter2.find(
    (entry) =>
      entry.method === 'session/prompt' &&
      (entry.params?.prompt ?? []).some((b: any) => (b?.text ?? '').includes('TAG:QODER_SIDE2')),
  );
  assert.ok(followUp, 'Qoder follow-up session/prompt recorded');
  assert.equal(followUp.params?.sessionId, sidePromptCall.params?.sessionId, 'follow-up reuses the sidecar session');
  const followUpText = (followUp.params?.prompt ?? []).map((b: any) => b.text ?? '').join('\n');
  assert.match(followUpText, /<side_question_notice>/);
  assert.doesNotMatch(
    followUpText,
    /<primary_conversation_context/,
    'follow-up does not repeat the initial host snapshot',
  );

  // 6. Main conversation stays 100% isolated: no side-question text, no extra turns.
  await f.call('conversations.send', {
    conversation_id: f.qoderChat.id,
    id: 'turn-qoder-main-2',
    expected_revision: (await f.call('conversations.get', { conversation_id: f.qoderChat.id })).revision,
    text: 'TAG:QMAIN2 主会话第二轮问题',
    idempotency_key: 'idem-qoder-main-2',
  });
  await until(
    () => f.call('conversations.get', { conversation_id: f.qoderChat.id }),
    (chat) => chat.turn_count === 2 && !ACTIVE.has(chat.status) && !chat.active_session_id,
    'qoder main turn 2 finished',
  );

  const finalWire = await f.readQoderWire();
  const mainPrompt2 = finalWire.find(
    (entry) =>
      entry.method === 'session/prompt' &&
      (entry.params?.prompt ?? []).some((b: any) => (b?.text ?? '').includes('TAG:QMAIN2')),
  );
  assert.ok(mainPrompt2, 'Qoder main turn 2 prompt recorded');
  assert.notEqual(
    mainPrompt2.params?.sessionId,
    sidePromptCall.params?.sessionId,
    'main and sidecar use separate Qoder native sessions',
  );
  const mainPrompt2Text = (mainPrompt2.params?.prompt ?? []).map((b: any) => b.text ?? '').join('\n');
  assert.doesNotMatch(mainPrompt2Text, /TAG:QODER_SIDE1|TAG:QODER_SIDE2|<side_question_notice>/);

  const mainMessages = await f.call('conversations.messages', { conversation_id: f.qoderChat.id });
  assert.equal(mainMessages.length, 2);
  assert.ok(
    mainMessages.every((turn: { text: string }) => !/TAG:QODER_SIDE/.test(turn.text)),
    'side-question turns never reach the main conversation',
  );

  // 7. Delete removes the Qoder side question cleanly.
  const deleted = await f.call('conversations.side_questions.delete', {
    conversation_id: f.qoderChat.id,
    side_question_id: 'sq-qoder-1',
  });
  assert.equal(deleted.deleted, true);
  const afterDelete = await f.call('conversations.side_questions.list', {
    conversation_id: f.qoderChat.id,
  });
  assert.equal(afterDelete.items.length, 0);
});

test('a provider without side-question support still fails with PROVIDER_UNSUPPORTED', () => {
  assert.equal(supportsSideQuestions('qoder'), true);
  assert.equal(supportsSideQuestions('dsh'), true);
  assert.equal(supportsSideQuestions('antigravity'), true);
  assert.equal(supportsSideQuestions('claude'), true);
  assert.equal(supportsSideQuestions('codex'), true);
  assert.equal(supportsSideQuestions('minimax'), true);
  assert.equal(supportsSideQuestions('zcode'), true);
  assert.equal(supportsSideQuestions('grok'), true);
  assert.equal(supportsSideQuestions(undefined), false);
  assert.equal(supportsSideQuestions(null), false);
  assert.equal(supportsSideQuestions('unknown' as AgentProvider), false);
  assert.equal(SIDE_QUESTION_SUPPORTED_PROVIDERS.size, 8);

  const db = new DatabaseSync(':memory:');
  try {
    const unsupported = {
      get: () => ({
        id: 'chat-unsupported',
        project_id: 'project',
        agent_profile_id: 'agent-unsupported',
        deleted: false,
        archived: false,
      }),
      sidecarOf: () => null,
    };
    const profiles = {
      get: () => ({
        id: 'agent-unsupported',
        name: 'Unsupported Test',
        provider: 'unknown' as AgentProvider,
        revision: 1,
        archived_at: null,
      }),
    };
    const sideQuestions = new ConversationSideQuestions(
      db,
      unsupported as never,
      profiles as never,
      {},
    );
    assert.throws(
      () => sideQuestions.create({ conversation_id: 'chat-unsupported', id: 'sq-unsupported' }),
      (error: Error & { code?: string }) => error.code === 'PROVIDER_UNSUPPORTED',
    );
  } finally {
    db.close();
  }
});
