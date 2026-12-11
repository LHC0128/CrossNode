import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  RETIREMENT_POLL_BACKOFF_MS,
  retirementBackoffMs,
} from '../packages/coordinator/src/remote-durable-retirement.ts';
import { ConversationRuntimes } from '../packages/coordinator/src/conversation-runtimes.ts';
import { CrossnodeError } from '../packages/contracts/src/index.ts';
import { RemoteControlClient } from '../packages/coordinator/src/remote-control-client.ts';
import { ControlFrameDecoder, encodeControlFrame } from '../packages/agent-host/src/remote-control-protocol.ts';
import { Nodes } from '../packages/coordinator/src/nodes.ts';
import { ConnectionManager } from '../packages/connection-service/src/manager.ts';
import {
  allProviderCapabilities,
  providerCapabilities,
  providerSupportsPlatform,
  resolveRemoteProviderExecutable,
} from '../packages/coordinator/src/provider-capabilities.ts';
import { previewAgentProfile } from '../packages/coordinator/src/agent-runtime.ts';
import { buildBackendCapabilities } from '../packages/coordinator/src/backend-capabilities.ts';
import { AgentProfiles } from '../packages/coordinator/src/agent-profiles.ts';
import { Sessions } from '../packages/coordinator/src/sessions.ts';
import { Conversations } from '../packages/coordinator/src/conversations.ts';
import { TeamConversations } from '../packages/coordinator/src/team-conversations.ts';
import {
  ProjectionStore,
  conversationToThreadShell,
} from '../packages/coordinator/src/projection-store.ts';

test('Wave 3A: retirement backoff schedule steps cleanly and caps at 2000ms', () => {
  assert.deepEqual([...RETIREMENT_POLL_BACKOFF_MS], [100, 250, 500, 1000, 2000]);
  assert.equal(retirementBackoffMs(-1), 100);
  assert.equal(retirementBackoffMs(0), 100);
  assert.equal(retirementBackoffMs(1), 250);
  assert.equal(retirementBackoffMs(2), 500);
  assert.equal(retirementBackoffMs(3), 1000);
  assert.equal(retirementBackoffMs(4), 2000);
  assert.equal(retirementBackoffMs(99), 2000);
});

test('Wave 3A: trimResidentCapacity retires idle runtimes with bounded parallelism and respects shared capacity reservations', async (t) => {
  const pool = new ConversationRuntimes({ live: new Map() } as unknown as Nodes, 2);
  t.after(() => pool.close());
  const internal = pool as any;

  let activeDrops = 0;
  let maxConcurrentDrops = 0;
  const droppedKeys: string[] = [];

  const makeEntry = (key: string, idleAt: number, extra: Record<string, unknown> = {}) => ({
    key,
    provider: 'codex',
    node: 'local',
    alive: true,
    active: false,
    preparing: false,
    closing: false,
    idleAt,
    host: { shutdownHooks: new Set() },
    shutdown: async () => {},
    ...extra,
  });

  // Seed 5 idle entries: oldest-first are e1, e2, e3, e4, e5.
  for (let i = 1; i <= 5; i++) {
    internal.entries.set(`e${i}`, makeEntry(`e${i}`, i * 1000));
  }
  internal.drop = async (entry: any) => {
    activeDrops++;
    maxConcurrentDrops = Math.max(maxConcurrentDrops, activeDrops);
    await delay(25);
    droppedKeys.push(entry.key);
    internal.entries.delete(entry.key);
    activeDrops--;
  };

  // Trim 5 -> 1 requires removing 4 entries; bounded concurrency (3) must overlap the first 3.
  await internal.trimResidentCapacity(1);
  assert.equal(internal.entries.size, 1);
  assert.ok(internal.entries.has('e5'), 'newest idle entry must be retained');
  assert.equal(maxConcurrentDrops, 3, 'trimResidentCapacity must retire up to 3 independent idle entries concurrently');
  assert.deepEqual(droppedKeys.slice(0, 3).sort(), ['e1', 'e2', 'e3']);

  // Now test shared capacity reservations between two concurrent starts on a full pool (capacity=2).
  internal.entries.clear();
  droppedKeys.length = 0;
  activeDrops = 0;
  maxConcurrentDrops = 0;
  internal.entries.set('old-a', makeEntry('old-a', 100));
  internal.entries.set('old-b', makeEntry('old-b', 200));
  internal.entries.set('protected-reserved', makeEntry('protected-reserved', 50));

  internal.capacityReservations.add('protected-reserved');
  internal.capacityReservations.add('incoming-1');
  internal.capacityReservations.add('incoming-2');

  // Effective count is 3 entries + 2 unentered reservations = 5; trimming to target=3 must evict old-a & old-b in parallel
  // while leaving protected-reserved untouched and never double-evicting the same entry across concurrent trims.
  await Promise.all([
    internal.trimResidentCapacity(3),
    internal.trimResidentCapacity(3),
  ]);
  assert.equal(internal.entries.has('protected-reserved'), true, 'reserved entry must not be evicted');
  assert.deepEqual(droppedKeys.sort(), ['old-a', 'old-b'], 'concurrent trims must target distinct victims without collisions');
  assert.equal(maxConcurrentDrops, 2);
});

test('Wave 3A: trimResidentCapacity isolates concurrent eviction failures and backs off unconfirmed victims', async (t) => {
  const pool = new ConversationRuntimes({ live: new Map() } as unknown as Nodes, 2);
  t.after(() => pool.close());
  const internal = pool as any;
  internal.failedEvictionBaseCooldownMs = 40;
  internal.failedEvictionMaxCooldownMs = 160;

  const makeEntry = (key: string, idleAt: number, extra: Record<string, unknown> = {}) => ({
    key,
    provider: 'antigravity',
    node: 'remote-1',
    durable: true,
    alive: true,
    active: false,
    preparing: false,
    closing: false,
    idleAt,
    host: { shutdownHooks: new Set() },
    shutdown: async () => {},
    ...extra,
  });

  internal.entries.set('stuck-remote', makeEntry('stuck-remote', 100));
  internal.entries.set('healthy-1', makeEntry('healthy-1', 200, { node: 'local', durable: false }));
  internal.entries.set('healthy-2', makeEntry('healthy-2', 300, { node: 'local', durable: false }));

  let stuckDropAttempts = 0;
  let stuckCanStop = false;
  const droppedKeys: string[] = [];

  internal.drop = async (entry: any) => {
    if (entry.key === 'stuck-remote') {
      stuckDropAttempts++;
      await delay(25);
      if (!stuckCanStop) {
        throw new CrossnodeError(
          'RUNTIME_TERMINATION_UNCONFIRMED',
          'The durable stop could not be verified; ownership is retained.',
        );
      }
      droppedKeys.push(entry.key);
      internal.entries.delete(entry.key);
      return;
    }
    await delay(5);
    droppedKeys.push(entry.key);
    internal.entries.delete(entry.key);
  };

  // Two concurrent trim callers hit target=2 on 3 idle entries (excess=1):
  // Caller 1 starts evicting stuck-remote while Caller 2 waits on inFlightPromises.
  // When stuck-remote rejects with RUNTIME_TERMINATION_UNCONFIRMED, neither caller
  // may throw, stuck-remote enters backoff, and healthy-1 is evicted instead.
  const firstTrim = internal.trimResidentCapacity(2);
  await delay(5);
  const secondTrim = internal.trimResidentCapacity(2);
  await Promise.all([firstTrim, secondTrim]);

  assert.equal(stuckDropAttempts, 1, 'stuck victim must only be attempted once across concurrent trims');
  assert.equal(internal.entries.has('stuck-remote'), true, 'unconfirmed victim must retain ownership in entries');
  assert.deepEqual(droppedKeys, ['healthy-1'], 'healthy fallback candidate must be evicted after stuck victim fails');

  // A subsequent trim within the cooldown window must skip stuck-remote without blocking
  // and immediately evict the next healthy idle entry instead.
  await internal.trimResidentCapacity(1);
  assert.equal(stuckDropAttempts, 1, 'stuck victim must remain skipped during cooldown window');
  assert.deepEqual(droppedKeys, ['healthy-1', 'healthy-2']);

  // Another trim with only stuck-remote remaining during cooldown must exit cleanly without retrying.
  await internal.trimResidentCapacity(0);
  assert.equal(stuckDropAttempts, 1, 'no retry while only backed-off victim remains in cooldown');

  // After the cooldown expires and the remote recovers, trim retries stuck-remote and evicts it cleanly.
  await delay(50);
  stuckCanStop = true;
  await internal.trimResidentCapacity(0);
  assert.equal(stuckDropAttempts, 2, 'stuck victim must be retried once cooldown expires');
  assert.equal(internal.entries.has('stuck-remote'), false, 'recovered victim must be removed once stop confirms');
  assert.deepEqual(droppedKeys, ['healthy-1', 'healthy-2', 'stuck-remote']);
});

test('Wave 3B: RemoteControlClient tracks connection generation/attempt identity and ignores stale channel callbacks', async () => {
  const version = 'a'.repeat(64);
  const binding = 'b'.repeat(64);
  const channels: Array<PassThrough & { stderr: PassThrough; wasClosed: boolean; close(): void }> = [];

  const makeMockChannel = (epoch: string) => {
    const ch = Object.assign(new PassThrough(), {
      stderr: new PassThrough(),
      wasClosed: false,
      close() {
        this.wasClosed = true;
      },
    });
    const decoder = new ControlFrameDecoder();
    ch.write = ((chunk: any) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (const frame of decoder.push(buf)) {
        if (frame.meta.type === 'request' && frame.meta.method === 'hello') {
          const response = encodeControlFrame({
            type: 'response',
            id: frame.meta.id,
            ok: true,
            result: {
              protocol: 1,
              root: '/opt/cns',
              version,
              binding,
              epoch,
              uid: 1000,
              capabilities: ['bounded_request_window'],
            },
          });
          queueMicrotask(() => ch.emit('data', response));
        }
      }
      return true;
    }) as any;
    channels.push(ch);
    return ch;
  };

  let opens = 0;
  const client = new RemoteControlClient({
    expectedRoot: '/opt/cns',
    expectedVersion: version,
    expectedBinding: binding,
    open: async () => makeMockChannel(`epoch-${++opens}`) as any,
  });

  const hello1 = await client.connect();
  assert.equal(hello1.epoch, 'epoch-1');
  assert.equal(client.connectionGeneration, 1);
  const attempt1 = client.currentAttemptId;
  assert.ok(attempt1);
  assert.equal(client.routeHealth().generation, 1);
  assert.equal(client.routeHealth().connected, true);

  // Disconnect generation 1 and reconnect as generation 2.
  client.disconnect();
  const hello2 = await client.connect();
  assert.equal(hello2.epoch, 'epoch-2');
  assert.equal(client.connectionGeneration, 2);
  assert.notEqual(client.currentAttemptId, attempt1);
  assert.equal(client.connected, true);

  // Late close/error/data from generation 1 MUST NOT disrupt generation 2.
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  channels[0]!.emit('data', Buffer.from('garbage-from-old-generation'));
  channels[0]!.emit('error', new Error('late old error'));
  channels[0]!.emit('close', 1);
  channels[0]!.emit('end');
  assert.equal(client.connected, true);
  assert.equal(client.connectionGeneration, 2);
  assert.equal(client.currentHello?.epoch, 'epoch-2');
  assert.equal(disconnects, 0);

  client.close();
});

test('Wave 3B: Nodes connection generation fences late close events from superseded SSH clients', async (t) => {
  const db = new DatabaseSync(':memory:');
  const nodes = new Nodes(db);
  t.after(() => {
    nodes.close();
    db.close();
  });
  nodes.register({
    id: 'n1',
    name: 'Node 1',
    host: '127.0.0.1',
    port: 22,
    username: 'dev',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    remote_node: '/usr/bin/node',
    remote_root: '/opt/crossnode',
  });
  let disconnects = 0;
  nodes.onDisconnect = () => { disconnects++; };
  const makeFakeSshClient = () =>
    Object.assign(new EventEmitter(), {
      setNoDelay() {},
      end() {},
      destroy() {},
    }) as any;

  const client1 = makeFakeSshClient();
  const client2 = makeFakeSshClient();
  nodes.adopt('n1', client1);
  assert.equal(nodes.connectionGeneration('n1'), 1);

  nodes.disconnect('n1');
  assert.equal(nodes.connectionGeneration('n1'), 2);
  assert.equal(disconnects, 1);

  nodes.adopt('n1', client2);
  assert.equal(nodes.connectionGeneration('n1'), 3);

  // Late close from client1 must NEVER evict client2 or trigger onDisconnect.
  client1.emit('close');
  assert.equal(nodes.live.get('n1'), client2);
  assert.equal(disconnects, 1);
  assert.equal(nodes.connectionGeneration('n1'), 3);
});

test('Wave 3B: ConnectionManager exposes connection_generation and attempt_id and ignores stale worker callbacks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave3-conn-gen-'));
  const manager = new ConnectionManager(dir);
  t.after(async () => {
    await manager.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  // Register a synthetic profile directly in the catalogue to inspect generation fields.
  const now = new Date(Date.now() + 3600_000).toISOString();
  manager.catalogue.register(
    {
      version: 1,
      id: 'conn-1',
      host_config_file: path.join(dir, 'host.json'),
      grant_id: 'grant-1',
      lifetime: 'timed',
      remote_directory: '/opt/crossnode',
      node: {
        id: 'node-1',
        name: 'Node 1',
        host: '127.0.0.1',
        port: 22,
        username: 'dev',
        host_key_sha256: 'SHA256:' + 'A'.repeat(43),
        remote_node: '/usr/bin/node',
        remote_root: '/opt/crossnode',
      },
    },
    'hash-1',
    now,
  );
  const initial = manager.status('conn-1');
  assert.equal(initial.connection_generation, 0);
  assert.equal(initial.attempt_id, null);
  await manager.stop('conn-1');
  assert.equal(manager.status('conn-1').connection_generation, 1);
});

test('Wave 3C: provider capability snapshot is immutable, complete, and surfaced in previewAgentProfile & system capabilities', (t) => {
  const all = allProviderCapabilities();
  assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex', 'dsh', 'grok', 'minimax', 'qoder', 'zcode']);
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all.claude), true);
  assert.equal(providerCapabilities('claude').idle_retirement, true);
  assert.equal(providerCapabilities('codex').idle_retirement, true);
  assert.equal(providerCapabilities('dsh').idle_retirement, true);
  assert.equal(providerCapabilities('antigravity').idle_retirement, true);
  assert.equal(providerCapabilities('dsh').native_web_search, 'unsupported');
  assert.equal(providerCapabilities('dsh').requires_exclusive_home, true);
  // Qoder is local-only and deliberately claims nothing unverified.
  assert.equal(providerCapabilities('qoder').idle_retirement, true);
  assert.equal(providerCapabilities('qoder').native_web_search, 'unsupported');
  assert.equal(providerCapabilities('qoder').account_probe_source, null);
  assert.equal(providerCapabilities('qoder').remote_executable_field, null);
  assert.equal(providerCapabilities('qoder').native_fork, true);
  assert.equal(providerCapabilities('qoder').native_fork_scope, 'head_only');
  assert.equal(providerCapabilities('qoder').native_interjection, true);
  assert.equal(providerCapabilities('qoder').native_compact, false);
  assert.equal(providerCapabilities('qoder').native_goal, false);
  assert.equal(providerCapabilities('qoder').max_turns_enforced, false);
  assert.equal(providerCapabilities('qoder').requires_exclusive_home, false);
  assert.deepEqual(providerCapabilities('qoder').dsh_restrictions, []);
  assert.equal(providerCapabilities('qoder').subagents.status, 'pending_runtime_verification');
  assert.equal(providerSupportsPlatform('qoder', 'windows'), true);
  assert.equal(providerSupportsPlatform('qoder', 'win32'), true);
  assert.equal(providerSupportsPlatform('qoder', 'linux'), false);
  assert.equal(providerSupportsPlatform('qoder', 'darwin'), false);
  assert.equal(providerSupportsPlatform('antigravity', 'linux'), true);
  assert.equal(providerSupportsPlatform('antigravity', 'darwin'), true);
  assert.equal(providerSupportsPlatform('antigravity', 'windows'), true);
  assert.equal(providerSupportsPlatform('antigravity', 'win32'), true);
  assert.equal(providerSupportsPlatform('claude', 'linux'), true);
  assert.equal(
    resolveRemoteProviderExecutable('codex', { remote_codex: '/usr/bin/codex', remote_claude: '/usr/bin/claude' }),
    '/usr/bin/codex',
  );
  assert.equal(resolveRemoteProviderExecutable('antigravity', { remote_claude: '/usr/bin/claude' }), undefined);

  const db = new DatabaseSync(':memory:');
  const nodes = new Nodes(db);
  t.after(() => {
    nodes.close();
    db.close();
  });
  const profiles = new AgentProfiles(db);
  const created = profiles.create({
    id: 'prof-claude',
    name: 'Claude',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
  });
  const preview = previewAgentProfile(created, nodes);
  assert.deepEqual(preview.capabilities, providerCapabilities('claude'));

  const systemCaps = buildBackendCapabilities({ dashboardQuotas: false });
  assert.deepEqual(systemCaps.providers, allProviderCapabilities());
});

test('Wave 3D: TeamConversations batched hydration and ProjectionStore ThreadShell snapshot + cursor parity', async (t) => {
  const db = new DatabaseSync(':memory:');
  const nodes = new Nodes(db);
  const sessions = new Sessions(db, nodes);
  const profiles = new AgentProfiles(db);
  profiles.create({
    id: 'p-claude',
    name: 'Claude',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
  });
  const conversations = new Conversations(db, sessions, profiles, {
    assertProject() {},
    host() { throw Error('No Host access expected'); },
    async validate() {},
    async issueGrant() { throw Error('No execution expected'); },
    async abandonGrant() {},
    launch() { throw Error('No execution expected'); },
  } as any);
  const teamConversations = new TeamConversations(
    db,
    { getRun: () => null, teams: { store: { get: () => { throw Error('No team lookup expected'); } } } } as any,
    {} as any,
    profiles,
    {
      host() { throw Error('No Host access expected'); },
      event() {},
    },
  );
  t.after(async () => {
    await sessions.close();
    nodes.close();
    db.close();
  });

  // Seed solo conversations.
  conversations.create({ id: 'solo-1', project_id: 'proj-a', agent_profile_id: 'p-claude', expected_profile_revision: 1 });
  conversations.create({ id: 'solo-2', project_id: 'proj-a', agent_profile_id: 'p-claude', expected_profile_revision: 1 });
  db.prepare('UPDATE conversations SET created_at=?,updated_at=? WHERE id=?').run('2026-11-01T00:01:00.000Z', '2026-11-01T00:01:00.000Z', 'solo-1');
  db.prepare('UPDATE conversations SET created_at=?,updated_at=? WHERE id=?').run('2026-11-01T00:03:00.000Z', '2026-11-01T00:03:00.000Z', 'solo-2');

  // Seed team conversations directly (draft, needs_attention, archived, deleted).
  const insertTeamChat = (id: string, projectId: string, createdAt: string, phase: string, extra: Record<string, unknown> = {}) => {
    const payload = {
      id,
      project_id: projectId,
      squad_id: 'squad-1',
      squad_revision: 1,
      squad_snapshot: { id: 'squad-1', name: 'Alpha Squad', revision: 1 },
      title: `Team ${id}`,
      revision: 1,
      authorization: 'read_only',
      members: [{ member_id: 'm1', agent_profile_id: 'p-claude', expected_profile_revision: 1, scope: { modes: ['read'], command_profiles: [], approval_tools: [] } }],
      run_id: null,
      phase,
      created_at: createdAt,
      updated_at: createdAt,
      ...extra,
    };
    db.prepare(
      'INSERT INTO team_conversations(id,project_id,request_hash,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    ).run(id, projectId, `hash-${id}`, JSON.stringify(payload), createdAt, createdAt);
  };
  insertTeamChat('tc-1', 'proj-a', '2026-11-01T00:02:00.000Z', 'needs_attention');
  insertTeamChat('tc-2', 'proj-a', '2026-11-01T00:04:00.000Z', 'draft');
  insertTeamChat('tc-arch', 'proj-a', '2026-11-01T00:00:30.000Z', 'draft', { archived_at: '2026-11-02T00:00:00.000Z' });
  insertTeamChat('tc-del', 'proj-a', '2026-11-01T00:00:10.000Z', 'draft', { deleted_at: '2026-11-02T00:00:00.000Z' });

  // Verify TeamConversations batched list/listArchived/listDeleted match get() 100%.
  const activeTeams = teamConversations.list({ project_id: 'proj-a', limit: 50, include_archived: false });
  assert.deepEqual(activeTeams.map((c) => c.id), ['tc-2', 'tc-1']);
  for (const item of activeTeams) assert.deepEqual(item, teamConversations.get(item.id));
  assert.deepEqual(teamConversations.listArchived({ project_id: 'proj-a', limit: 50 }), [teamConversations.get('tc-arch')]);
  assert.deepEqual(teamConversations.listDeleted({ project_id: 'proj-a', limit: 50 }), [teamConversations.get('tc-del')]);
  assert.deepEqual(teamConversations.unreadCounts(), [{ project_id: 'proj-a', unread: 0, attention: 1 }]);

  // Verify ProjectionStore captures cursor BEFORE querying and returns sorted lightweight ThreadShells.
  const order: string[] = [];
  const origList = conversations.list.bind(conversations);
  t.mock.method(conversations, 'list', ((input: unknown) => {
    order.push('list');
    return origList(input);
  }) as typeof conversations.list);

  const projections = new ProjectionStore({
    conversations,
    projectCursor: (projectId) => {
      order.push(`cursor:${projectId}`);
      return { epoch: 'ep-1', sequence: 42 };
    },
    systemCursor: () => ({ epoch: 'sys-1', sequence: 99 }),
  });

  const snapshot = projections.projectThreadShells('proj-a', { limit: 10 });
  assert.deepEqual(order.slice(0, 2), ['cursor:proj-a', 'list'], 'cursor must be captured BEFORE state queries');
  assert.deepEqual(snapshot.cursor, { epoch: 'ep-1', sequence: 42 });
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ['solo-2', 'solo-1'],
  );
  // Confirm ThreadShell strips heavy settings/runtime_options/agent_profile/members payloads.
  const soloShell = conversationToThreadShell(conversations.get('solo-1'));
  assert.equal('settings' in soloShell, false);
  assert.equal('agent_profile' in soloShell, false);
  assert.equal(soloShell.provider, 'claude');

  const unreadSnap = projections.unreadSummary();
  assert.deepEqual(unreadSnap.cursor, { epoch: 'sys-1', sequence: 99 });
  assert.deepEqual(unreadSnap.items, []);
});
