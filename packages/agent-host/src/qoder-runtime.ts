/**
 * Qoder CLI CN ACP v1 runtime.
 *
 * Drives the locally installed `qoderclicn --acp` process (the flag is hidden
 * from `--help` and must be appended here because a profile may only carry a
 * single `.js/.mjs/.cjs` executable argument).
 *
 * Fail-closed policy:
 * - `--tools ""` disables every Qoder built-in tool at launch, so the CLI can
 *   never read, write or execute on its own. The only callable surface left is
 *   the owned stdio bridge MCP servers plus Qoder's own MCP meta tools
 *   (`mcp_list`/`mcp_get`/`mcp_call`), which only expose MCP tool metadata;
 * - only `mode = default` is ever selected, so every bridge tool call still
 *   reaches `session/request_permission`; `acceptEdits`/`auto`/`dontAsk`/`yolo`
 *   would answer it inside the CLI and bypass the Crossnode MCP bridge
 *   allow-list;
 * - only tools owned by a configured bridge server, announced by the session
 *   under the same tool-call id, and offered an `allow_once` option are
 *   allowed; everything else is rejected or cancelled;
 * - a tool call that reaches `in_progress`/`completed` without ever producing
 *   a `session/request_permission` is reported as `native_tool_without_permission`
 *   so the residual meta-tool surface stays visible in session events;
 * - no compact, no plan, no account, no MCP status/reload/OAuth and no subagent
 *   observer is claimed. Qoder reports no token counts and no quota over ACP at
 *   all, so context usage, credits and the session title are read from the
 *   transcript the CLI itself writes, never inferred from streamed text.
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentImageInput } from './image-input.ts';
import { attachmentTransportLimits, imageLimitsForProvider, isCanonicalBase64 } from './image-input.ts';
import {
  awaitInterjectionReceipt,
  rejectedInterjection,
  type NativeInterjectionCapability,
  type NativeInterjectionInput,
  type NativeInterjectionResult,
} from './native-interjection.ts';
import type { NativeForkSpec } from './native-fork.ts';
import type { SwarmRuntimeControls } from './swarm-controls.ts';
import type { SeededSubagent } from '../../contracts/src/native-subagents.ts';
import { QoderDashboardCollector } from './dashboard-qoder.ts';
import { newQoderSessionCursor, readQoderSession, type QoderSessionReading } from './qoder-session-store.ts';
import { normalizeNativeTitle } from './native-title.ts';
import type { QoderNativeMetadata } from './native-metadata.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
/** Bounded, control-free diagnostic label. Never used for rawInput, which can carry file contents or secrets. */
const label = (value: unknown) =>
  typeof value === 'string' && value ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200) : null;

/** The only agent identity and the oldest CLI build Crossnode has driven end to end. */
export const QODER_AGENT_NAME = 'qoder-cli-cn';
export const MINIMUM_QODER_VERSION = '1.1.107';

/**
 * Permissive minimum-version gate. Qoder ships frequent updates, so an exact
 * whitelist would break working installs; anything below the verified build, or
 * an unparsable version, is refused.
 */
export function isSupportedQoderVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:(-[0-9A-Za-z.-]{1,60}))?(?:\+[0-9A-Za-z.-]{1,60})?$/.exec(value.trim());
  if (!match) return false;
  const observed = [Number(match[1]), Number(match[2]), Number(match[3])];
  const minimum = MINIMUM_QODER_VERSION.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (observed[index]! > minimum[index]!) return true;
    if (observed[index]! < minimum[index]!) return false;
  }
  // A pre-release of the exact minimum build sorts below the release itself.
  return !match[4];
}

const BLOCKED_EXECUTABLE_ARGUMENT =
  /^--(?:acp|dangerously-skip-permissions|dangerously-skip-permission|yolo|auto-approve|skip-permissions|permission|mode|tools|allowed-tools|disallowed-tools|allowed-mcp-server-names)(?:=|$)/;
/**
 * Qoder auto-approves its own read-only built-ins inside the session `cwd`
 * without ever raising `session/request_permission`, so they are removed from
 * the CLI instead of being filtered afterwards. Verified live on 1.1.107: the
 * owned bridge MCP tools are still announced, still permitted and still reach
 * `tools/call`, and a full turn still stops with `end_turn`.
 */
const QODER_POLICY_ARGV = ['--acp', '--tools', ''] as const;
const LEADING_SLASH_COMMAND = /^\s*\/([A-Za-z0-9][A-Za-z0-9_:-]{0,63})(?:\s|$)/;

export interface QoderMcpServer {
  name: string; command: string; args: string[]; env: Array<{ name: string; value: string }>;
}
export interface QoderRuntimeOptions {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: string;
  mcpServers?: QoderMcpServer[];
  resume?: string;
  fork?: NativeForkSpec;
  model?: string;
  reasoningEffort?: string;
  /** Accepted for call-site compatibility; Qoder exposes no subagent policy surface. */
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  swarm?: SwarmRuntimeControls;
  nativeControls?: { permission_mode?: string; provider?: string };
  /** Qoder has no `native_config` arm; the field must stay absent. */
  nativeConfig?: undefined;
  signal?: AbortSignal;
  stderr?: (chunk: Buffer) => void;
  progress?: (phase: 'starting_cli' | 'initializing_agent' | 'restoring_session' | 'forking_session') => void;
  /** Observes startup replay, which is never attributed to the next turn. */
  emit?: (event: ObjectValue) => void;
  /** Accepted for call-site compatibility; no subagent observer is wired. */
  knownSubagents?: SeededSubagent[];
  /** Crossnode dashboard sink for the context ratio and credits read from Qoder's own transcript. */
  dashboard?: (update: unknown) => void;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  interjectionTimeoutMs?: number;
  /** Bound on waiting for a late `config_option_update` that advertises the effort dimension. */
  configOptionWaitMs?: number;
  maxFrameBytes?: number;
}
export interface QoderRuntimePrompt {
  prompt: string;
  mode?: 'default' | 'plan';
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeGoal?: string;
  images?: AgentImageInput[];
  signal: AbortSignal;
  onSubmissionStarted?: () => void;
  emit: (event: ObjectValue) => void;
}
export interface QoderRuntimeControl {
  action: 'compact';
  instructions?: string;
  signal: AbortSignal;
  emit: (event: ObjectValue) => void;
  onSubmissionStarted?: () => void;
}
export interface QoderRuntimeResult {
  status: string; sessionId: string | null; reusable: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string };
}
export interface QoderInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'idle'; reusable: boolean;
  sessionId: string | null; cancelledMessageIds: string[]; reason?: string;
}
export interface QoderRuntime {
  readonly alive: boolean;
  readonly sessionId: string | undefined;
  readonly capabilities: { compact: boolean; plan: boolean };
  readonly interjectionCapability: NativeInterjectionCapability;
  readonly nativeSession: ObjectValue;
  configureTurn(settings: { model?: string; reasoningEffort?: string; subagentPolicy?: 'off' | 'balanced' | 'aggressive' }, signal: AbortSignal): Promise<boolean>;
  /** Qoder's own session title, read from the transcript the CLI writes. */
  readMetadata?(selection?: { title?: boolean }, signal?: AbortSignal): Promise<QoderNativeMetadata | undefined>;
  interruptCurrent(signal?: AbortSignal): Promise<QoderInterruptResult>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  prompt(options: QoderRuntimePrompt): Promise<QoderRuntimeResult>;
  control(options: QoderRuntimeControl): Promise<QoderRuntimeResult>;
  close(): Promise<void>;
}

/** Convert only the owned stdio bridge config; arbitrary HTTP/MCP auth is not inferred. */
async function servers(options: QoderRuntimeOptions): Promise<QoderMcpServer[]> {
  if (options.mcpServers) return options.mcpServers;
  if (!options.mcpConfig) return [];
  const value: unknown = JSON.parse(await fs.readFile(options.mcpConfig, 'utf8'));
  if (!record(value) || !record(value.mcpServers)) throw error('INVALID_CONFIG', 'Invalid Qoder MCP configuration.');
  return Object.entries(value.mcpServers).map(([name, server]) => {
    if (!record(server) || !id(server.command) || !Array.isArray(server.args) ||
      !server.args.every(item => typeof item === 'string') || (server.env !== undefined &&
      (!record(server.env) || !Object.values(server.env).every(item => typeof item === 'string'))))
      throw error('INVALID_CONFIG', 'Qoder requires an explicit stdio MCP launch configuration.');
    return { name, command: server.command, args: server.args as string[],
      env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value: value as string })) };
  });
}

/** The identity Crossnode keys its bridge allow-list on, from an ACP tool update or permission request. */
function toolTarget(value: unknown): string | null {
  if (!record(value)) return null;
  if (id(value.name)) return value.name;
  const rawInput = record(value.rawInput) ? value.rawInput : undefined;
  return rawInput && id(rawInput.toolName) ? rawInput.toolName : null;
}

/** Diagnostic-only identity: Qoder names its own tools in `_meta.qoder.toolName`. */
function toolLabel(value: unknown): string | null {
  if (!record(value)) return null;
  const meta = record(value._meta) && record(value._meta.qoder) ? value._meta.qoder : undefined;
  return label(toolTarget(value) ?? (meta && id(meta.toolName) ? meta.toolName : null) ?? value.title);
}

/**
 * Which Qoder built-in actually ran. A native meta tool such as `mcp_get`
 * carries the bridge target in `rawInput.toolName`, so the native identity has
 * to be read from `_meta.qoder.toolName` first.
 */
function nativeToolLabel(value: unknown): string | null {
  if (!record(value)) return null;
  const meta = record(value._meta) && record(value._meta.qoder) ? value._meta.qoder : undefined;
  return label((meta && id(meta.toolName) ? meta.toolName : null) ?? toolTarget(value) ?? value.title);
}

export async function createQoderRuntime(options: QoderRuntimeOptions): Promise<QoderRuntime> {
  options.signal?.throwIfAborted();
  if (options.fork !== undefined && options.resume !== undefined)
    throw error('INVALID_CONFIG', 'Qoder cannot resume and fork in the same runtime launch.');
  if (options.fork !== undefined) {
    if (options.fork.boundary !== 'after' || !id(options.fork.source_native_session_id))
      throw error('NATIVE_FORK_UNAVAILABLE', 'Qoder ACP only supports whole-session branching after the latest completed turn.');
  }
  if (options.resume !== undefined && !id(options.resume)) throw error('INVALID_CONFIG', 'Invalid Qoder session identity.');
  if (!path.isAbsolute(options.cwd)) throw error('INVALID_CONFIG', 'Qoder requires an absolute owned runtime directory.');
  const executableArgs = options.executableArgs ?? [];
  if (executableArgs.some(value => BLOCKED_EXECUTABLE_ARGUMENT.test(value)))
    throw error('INVALID_CONFIG', 'Qoder runtime policy cannot be overridden by executable arguments.');
  const mcpServers = await servers(options);
  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');
  const child = spawn(options.executable, [...executableArgs, ...QODER_POLICY_ARGV], {
    cwd: options.cwd, env: options.env ?? process.env, shell: false,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const killChild = () => {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* fall through */ }
    }
    try { child.kill(); } catch {}
  };
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: unknown): void; timer?: ReturnType<typeof setTimeout> }>();
  const permissionReplies = new Map<string | number, { cancel(): void }>();
  let sequence = 0, closed = false, poisoned = false, closing: Promise<void> | undefined;
  let sessionId: string | undefined, session: ObjectValue = {}, initialized: ObjectValue = {};
  let currentModeId: string | undefined;
  let replaying = false;
  let initializing = true;
  let queueingSupported = false;
  let steeringUnsupported = false;
  /** The newest advertised option set; a notification can beat the `session/new` response. */
  let notifiedConfigOptions: unknown[] | undefined;
  const optionWaiters: Array<() => void> = [];
  const interjections = new Map<string, { text: string; result: Promise<NativeInterjectionResult> }>();
  type PromptFlight = { requestId: number; nativeId: string; promise: Promise<unknown>; settled: boolean; pendingSteer?: PromptFlight };
  type Turn = {
    options: QoderRuntimePrompt; abort: AbortController; done: Promise<QoderRuntimeResult>;
    kind: 'prompt'; cancelling: boolean; nativeInputId: string; flight?: PromptFlight;
    steeredIds: string[]; steerChain: Promise<void>; blockedTools: string[];
    toolNames: Map<string, string | null>; toolCallIds: Set<string>; startedAt: number;
    /** Diagnostic identity captured from the first frame that carried one. */
    toolFacts: Map<string, { tool: string | null; kind: string | null }>;
    /** Tool calls that reached the client as `session/request_permission`. */
    permitted: Set<string>; unattested: Set<string>;
    modeDrifts: number; fatal?: { code: string; message: string };
  };
  let active: Turn | undefined;
  let preparingPrompt = false;
  let configuring = false;
  const finishPending = (reason: unknown) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(reason); }
    pending.clear();
    for (const reply of permissionReplies.values()) reply.cancel();
    permissionReplies.clear();
  };
  let resolveClosed!: () => void;
  const processClosed = new Promise<void>(resolve => { resolveClosed = resolve; });
  child.once('close', () => { closed = true; finishPending(error('RUNTIME_TRANSPORT_LOST', 'Qoder ACP process closed without a confirmed result.')); resolveClosed(); });
  child.once('error', () => { poisoned = true; finishPending(error('AGENT_START_FAILED', 'Qoder ACP could not be started.')); });
  child.stderr.on('data', (chunk: Buffer) => options.stderr?.(chunk));
  child.stdin.on('error', () => { poisoned = true; finishPending(error('RUNTIME_TRANSPORT_LOST', 'Qoder ACP input channel closed.')); });
  const send = (frame: ObjectValue, submitted?: () => void) => {
    if (closed || poisoned || child.stdin.destroyed) throw error('RUNTIME_TRANSPORT_LOST', 'Qoder ACP is unavailable.');
    submitted?.();
    child.stdin.write(JSON.stringify(frame) + '\n');
  };
  const request = (method: string, params: ObjectValue, timeout = options.requestTimeoutMs ?? 30000,
    submitted?: (requestId: number) => void): Promise<unknown> => {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      const entry: { resolve(value: unknown): void; reject(reason: unknown): void; timer?: ReturnType<typeof setTimeout> } = { resolve, reject };
      if (timeout > 0) entry.timer = setTimeout(() => {
        pending.delete(requestId);
        poisoned = true;
        reject(error('ACP_REQUEST_TIMEOUT', 'Qoder ACP control request did not complete.'));
      }, timeout);
      pending.set(requestId, entry);
      try { send({ jsonrpc: '2.0', id: requestId, method, params }, () => submitted?.(requestId)); }
      catch (cause) { pending.delete(requestId); clearTimeout(entry.timer); reject(cause); }
    });
  };
  // Owned bridge servers as Qoder exposes their tools. The installed CLI names
  // deferred MCP tools `mcp__<server>__<tool>` in rawInput.toolName; the ACP
  // `mcp_<server>_<tool>` spelling is accepted for the same owned servers only.
  const bridgePrefixes = mcpServers.flatMap(server => {
    const safe = server.name.replace(/[^A-Za-z0-9_]/g, '_');
    return ['mcp_' + safe + '_', 'mcp__' + safe + '__'];
  });
  const bridgeToolName = (value: unknown): value is string => typeof value === 'string' &&
    bridgePrefixes.some(prefix => value.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}$/.test(value.slice(prefix.length)));
  // Never forward idle post-turn notifications to a stale startup `options.emit` closure.
  const emit = (value: ObjectValue) => (active ? active.options.emit : initializing ? options.emit : undefined)?.(value);
  const envelope = () => ({ provider: 'qoder', replay: replaying });
  const lifecycle = (event: string, extra: ObjectValue = {}) =>
    emit({ method: 'crossnode/qoder', params: { event, sessionId, ...extra }, crossnode: envelope() });
  const notifyCancel = () => {
    const turn = active;
    if (!turn || turn.cancelling) return;
    turn.cancelling = true;
    turn.abort.abort();
    try { send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); }
    catch { /* The prompt request retains the authoritative transport error. */ }
    for (const reply of permissionReplies.values()) reply.cancel();
  };
  const setDefaultMode = async () => {
    if (currentModeId === 'default') return;
    await request('session/set_mode', { sessionId, modeId: 'default' });
    currentModeId = 'default';
    if (record(session.modes)) session.modes.currentModeId = 'default';
  };
  /** A second drift inside one turn is fatal: the CLI is answering permissions itself. */
  const failTurnOnModeDrift = (turn: Turn, observed: string) => {
    if (turn.fatal) return;
    turn.fatal = { code: 'QODER_MODE_DRIFT', message: 'Qoder left the Crossnode-enforced default permission mode during this turn.' };
    lifecycle('mode_drift', { observed: label(observed), decision: 'turn_poisoned' });
    poisoned = true;
    try { send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch { /* transport already failed */ }
    finishPending(error(turn.fatal.code, turn.fatal.message));
  };
  const observeModeDrift = (observed: string) => {
    const turn = active;
    if (turn && turn.modeDrifts >= 1) { failTurnOnModeDrift(turn, observed); return; }
    if (turn) turn.modeDrifts++;
    lifecycle('mode_drift', { observed: label(observed), decision: 'mode_reset' });
    void setDefaultMode().catch(() => { /* The next prompt entry re-enforces the mode. */ });
  };
  const clientRequest = (frame: ObjectValue) => {
    const requestId = frame.id as string | number;
    const params = record(frame.params) ? frame.params : {};
    if (frame.method !== 'session/request_permission') {
      lifecycle('native_client_method_rejected', { method: label(frame.method) });
      send({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'Crossnode has not enabled this ACP client method.' } });
      return;
    }
    const turn = active;
    let answered = false;
    const answer = (outcome: ObjectValue) => {
      if (answered) return;
      answered = true; permissionReplies.delete(requestId);
      if (!closed && !poisoned) send({ jsonrpc: '2.0', id: requestId, result: { outcome } });
    };
    const cancel = () => answer({ outcome: 'cancelled' });
    const sessionMatches = params.sessionId === sessionId;
    if (!turn || turn.cancelling || !sessionMatches || !record(params.toolCall) ||
      !id(params.toolCall.toolCallId) || !Array.isArray(params.options)) {
      lifecycle('native_permission_cancelled', { toolCallId: record(params.toolCall) ? label(params.toolCall.toolCallId) : null,
        reason: !turn ? 'NO_ACTIVE_TURN' : turn.cancelling ? 'TURN_CANCELLING' : !sessionMatches ? 'SESSION_MISMATCH' : 'INVALID_REQUEST' });
      cancel(); return;
    }
    permissionReplies.set(requestId, { cancel });
    const toolCall = params.toolCall, toolCallId = toolCall.toolCallId as string; // validated by id() above
    turn.permitted.add(toolCallId);
    const offered = (params.options as unknown[]).map(entry => record(entry) ? label(entry.kind) : null);
    const option = (kind: string) => (params.options as unknown[])
      .find(entry => record(entry) && entry.kind === kind && id(entry.optionId)) as ObjectValue | undefined;
    // Fail closed: the call must be an owned bridge tool that this session
    // already announced under the same tool-call id, and must be a generic
    // (non file/shell/browser) call. Native Qoder tools can never borrow a Host grant.
    const announced = turn.toolNames.get(toolCallId);
    const name = toolTarget(toolCall);
    const bridgeTool = name !== null && bridgeToolName(name) && announced === name &&
      (toolCall.kind === undefined || toolCall.kind === 'other');
    const tool = toolLabel(toolCall);
    const allowOnce = bridgeTool ? option('allow_once') : undefined;
    if (allowOnce) {
      lifecycle('native_permission_allowed', { toolCallId, reason: 'CROSSNODE_BRIDGE', tool, offered, decision: 'allow_once' });
      answer({ outcome: 'selected', optionId: allowOnce.optionId });
      return;
    }
    // Record what was blocked so a turn that ends without an answer can be diagnosed from session events alone.
    const selected = option('reject_once');
    turn.blockedTools.push(tool ?? toolCallId);
    lifecycle('native_permission_blocked', { toolCallId,
      reason: bridgeTool ? 'NO_ALLOW_ONCE_OPTION' : name === null ? (tool ? 'CROSSNODE_ONLY' : 'UNIDENTIFIED_TOOL') : announced !== name ? 'NOT_ANNOUNCED' : 'CROSSNODE_ONLY',
      tool, kind: label(toolCall.kind), crossnode_bridge_tool: bridgeTool, offered,
      decision: selected ? 'reject_once' : 'cancelled' });
    if (selected) answer({ outcome: 'selected', optionId: selected.optionId });
    else cancel();
  };
  const receive = (value: unknown) => {
    if (!record(value) || value.jsonrpc !== '2.0') throw error('ACP_PROTOCOL_ERROR', 'Invalid Qoder ACP frame.');
    if (typeof value.method === 'string') {
      if (value.id !== undefined) {
        if (typeof value.id !== 'string' && typeof value.id !== 'number') throw error('ACP_PROTOCOL_ERROR', 'Invalid ACP request ID.');
        clientRequest(value); return;
      }
      if (value.method !== 'session/update') return;
      if (!record(value.params) || !id(value.params.sessionId) || !record(value.params.update))
        throw error('ACP_PROTOCOL_ERROR', 'Invalid ACP session update.');
      if (sessionId && value.params.sessionId !== sessionId) {
        // Qoder's subagent surface is unverified over ACP: a foreign native
        // context is never merged into this turn and never forwarded.
        lifecycle('foreign_session_update', { observed: label(value.params.sessionId) });
        return;
      }
      const update = value.params.update;
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        // Qoder advertises the reasoning-effort dimension (and re-lists it when
        // the model changes) through this notification, sometimes after the
        // `session/new` result. The payload is the complete current option set.
        notifiedConfigOptions = update.configOptions;
        session.configOptions = update.configOptions;
        for (const wake of optionWaiters.splice(0)) wake();
      }
      if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands))
        session.availableCommands = structuredClone(update.availableCommands);
      if (update.sessionUpdate === 'current_mode_update' && id(update.currentModeId)) {
        currentModeId = update.currentModeId;
        if (record(session.modes)) session.modes.currentModeId = update.currentModeId;
        if (update.currentModeId !== 'default' && !replaying) observeModeDrift(update.currentModeId);
      }
      // A tool call keeps the identity it was first announced with; a later
      // rename disqualifies it from bridge approval.
      if (active && !replaying && ['tool_call', 'tool_call_update'].includes(update.sessionUpdate as string) && id(update.toolCallId)) {
        active.toolCallIds.add(update.toolCallId);
        const target = toolTarget(update);
        if (target !== null) {
          const known = active.toolNames.get(update.toolCallId);
          if (known === undefined) active.toolNames.set(update.toolCallId, target);
          else if (known !== target) active.toolNames.set(update.toolCallId, null);
        }
        const announced = nativeToolLabel(update);
        const announcedKind = label(update.kind);
        const facts = active.toolFacts.get(update.toolCallId);
        if (!facts) active.toolFacts.set(update.toolCallId, { tool: announced, kind: announcedKind });
        else {
          if (facts.tool === null) facts.tool = announced;
          if (facts.kind === null) facts.kind = announcedKind;
        }
        // `--tools ""` removes Qoder's own file/shell built-ins, but its MCP
        // meta tools still execute on their own. Surface any tool that runs
        // without ever reaching this client's permission channel.
        if ((update.status === 'in_progress' || update.status === 'completed') &&
          !active.permitted.has(update.toolCallId) && !active.unattested.has(update.toolCallId)) {
          active.unattested.add(update.toolCallId);
          lifecycle('native_tool_without_permission', {
            toolCallId: update.toolCallId,
            tool: facts?.tool ?? announced, kind: facts?.kind ?? announcedKind, status: label(update.status),
          });
        }
      }
      emit({ ...value, crossnode: envelope() });
      return;
    }
    if (typeof value.id !== 'number') throw error('ACP_PROTOCOL_ERROR', 'Invalid Qoder ACP response ID.');
    const entry = pending.get(value.id);
    if (!entry) return; // A late control response cannot complete another request.
    pending.delete(value.id); clearTimeout(entry.timer);
    if (record(value.error)) {
      const errMsg = typeof value.error.message === 'string' ? value.error.message : '';
      const auth = (value.error.code === -32000 || value.error.code === -32001) && /auth|login|sign.?in/i.test(errMsg);
      entry.reject(Object.assign(
        error(auth ? 'AUTHENTICATION_REQUIRED' : 'ACP_RPC_ERROR',
          auth ? 'Qoder CLI login is required on the execution node.' : 'Qoder rejected the native request.'),
        { rpcCode: value.error.code },
      ));
    } else if ('result' in value) entry.resolve(value.result);
    else entry.reject(error('ACP_PROTOCOL_ERROR', 'Qoder response omitted its result.'));
  };
  const decoder = new StringDecoder('utf8');
  let fragments: string[] = [], fragmentBytes = 0;
  const limit = options.maxFrameBytes ?? 16 * 1024 * 1024;
  child.stdout.on('data', (chunk: Buffer) => {
    if (poisoned) return;
    try {
      const text = decoder.write(chunk);
      let start = 0;
      for (;;) {
        const end = text.indexOf('\n', start);
        const part = text.slice(start, end < 0 ? undefined : end);
        fragments.push(part); fragmentBytes += Buffer.byteLength(part);
        if (fragmentBytes > limit) throw error('ACP_FRAME_LIMIT', 'Qoder ACP frame exceeds the transport bound.');
        if (end < 0) break;
        const line = fragments.join('').trim(); fragments = []; fragmentBytes = 0;
        if (line) receive(JSON.parse(line));
        start = end + 1;
      }
    } catch (cause) {
      poisoned = true;
      finishPending(cause instanceof SyntaxError ? error('ACP_PROTOCOL_ERROR', 'Qoder ACP emitted non-JSON output.') : cause);
      killChild();
    }
  });
  const close = () => closing ??= (async () => {
    if (closed) return;
    notifyCancel();
    poisoned = true;
    finishPending(error('RUNTIME_CLOSED', 'Qoder runtime was closed.'));
    child.stdin.end();
    const timer = setTimeout(() => killChild(), 1000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(error('RUNTIME_TERMINATION_UNCONFIRMED', 'Qoder owned process termination could not be confirmed.')), 3000);
    });
    try { await Promise.race([processClosed, bounded]); }
    finally { clearTimeout(timer); clearTimeout(deadline); options.signal?.removeEventListener('abort', lifetimeAbort); }
  })();
  const lifetimeAbort = () => { void close(); };
  options.signal?.addEventListener('abort', lifetimeAbort, { once: true });

  const configOption = (category: string) => {
    const rows = Array.isArray(session.configOptions) ? session.configOptions : [];
    const option = rows.find(row => record(row) && row.category === category && row.type === 'select');
    return record(option) && Array.isArray(option.options) ? option : undefined;
  };
  const currentModel = () => {
    const option = configOption('model');
    return option && typeof option.currentValue === 'string' ? option.currentValue : undefined;
  };
  // Qoder's ACP surface reports no token counts, no quota and no title, so the
  // transcript it writes is the only source for all three. Reads are serialized
  // because they share one incremental cursor.
  const transcriptCursor = newQoderSessionCursor();
  let transcriptRead: Promise<QoderSessionReading | null> = Promise.resolve(null);
  const readTranscript = (signal?: AbortSignal) => {
    const next = transcriptRead
      .then(() => (sessionId
        ? readQoderSession({
          nativeSessionId: sessionId,
          env: options.env ?? process.env,
          signal,
          cursor: transcriptCursor,
        })
        : null))
      .catch(() => null);
    transcriptRead = next;
    return next;
  };
  const collector = options.dashboard
    ? new QoderDashboardCollector({
      emit: update => options.dashboard!(update),
      sessionId: () => sessionId,
      model: currentModel,
    })
    : undefined;
  /** A transcript read never holds a turn open; a slow one still finishes in the background. */
  const readTranscriptBounded = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); });
    try { return await Promise.race([readTranscript(), timeout]); }
    finally { clearTimeout(timer); }
  };
  const scheduleTranscriptRetry = (reading: QoderSessionReading | null) => {
    // The CLI can flush its transcript just after the prompt result; read once more.
    if (reading && (reading.context_usage_ratio !== null || reading.credits !== null)) return;
    const timer = setTimeout(() => { void readTranscript().then(next => collector?.publish(next)); }, 1500);
    timer.unref?.();
  };
  const publishTranscript = async () => {
    const reading = await readTranscript();
    collector?.publish(reading);
    scheduleTranscriptRetry(reading);
  };
  /** A requested effort that is not advertised yet may still arrive as a notification. */
  const waitForEffortOption = async (signal: AbortSignal) => {
    const deadline = Date.now() + (options.configOptionWaitMs ?? 2000);
    for (;;) {
      if (configOption('thought_level') || poisoned || closed) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal.aborted) return;
      await new Promise<void>(resolve => {
        const wake = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          const index = optionWaiters.indexOf(wake);
          if (index >= 0) optionWaiters.splice(index, 1);
          resolve();
        }, remaining);
        optionWaiters.push(wake);
      });
    }
  };

  const configure = async (
    settings: { model?: string; reasoningEffort?: string; subagentPolicy?: 'off' | 'balanced' | 'aggressive' },
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    if (active || preparingPrompt || configuring || poisoned || closed) return false;
    configuring = true;
    try {
      if (settings.model !== undefined) {
        const option = configOption('model');
        if (!option || !id(option.id) || !(option.options as unknown[]).some(row => record(row) && row.value === settings.model)) return false;
        if (option.currentValue !== settings.model) {
          signal.throwIfAborted();
          const result = await request('session/set_config_option', { sessionId, configId: option.id, value: settings.model });
          if (record(result) && Array.isArray(result.configOptions)) session.configOptions = result.configOptions;
          else option.currentValue = settings.model;
        }
      }
      const effort = settings.reasoningEffort;
      if (effort === undefined || effort === '') return true;
      // The advertised effort dimension is per-model and can disappear entirely,
      // so it is always re-read after the model above has been applied.
      signal.throwIfAborted();
      await waitForEffortOption(signal);
      const option = configOption('thought_level');
      if (!option || !id(option.id) || !(option.options as unknown[]).some(row => record(row) && row.value === effort)) return false;
      if (option.currentValue === effort) return true;
      signal.throwIfAborted();
      const result = await request('session/set_config_option', { sessionId, configId: option.id, value: effort });
      if (record(result) && Array.isArray(result.configOptions)) session.configOptions = result.configOptions;
      else option.currentValue = effort;
      signal.throwIfAborted();
      return true;
    } finally { configuring = false; }
  };

  try {
    options.progress?.('initializing_agent');
    const init = await request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'crossnode', version: '0.1.0' },
    });
    if (!record(init) || init.protocolVersion !== 1 || !record(init.agentCapabilities))
      throw error('ACP_PROTOCOL_UNSUPPORTED', 'Qoder did not negotiate ACP v1.');
    if (!record(init.agentInfo) || init.agentInfo.name !== QODER_AGENT_NAME || !isSupportedQoderVersion(init.agentInfo.version))
      throw error('QODER_VERSION_UNVERIFIED', 'Crossnode has verified Qoder CLI CN 1.1.107 or newer only; the selected executable was not changed or upgraded.');
    initialized = init;
    const agentCapabilities = initialized.agentCapabilities as ObjectValue;
    const sessionCapabilities = record(agentCapabilities.sessionCapabilities) ? agentCapabilities.sessionCapabilities : {};
    queueingSupported = record(agentCapabilities._meta) && record(agentCapabilities._meta.qoder) &&
      agentCapabilities._meta.qoder.promptQueueing === true;
    if (options.resume && agentCapabilities.loadSession !== true)
      throw error('NATIVE_RESUME_UNAVAILABLE', 'Qoder did not advertise exact-session loading.');
    if (options.fork && !record(sessionCapabilities.fork))
      throw error('NATIVE_FORK_UNAVAILABLE', 'Installed Qoder CLI does not advertise ACP session/fork.');
    sessionId = options.resume;
    replaying = !!options.resume;
    if (replaying) options.progress?.('restoring_session');
    else if (options.fork) options.progress?.('forking_session');
    let created: unknown;
    try {
      created = await request(
        options.fork ? 'session/fork' : options.resume ? 'session/load' : 'session/new',
        {
          ...(options.fork
            ? { sessionId: options.fork.source_native_session_id }
            : options.resume
              ? { sessionId: options.resume }
              : {}),
          cwd: options.cwd,
          mcpServers,
        },
      );
    } catch (cause) {
      if (options.fork && record(cause) && cause.code === 'ACP_RPC_ERROR') {
        if (cause.rpcCode === -32601)
          throw error('NATIVE_FORK_UNAVAILABLE', 'Installed Qoder CLI does not implement ACP session/fork.');
        if (cause.rpcCode === -32002)
          throw error('NATIVE_FORK_UNAVAILABLE', 'Source Qoder native session was not found on the execution node.');
      }
      throw cause;
    }
    replaying = false;
    if (options.fork) {
      if (!record(created) || !id(created.sessionId) || created.sessionId === options.fork.source_native_session_id)
        throw error('NATIVE_SESSION_MISMATCH', 'Qoder did not confirm a distinct forked native session.');
    } else if (!record(created) || (!options.resume && !id(created.sessionId)) ||
      (created.sessionId !== undefined && options.resume && created.sessionId !== options.resume)) {
      throw error('NATIVE_SESSION_MISMATCH', 'Qoder did not confirm the requested native context.');
    }
    const announcedCommands = session.availableCommands;
    const announcedOptions = notifiedConfigOptions;
    session = created as ObjectValue;
    sessionId = options.resume ?? (created as ObjectValue).sessionId as string;
    if (Array.isArray(announcedCommands)) session.availableCommands = announcedCommands;
    // A `config_option_update` can be emitted before the creation result lands;
    // it is the CLI's newest advertised option set and must not be overwritten.
    if (Array.isArray(announcedOptions)) session.configOptions = announcedOptions;
    // Only `default` still routes every tool call through this client.
    currentModeId = record(session.modes) && id(session.modes.currentModeId) ? session.modes.currentModeId : undefined;
    if (record(session.modes) && Array.isArray(session.modes.availableModes) &&
      !session.modes.availableModes.some(mode => record(mode) && mode.id === 'default'))
      throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder did not advertise the Crossnode-enforced default permission mode.');
    await setDefaultMode();
    const startupSignal = options.signal ?? new AbortController().signal;
    if (!await configure({ model: options.model }, startupSignal))
      throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder did not advertise the selected model.');
    if (!await configure({ reasoningEffort: options.reasoningEffort }, startupSignal))
      throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder did not advertise the selected reasoning effort.');
    options.signal?.throwIfAborted();
  } catch (cause) {
    await close();
    throw cause;
  }
  initializing = false;
  // A resumed or forked session already has a transcript to report from.
  void publishTranscript();

  const startPromptFlight = (promptBlocks: unknown[], onSubmitted?: (requestId: number) => void): { flight: PromptFlight; written: boolean } => {
    let capturedId = 0;
    let written = false;
    const raw = request('session/prompt', { sessionId, prompt: promptBlocks }, 0, requestId => {
      capturedId = requestId;
      written = true;
      onSubmitted?.(requestId);
    });
    const flight: PromptFlight = {
      requestId: capturedId,
      nativeId: capturedId ? 'qoder-prompt:' + capturedId : '',
      promise: raw,
      settled: false,
    };
    raw.then(() => { flight.settled = true; }, () => { flight.settled = true; });
    return { flight, written };
  };
  const turnCancelledMessageIds = (turn: Turn): string[] => [turn.nativeInputId, ...turn.steeredIds].filter(Boolean);

  return {
    get alive() { return !closed && !poisoned; },
    get sessionId() { return sessionId; },
    get nativeSession() { return structuredClone(session); },
    // No `compact` slash command exists and no plan mode is offered.
    get capabilities() { return { compact: false, plan: false }; },
    get interjectionCapability(): NativeInterjectionCapability {
      if (!queueingSupported || steeringUnsupported) return { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' };
      if (closed || closing || poisoned) return { supported: false, reason: 'NO_ACTIVE_TURN' };
      if (active && active.cancelling) return { supported: false, reason: 'NO_ACTIVE_TURN' };
      return { supported: true };
    },
    configureTurn: configure,
    async readMetadata(selection, signal) {
      if (!selection?.title || !sessionId || closed || poisoned) return undefined;
      const reading = await readTranscript(signal);
      const title = normalizeNativeTitle(reading?.title ?? null);
      return title
        ? { source: 'qoder_session_store', native_session_id: sessionId, title: { value: title, source: 'provider' } }
        : undefined;
    },
    async interject(input) {
      const prior = interjections.get(input.id);
      if (prior) return prior.text === input.text ? prior.result : rejectedInterjection('IDEMPOTENCY_CONFLICT');
      if (input.signal.aborted) return rejectedInterjection('CANCELLED');
      if (!input.id || !input.text.trim() || input.text.length > 100000) return rejectedInterjection('INVALID_INPUT');
      if (extractSlashCommand(input.text)) return rejectedInterjection('INVALID_INPUT');
      if (!queueingSupported || steeringUnsupported) return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
      const turn = active;
      if (closed || closing || poisoned || !turn || turn.cancelling || turn.kind !== 'prompt')
        return rejectedInterjection(turn && turn.kind !== 'prompt' ? 'CONTROL_IN_PROGRESS' : 'NO_ACTIVE_TURN');
      if (!sessionId || !turn.flight || turn.flight.settled) return rejectedInterjection('TURN_NOT_READY');
      if (turn.steeredIds.length >= 63 || interjections.size >= 256) return rejectedInterjection('INTERJECTION_LIMIT');
      // Serialize concurrent steer handshakes so each observes the confirmed live flight.
      const runSteer = async (): Promise<NativeInterjectionResult> => {
        if (input.signal.aborted) return rejectedInterjection('CANCELLED');
        if (!queueingSupported || steeringUnsupported) return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
        if (closed || closing || poisoned || active !== turn || turn.cancelling || turn.kind !== 'prompt')
          return rejectedInterjection('NO_ACTIVE_TURN');
        const prevFlight = turn.flight;
        if (!sessionId || !prevFlight || prevFlight.settled || prevFlight.pendingSteer) return rejectedInterjection('TURN_NOT_READY');
        if (turn.steeredIds.length >= 63) return rejectedInterjection('INTERJECTION_LIMIT');
        const { flight: steerFlight, written } = startPromptFlight([{ type: 'text', text: input.text }]);
        if (!written) return rejectedInterjection('NO_ACTIVE_TURN');
        void steerFlight.promise.catch(() => {});
        const clearUnconfirmedSteer = () => {
          if (!prevFlight.settled && prevFlight.pendingSteer === steerFlight) prevFlight.pendingSteer = undefined;
        };
        prevFlight.pendingSteer = steerFlight;
        type SteerOutcome =
          | { kind: 'prev_resolved'; value: unknown }
          | { kind: 'prev_rejected'; error: unknown }
          | { kind: 'steer_resolved'; value: unknown }
          | { kind: 'steer_rejected'; error: unknown }
          | { kind: 'timeout' };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<SteerOutcome>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), options.interjectionTimeoutMs ?? 15000);
        });
        const race = Promise.race<SteerOutcome>([
          prevFlight.promise.then(value => ({ kind: 'prev_resolved', value }), cause => ({ kind: 'prev_rejected', error: cause })),
          steerFlight.promise.then(value => ({ kind: 'steer_resolved', value }), cause => ({ kind: 'steer_rejected', error: cause })),
          timeout,
        ]);
        try {
          const outcome = await awaitInterjectionReceipt(race, input.signal);
          if (outcome.kind === 'steer_rejected') {
            const rpcCode = (outcome.error as { rpcCode?: unknown })?.rpcCode;
            clearUnconfirmedSteer();
            if (rpcCode === -32601) { steeringUnsupported = true; return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED'); }
            if (typeof rpcCode === 'number') return rejectedInterjection('NATIVE_INPUT_REJECTED');
            return { status: 'unknown', delivery: 'native_queue', native_message_id: steerFlight.nativeId, reason: 'NATIVE_RECEIPT_UNCONFIRMED' };
          }
          if ((outcome.kind === 'prev_resolved' || outcome.kind === 'steer_resolved') &&
            record(outcome.value) && outcome.value.stopReason === 'end_turn') {
            turn.flight = steerFlight;
            turn.steeredIds.push(steerFlight.nativeId);
            lifecycle('interjection_accepted', { nativeInputId: steerFlight.nativeId, interjectionId: input.id });
            // Qoder queues the second prompt behind the live turn (`_meta.qoder.promptQueueing`).
            return { status: 'accepted', delivery: 'native_queue', native_message_id: steerFlight.nativeId };
          }
          if (outcome.kind === 'timeout') clearUnconfirmedSteer();
          return { status: 'unknown', delivery: 'native_queue', native_message_id: steerFlight.nativeId, reason: 'NATIVE_RECEIPT_UNCONFIRMED' };
        } catch {
          clearUnconfirmedSteer();
          return { status: 'unknown', delivery: 'native_queue', native_message_id: steerFlight.nativeId, reason: 'NATIVE_RECEIPT_UNCONFIRMED' };
        } finally { clearTimeout(timer); }
      };
      const result = turn.steerChain.then(runSteer, runSteer);
      turn.steerChain = result.then(() => undefined, () => undefined);
      interjections.set(input.id, { text: input.text, result });
      return result;
    },
    async stopSubagent(_nativeId, signal) {
      signal?.throwIfAborted();
      // Qoder's ACP surface exposes no subagent observer and no per-child stop.
      throw error('SUBAGENT_UNAVAILABLE', 'Qoder ACP exposes no subagent control.');
    },
    async interruptCurrent(signal) {
      const turn = active;
      if (!turn) return { status: 'idle', reusable: !closed && !poisoned, sessionId: sessionId ?? null, cancelledMessageIds: [] };
      signal?.throwIfAborted(); notifyCancel();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.interruptTimeoutMs ?? 5000); });
      try {
        const result = await Promise.race([turn.done.catch(() => null), timeout]);
        return result?.status === 'cancelled' && !closed && !poisoned ?
          { status: 'stopped', reusable: true, sessionId: sessionId ?? null, cancelledMessageIds: turnCancelledMessageIds(turn) } :
          { status: 'unconfirmed', reusable: false, sessionId: sessionId ?? null, cancelledMessageIds: [], reason: 'NATIVE_CANCEL_UNCONFIRMED' };
      } finally { clearTimeout(timer); }
    },
    async prompt(input) {
      input.signal.throwIfAborted();
      if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Qoder runtime is unavailable.');
      if (active) throw error('CONVERSATION_BUSY', 'Qoder already has an active prompt.');
      if (preparingPrompt || configuring) throw error('CONVERSATION_BUSY', 'Qoder is preparing another prompt or configuration.');
      preparingPrompt = true;
      try {
        const controls = input.nativeControls ?? options.nativeControls;
        if (controls?.provider && controls.provider !== 'qoder') throw error('INVALID_CONFIG', 'Native settings belong to another Agent.');
        if (input.nativeGoal !== undefined) throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder native goals are not supported.');
        // Crossnode enables no Qoder slash command: `goal`, `rewind`, `batch` and
        // the rest would run native CLI behaviour outside the owned turn.
        const leadingSlash = extractSlashCommand(input.prompt);
        if (leadingSlash) throw error('QODER_SLASH_COMMAND_UNSUPPORTED', `Qoder slash command /${leadingSlash} is not enabled in Crossnode.`);
        if (input.mode === 'plan') throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder ACP does not expose a native plan mode.');
        const selectedPermission = input.nativeControls?.permission_mode ?? options.nativeControls?.permission_mode;
        if (selectedPermission !== undefined && selectedPermission !== 'default')
          throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder native auto-approval modes are not enabled in Crossnode.');
        await setDefaultMode();
        input.signal.throwIfAborted();
        const blocks: unknown[] = [{ type: 'text', text: input.prompt }];
        if (input.images?.length) {
          if (!record(initialized.agentCapabilities) || !record(initialized.agentCapabilities.promptCapabilities) ||
            initialized.agentCapabilities.promptCapabilities.image !== true)
            throw error('IMAGE_INPUT_UNSUPPORTED', 'Qoder did not advertise image prompts.');
          const imageLimits = imageLimitsForProvider('qoder');
          const maxImageTotal = Math.min(imageLimits.maxMessageImageBytes, attachmentTransportLimits.imageTotalBytes);
          let imageBytes = 0;
          for (const image of input.images) {
            if (!imageLimits.mediaTypes.includes(image.mime_type) || !isCanonicalBase64(image.image_base64))
              throw error('INVALID_CONFIG', 'Invalid Qoder image input.');
            const bytes = Buffer.from(image.image_base64, 'base64'); imageBytes += bytes.length;
            if (bytes.length !== image.bytes || bytes.length > imageLimits.maxImageBytes || imageBytes > maxImageTotal ||
              'sha256:' + createHash('sha256').update(bytes).digest('hex') !== image.sha256)
              throw error('INVALID_CONFIG', 'Qoder image failed byte, hash or transport validation.');
            blocks.push({ type: 'image', mimeType: image.mime_type, data: image.image_base64 });
          }
        }
        let resolveDone!: (result: QoderRuntimeResult) => void, rejectDone!: (cause: unknown) => void;
        const done = new Promise<QoderRuntimeResult>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        void done.catch(() => {});
        const startedAt = Date.now();
        const turn: Turn = {
          options: input, abort: new AbortController(), done, kind: 'prompt', cancelling: false,
          nativeInputId: '', steeredIds: [], steerChain: Promise.resolve(), blockedTools: [],
          toolNames: new Map(), toolCallIds: new Set(), startedAt, modeDrifts: 0,
          toolFacts: new Map(), permitted: new Set(), unattested: new Set(),
        };
        active = turn;
        preparingPrompt = false;
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          notifyCancel();
          cancelTimer = setTimeout(() => {
            if (active !== turn) return;
            poisoned = true; finishPending(error('NATIVE_CANCEL_UNCONFIRMED', 'Qoder did not confirm cancellation.'));
          }, options.interruptTimeoutMs ?? 5000);
        };
        input.signal.addEventListener('abort', abort, { once: true });
        lifecycle('session_started');
        try {
          let currentFlight = startPromptFlight(blocks, requestId => {
            turn.nativeInputId = 'qoder-prompt:' + requestId;
            input.onSubmissionStarted?.();
            lifecycle('turn_started', { nativeInputId: turn.nativeInputId });
          }).flight;
          turn.flight = currentFlight;
          let response: unknown;
          for (;;) {
            try {
              response = await currentFlight.promise;
              currentFlight.settled = true;
            } catch (flightCause) {
              if (turn.fatal) { response = { stopReason: 'error' }; break; }
              throw flightCause;
            }
            if (currentFlight.pendingSteer) {
              const nextFlight = currentFlight.pendingSteer;
              if (turn.cancelling && !nextFlight.settled) {
                try { send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); }
                catch { /* The pending prompt retains any authoritative transport error. */ }
              }
              currentFlight = nextFlight;
              continue;
            }
            break;
          }
          if (turn.flight === currentFlight) turn.flight = undefined;
          if (!record(response) || !id(response.stopReason)) throw error('ACP_PROTOCOL_ERROR', 'Qoder omitted the prompt stop reason.');
          const stopReason = response.stopReason as string;
          const status: 'completed' | 'cancelled' | 'failed' | 'unverified' = turn.fatal ? 'failed'
            : stopReason === 'end_turn' ? 'completed' : stopReason === 'cancelled' ? 'cancelled' : 'unverified';
          const reusable = status !== 'unverified' && !turn.fatal && !poisoned && !closed;
          if (!reusable) poisoned = true;
          // Qoder's own title and readings exist only in its transcript, so they are
          // read while this turn can still emit them.
          const reading = await readTranscriptBounded();
          if (reading?.title) lifecycle('native_title', { title: reading.title });
          collector?.publish(reading);
          scheduleTranscriptRetry(reading);
          lifecycle('turn_finished', {
            status,
            stopReason,
            ...(turn.fatal ? { error: turn.fatal } : {}),
            metrics: {
              durationMs: Math.max(0, Date.now() - turn.startedAt),
              toolCalls: turn.toolCallIds.size,
            },
            ...(turn.blockedTools.length ? { blockedTools: turn.blockedTools.slice(0, 20) } : {}),
          });
          const final: QoderRuntimeResult = { status, sessionId: sessionId ?? null, reusable,
            ...(status === 'cancelled' ? { interrupt_receipt: { cancelled_message_ids: turnCancelledMessageIds(turn), native_input_id: turn.nativeInputId } } : {}) };
          resolveDone(final); return final;
        } catch (cause) {
          rejectDone(cause); throw cause;
        } finally {
          clearTimeout(cancelTimer); input.signal.removeEventListener('abort', abort);
          turn.abort.abort();
          for (const reply of permissionReplies.values()) reply.cancel();
          if (active === turn) active = undefined;
        }
      } finally { preparingPrompt = false; }
    },
    async control(input) {
      input.signal.throwIfAborted();
      // No `compact` command exists on the Qoder ACP surface; never fake one.
      throw error('SESSION_CONTROL_UNSUPPORTED', 'Qoder ACP does not expose a native compaction control.');
    },
    close,
  };
}

/** Crossnode enables no Qoder slash command; a leading `/name` is refused instead of being forwarded raw. */
function extractSlashCommand(prompt: string): string | null {
  const match = prompt.match(LEADING_SLASH_COMMAND);
  return match ? match[1].toLowerCase() : null;
}
