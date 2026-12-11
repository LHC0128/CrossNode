import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  extensionDefinitionSchema,
  skillDefinitionSchema,
  mcpDefinitionSchema,
  extensionBindingSchema,
  extensionProcedures,
  MAX_SKILL_FILE_BYTES,
} from '../packages/extensions/src/contracts.ts';
import { ExtensionRegistry } from '../packages/extensions/src/registry.ts';
import { canonical, hash } from '../packages/p0-host/src/hash.ts';

const skill = {
  id: 'review-skill',
  kind: 'skill',
  metadata: { name: 'Review', description: 'Review a local project.', version: '1.0.0' },
  files: [{ path: 'SKILL.md', content: '# Review\nUse the authorized tools.', encoding: 'utf8' }],
} as const;
const mcp = {
  id: 'docs-mcp',
  kind: 'mcp',
  name: 'Documentation',
  node_id: 'local',
  transport: { type: 'http', url: 'https://docs.example.test/mcp' },
  allowed_tools: ['search', 'fetch'],
  trust: 'owner_trusted',
} as const;
const context = {
  project_id: 'project-a',
  session_id: 'session-a',
  agent_profile_id: 'agent-a',
  provider: 'codex',
} as const;
const globalBinding = {
  id: 'global-default',
  scope: { type: 'global' },
  allow: [skill.id, mcp.id],
} as const;

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const registry = new ExtensionRegistry(db);
  return { db, registry };
}
function seeded(t: TestContext) {
  const fixture = setup(t);
  fixture.registry.create(skill);
  fixture.registry.create(mcp);
  fixture.registry.createBinding(globalBinding);
  return fixture;
}

test('extension schemas distinguish skill resources from trusted MCP execution references', () => {
  const parsed = skillDefinitionSchema.parse(skill);
  assert.deepEqual(parsed.metadata.providers, [
    'claude',
    'codex',
    'dsh',
    'antigravity',
    'minimax',
    'zcode',
    'grok',
    'qoder',
  ]);
  assert.deepEqual(parsed.metadata.required_mcp_ids, []);
  assert.equal(parsed.enabled, true);
  assert.equal(mcpDefinitionSchema.parse(mcp).approval, 'never');
  assert.equal(extensionDefinitionSchema.safeParse({ ...mcp, kind: 'unknown' }).success, false);
  assert.equal(
    extensionDefinitionSchema.safeParse({ ...mcp, api_key: 'never-persist' }).success,
    false,
  );
  assert.equal(mcpDefinitionSchema.safeParse({ ...mcp, trust: 'sandboxed' }).success, false);
  assert.equal(mcpDefinitionSchema.safeParse({ ...mcp, allowed_tools: [] }).success, false);
  assert.equal(mcpDefinitionSchema.safeParse({ ...mcp, allowed_tools: ['*'] }).success, false);
  assert.equal(
    mcpDefinitionSchema.safeParse({ ...mcp, allowed_tools: ['search', 'search'] }).success,
    false,
  );
  assert.equal(Object.keys(extensionProcedures).length, 25);
  for (const schema of Object.values(extensionProcedures))
    assert.doesNotThrow(() => schema.toJSONSchema());
});

test('skill package retains complete UTF-8 resources and canonical binary assets without execution', () => {
  const binary = Buffer.from([0, 1, 2, 127, 255]);
  const parsed = skillDefinitionSchema.parse({
    ...skill,
    files: [
      ...skill.files,
      { path: 'references/review.md', content: '步骤\n', encoding: 'utf8' },
      { path: 'assets/pixel.png', content: binary.toString('base64'), encoding: 'base64' },
      {
        path: 'scripts/check.ps1',
        content: 'throw "Resource only, never execute"',
        encoding: 'utf8',
      },
    ],
  });
  assert.equal(parsed.files.length, 4);
  assert.deepEqual(Buffer.from(parsed.files[2].content, 'base64'), binary);
});

test('MCP timeout limits are explicit and preserve hashes of legacy definitions', (t) => {
  const legacy = mcpDefinitionSchema.parse(mcp);
  assert.equal(Object.hasOwn(legacy, 'startup_timeout_ms'), false);
  assert.equal(Object.hasOwn(legacy, 'call_timeout_ms'), false);
  const previousDefinition = { ...mcp, enabled: true, approval: 'never' };
  assert.equal(hash(canonical(legacy)), hash(canonical(previousDefinition)));
  for (const timeout of [100, 10000, 120000])
    assert.equal(
      mcpDefinitionSchema.parse({ ...mcp, startup_timeout_ms: timeout }).startup_timeout_ms,
      timeout,
    );
  for (const timeout of [100, 30000, 600000])
    assert.equal(
      mcpDefinitionSchema.parse({ ...mcp, call_timeout_ms: timeout }).call_timeout_ms,
      timeout,
    );
  for (const timeout of [0, 99, 120001, 1.5, NaN, Infinity, null])
    assert.equal(
      mcpDefinitionSchema.safeParse({ ...mcp, startup_timeout_ms: timeout }).success,
      false,
    );
  for (const timeout of [0, 99, 600001, 1.5, NaN, Infinity, null])
    assert.equal(
      mcpDefinitionSchema.safeParse({ ...mcp, call_timeout_ms: timeout }).success,
      false,
    );
  const { registry } = setup(t);
  const created = registry.create(mcp);
  assert.equal(created.definition_hash, hash(canonical(previousDefinition)));
  const updated = registry.update(mcp.id, 1, {
    ...mcp,
    startup_timeout_ms: 20000,
    call_timeout_ms: 120000,
  });
  assert.equal(updated.revision, 2);
  assert.notEqual(updated.definition_hash, created.definition_hash);
  assert.equal(registry.history(mcp.id)[1].definition_hash, created.definition_hash);
});

test('skill paths reject traversal, absolute paths, credentials, aliases and Windows hazards', () => {
  const paths = [
    '../secret',
    '/tmp/secret',
    'C:/secret',
    'refs\\secret',
    'a/../b',
    './a',
    'a//b',
    '.git/config',
    'x/.env',
    '.env.local',
    'auth.json',
    'x/credentials.json',
    '.ssh/config',
    'id_rsa',
    'secret.pem',
    'a:b',
    'a?b',
    'a*b',
    'a|b',
    'NUL',
    'x/COM1.txt',
    'x.',
    ' x',
    'x ',
    '%2e%2e/x',
    'a/%2F/x',
    'a\u0000b',
  ];
  for (const resourcePath of paths)
    assert.equal(
      skillDefinitionSchema.safeParse({
        ...skill,
        files: [...skill.files, { path: resourcePath, content: 'x', encoding: 'utf8' }],
      }).success,
      false,
      resourcePath,
    );
  for (const extras of [
    [{ path: 'skill.md', content: 'duplicate', encoding: 'utf8' }],
    [
      { path: 'refs', content: 'file', encoding: 'utf8' },
      { path: 'refs/a.md', content: 'child', encoding: 'utf8' },
    ],
    [{ path: 'assets/a.bin', content: 'YQ', encoding: 'base64' }],
    [{ path: 'assets/a.bin', content: 'YR==', encoding: 'base64' }],
  ])
    assert.equal(
      skillDefinitionSchema.safeParse({ ...skill, files: [...skill.files, ...extras] }).success,
      false,
    );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [{ path: 'SKILL.md', content: '', encoding: 'utf8' }],
    }).success,
    false,
  );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [{ path: 'SKILL.md', content: 'eA==', encoding: 'base64' }],
    }).success,
    false,
  );
});

test('skill limits use decoded bytes and reject oversized packages and file counts', () => {
  const file = {
    path: 'assets/a.bin',
    content: Buffer.alloc(MAX_SKILL_FILE_BYTES).toString('base64'),
    encoding: 'base64',
  };
  assert.equal(
    skillDefinitionSchema.safeParse({ ...skill, files: [...skill.files, file] }).success,
    true,
  );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [
        ...skill.files,
        { ...file, content: Buffer.alloc(MAX_SKILL_FILE_BYTES + 1).toString('base64') },
      ],
    }).success,
    false,
  );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [...skill.files, { path: 'large.txt', encoding: 'utf8', content: '界'.repeat(90000) }],
    }).success,
    false,
  );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [
        ...skill.files,
        ...Array.from({ length: 4 }, (_, i) => ({ ...file, path: `assets/${i}.bin` })),
      ],
    }).success,
    false,
  );
  assert.equal(
    skillDefinitionSchema.safeParse({
      ...skill,
      files: [
        ...skill.files,
        ...Array.from({ length: 128 }, (_, i) => ({
          path: `${i}.txt`,
          encoding: 'utf8',
          content: '',
        })),
      ],
    }).success,
    false,
  );
});

test('MCP transport accepts explicit paths and env references but rejects unsafe URLs and injection', () => {
  for (const url of [
    'https://example.test/mcp',
    'http://localhost:8080/mcp',
    'http://127.0.0.1:8080/mcp',
    'http://[::1]:8080/mcp',
  ])
    assert.equal(
      mcpDefinitionSchema.safeParse({
        ...mcp,
        transport: { type: 'http', url, bearer_token_env: 'DOCS_TOKEN' },
      }).success,
      true,
      url,
    );
  for (const url of [
    'http://example.test/mcp',
    'file:///tmp/mcp',
    'https://user:secret@example.test/mcp',
    'https://example.test/mcp?key=secret',
    'https://example.test/mcp#token',
  ])
    assert.equal(
      mcpDefinitionSchema.safeParse({ ...mcp, transport: { type: 'http', url } }).success,
      false,
      url,
    );
  const stdio = {
    type: 'stdio',
    command: 'C:\\Program Files\\node.exe',
    cwd: 'D:\\Project',
    args: ['server.mjs'],
    environment_keys: ['DOCS_TOKEN'],
  };
  assert.equal(mcpDefinitionSchema.safeParse({ ...mcp, transport: stdio }).success, true);
  for (const key of [
    'NODE_OPTIONS',
    'pythonpath',
    'HOME',
    'PATH',
    'LD_PRELOAD',
    'DSH_HOME',
    'CODEX_HOME',
    'CROSSNODE_OWNER_TOKEN',
  ])
    assert.equal(
      mcpDefinitionSchema.safeParse({ ...mcp, transport: { ...stdio, environment_keys: [key] } })
        .success,
      false,
      key,
    );
  for (const invalid of [
    { ...stdio, command: 'node' },
    { ...stdio, cwd: '.' },
    { ...stdio, environment: { TOKEN: 'secret' } },
    { ...stdio, environment_keys: ['TOKEN', 'token'] },
  ])
    assert.equal(mcpDefinitionSchema.safeParse({ ...mcp, transport: invalid }).success, false);
});

test('registry versions are immutable, optimistic, no-op aware and independent copies', (t) => {
  const { registry } = setup(t);
  const first = registry.create(skill);
  assert.equal(first.revision, 1);
  assert.equal(first.revocation_epoch, 0);
  assert.throws(() => registry.create(skill), { code: 'VERSION_CONFLICT' });
  assert.throws(() => registry.update(skill.id, 2, skill), { code: 'VERSION_CONFLICT' });
  assert.equal(registry.update(skill.id, 1, skill).revision, 1);
  const next = registry.update(skill.id, 1, {
    ...skill,
    metadata: { ...skill.metadata, version: '2.0.0' },
  });
  assert.equal(next.revision, 2);
  assert.equal(next.revocation_epoch, 0);
  assert.equal((registry.history(skill.id)[1].definition as any).metadata.version, '1.0.0');
  assert.throws(() => registry.update(skill.id, 2, { ...mcp, id: skill.id }), {
    code: 'INVALID_CONFIG',
  });
  assert.throws(() => registry.update(skill.id, 2, { ...skill, id: 'other' }));
  (next.definition as any).metadata.name = 'mutated client object';
  assert.equal((registry.get(skill.id).definition as any).metadata.name, 'Review');
  const archived = registry.archive(skill.id, 2);
  assert.equal(archived.revision, 3);
  assert.equal(archived.revocation_epoch, 1);
  assert.equal(registry.list().length, 0);
  assert.equal(registry.list({ include_archived: true }).length, 1);
  assert.throws(() => registry.update(skill.id, 3, skill), { code: 'EXTENSION_ARCHIVED' });
  assert.equal(registry.archive(skill.id, 3).revision, 3);
});

test('writes and immutable history roll back together, including inside an outer transaction', (t) => {
  const { db, registry } = setup(t);
  db.exec(
    "CREATE TRIGGER reject_history BEFORE INSERT ON extensions_revisions BEGIN SELECT RAISE(ABORT,'history rejected'); END;",
  );
  assert.throws(() => registry.create(skill));
  assert.equal(registry.list().length, 0);
  db.exec('DROP TRIGGER reject_history; BEGIN IMMEDIATE;');
  registry.create(skill);
  assert.equal(registry.list().length, 1);
  db.exec('ROLLBACK');
  assert.equal(registry.list().length, 0);
});

test('resolve unions scopes, applies denial first and does not let a selection grant itself', (t) => {
  const { registry } = seeded(t);
  registry.create({ ...skill, id: 'agent-skill' });
  registry.create({ ...skill, id: 'other-project-skill' });
  registry.createBinding({
    id: 'agent-binding',
    scope: { type: 'agent', target_id: context.agent_profile_id },
    allow: ['agent-skill'],
  });
  registry.createBinding({
    id: 'other-project',
    scope: { type: 'project', target_id: 'other' },
    allow: ['other-project-skill'],
  });
  registry.createBinding({
    id: 'session-deny',
    scope: { type: 'session', target_id: context.session_id },
    deny: [mcp.id],
  });
  const resolved = registry.resolve(context);
  assert.deepEqual(resolved.blocking_issues, []);
  assert.deepEqual(
    resolved.snapshot!.extensions.map((v) => v.definition.id),
    ['agent-skill', skill.id],
  );
  assert.deepEqual(resolved.snapshot!.denied_ids, [mcp.id]);
  assert.deepEqual(registry.resolve({ ...context, extension_ids: [] }).snapshot!.extensions, []);
  assert.equal(
    registry.resolve({ ...context, extension_ids: [mcp.id] }).blocking_issues[0].code,
    'EXTENSION_DENIED',
  );
  assert.equal(
    registry.resolve({ ...context, extension_ids: ['other-project-skill'] }).blocking_issues[0]
      .code,
    'EXTENSION_NOT_GRANTED',
  );
  assert.equal(
    registry.resolve({ ...context, disabled_extension_ids: [skill.id, 'agent-skill'] }).snapshot!
      .extensions.length,
    0,
  );
  assert.deepEqual(registry.validateSnapshot(resolved.snapshot), resolved.snapshot);
});

test('skill dependency and provider preflight blocks missing, denied, wrong-kind and incompatible extensions', (t) => {
  const { registry } = seeded(t);
  const dependent = {
    ...skill,
    metadata: { ...skill.metadata, required_mcp_ids: [mcp.id], providers: ['codex'] },
  };
  registry.update(skill.id, 1, dependent);
  assert.deepEqual(
    registry
      .resolve({ ...context, extension_ids: [skill.id] })
      .snapshot!.extensions.map((r) => r.definition.id),
    [mcp.id, skill.id],
  );
  assert.equal(
    registry.resolve({ ...context, provider: 'claude', extension_ids: [skill.id] })
      .blocking_issues[0].code,
    'PROVIDER_UNSUPPORTED',
  );
  assert.equal(
    registry.resolve({ ...context, extension_ids: [skill.id], disabled_extension_ids: [mcp.id] })
      .snapshot,
    null,
  );
  registry.updateBinding(globalBinding.id, 1, { ...globalBinding, allow: [skill.id] });
  assert.equal(
    registry.resolve({ ...context, extension_ids: [skill.id] }).blocking_issues[0].code,
    'EXTENSION_NOT_GRANTED',
  );
  registry.update(skill.id, 2, {
    ...dependent,
    metadata: { ...dependent.metadata, required_mcp_ids: [skill.id] },
  });
  assert.equal(
    registry.resolve({ ...context, extension_ids: [skill.id] }).blocking_issues[0].code,
    'DEPENDENCY_KIND_MISMATCH',
  );
  registry.createBinding({
    id: 'missing',
    scope: { type: 'global' },
    allow: ['missing-extension'],
  });
  assert.equal(
    registry.resolve({ ...context, extension_ids: ['missing-extension'] }).blocking_issues[0].code,
    'EXTENSION_NOT_FOUND',
  );
  assert.ok(
    registry.resolve(context).blocking_issues.some((issue) => issue.code === 'EXTENSION_NOT_FOUND'),
  );
});

test('disabled or archived defaults are omitted but explicit selections and required dependencies block', (t) => {
  const { registry } = seeded(t);
  registry.update(mcp.id, 1, { ...mcp, enabled: false });
  const disabledDefault = registry.resolve(context).snapshot!;
  assert.deepEqual(
    disabledDefault.extensions.map((record) => record.definition.id),
    [skill.id],
  );
  assert.doesNotThrow(() => registry.validateSnapshot(disabledDefault));
  assert.equal(registry.resolve({ ...context, extension_ids: [mcp.id] }).snapshot, null);
  registry.update(skill.id, 1, {
    ...skill,
    metadata: { ...skill.metadata, required_mcp_ids: [mcp.id] },
  });
  assert.equal(registry.resolve(context).blocking_issues[0].code, 'EXTENSION_UNAVAILABLE');
  registry.update(mcp.id, 2, mcp);
  assert.deepEqual(
    registry.validateSnapshot(disabledDefault).extensions.map((record) => record.definition.id),
    [skill.id],
  );
  registry.update(skill.id, 2, skill);
  registry.archive(mcp.id, 3);
  const archivedDefault = registry.resolve(context).snapshot!;
  assert.deepEqual(
    archivedDefault.extensions.map((record) => record.definition.id),
    [skill.id],
  );
  assert.doesNotThrow(() => registry.validateSnapshot(archivedDefault));
  assert.equal(registry.resolve({ ...context, extension_ids: [mcp.id] }).snapshot, null);
});

test('disable then enable and archive cannot revive a pinned extension capability', (t) => {
  const { registry } = seeded(t);
  const snapshot = registry.resolve(context).snapshot!;
  const disabled = registry.update(skill.id, 1, { ...skill, enabled: false });
  assert.equal(disabled.revocation_epoch, 1);
  assert.throws(() => registry.validateSnapshot(snapshot), { code: 'EXTENSION_REVOKED' });
  assert.deepEqual(
    registry.resolve(context).snapshot!.extensions.map((record) => record.definition.id),
    [mcp.id],
  );
  assert.equal(registry.resolve({ ...context, extension_ids: [skill.id] }).snapshot, null);
  const enabled = registry.update(skill.id, 2, { ...skill, enabled: true });
  assert.equal(enabled.revocation_epoch, 1);
  assert.throws(() => registry.validateSnapshot(snapshot), { code: 'EXTENSION_REVOKED' });
  const fresh = registry.resolve(context).snapshot!;
  assert.doesNotThrow(() => registry.validateSnapshot(fresh));
  registry.archive(skill.id, 3);
  assert.throws(() => registry.validateSnapshot(fresh), { code: 'EXTENSION_REVOKED' });
});

test('ordinary content updates preserve pinned resources but MCP privilege reduction revokes them', (t) => {
  const { registry } = seeded(t);
  const snapshot = registry.resolve(context).snapshot!;
  registry.update(skill.id, 1, {
    ...skill,
    files: [{ ...skill.files[0], content: '# New instructions' }],
  });
  registry.update(mcp.id, 1, { ...mcp, name: 'Renamed' });
  assert.doesNotThrow(() => registry.validateSnapshot(snapshot));
  assert.equal(
    (snapshot.extensions.find((r) => r.definition.kind === 'skill')!.definition as any).files[0]
      .content,
    skill.files[0].content,
  );
  registry.update(mcp.id, 2, { ...mcp, allowed_tools: ['search'] });
  assert.throws(() => registry.validateSnapshot(snapshot), { code: 'EXTENSION_REVOKED' });
});

test('binding revocation, re-enabling, new denial and scope movement invalidate old authorization', (t) => {
  const { registry } = seeded(t);
  const initial = registry.resolve({ ...context, extension_ids: [skill.id] }).snapshot!;
  registry.updateBinding(globalBinding.id, 1, { ...globalBinding, allow: [skill.id] });
  assert.throws(() => registry.validateSnapshot(initial), { code: 'BINDING_REVOKED' });
  registry.updateBinding(globalBinding.id, 2, globalBinding);
  assert.throws(() => registry.validateSnapshot(initial), { code: 'BINDING_REVOKED' });
  const current = registry.resolve(context).snapshot!;
  registry.createBinding({ id: 'new-deny', scope: { type: 'global' }, deny: [skill.id] });
  assert.throws(() => registry.validateSnapshot(current), { code: 'BINDING_REVOKED' });
  registry.archiveBinding('new-deny', 1);
  const beforeMove = registry.resolve(context).snapshot!;
  registry.updateBinding(globalBinding.id, 3, {
    ...globalBinding,
    scope: { type: 'project', target_id: 'different' },
  });
  assert.throws(() => registry.validateSnapshot(beforeMove), { code: 'BINDING_REVOKED' });
  assert.equal(registry.bindingHistory(globalBinding.id).length, 4);
});

test('adding grants does not change a running selection and forged snapshot content is rejected', (t) => {
  const { registry } = seeded(t);
  const snapshot = registry.resolve({ ...context, extension_ids: [skill.id] }).snapshot!;
  registry.create({ ...skill, id: 'new-skill' });
  registry.updateBinding(globalBinding.id, 1, {
    ...globalBinding,
    allow: [...globalBinding.allow, 'new-skill'],
  });
  assert.deepEqual(
    registry.validateSnapshot(snapshot).extensions.map((r) => r.definition.id),
    [skill.id],
  );
  const tampered = structuredClone(snapshot);
  (tampered.extensions[0].definition as any).files[0].content = 'tampered';
  assert.throws(() => registry.validateSnapshot(tampered), { code: 'INVALID_EXTENSION_SNAPSHOT' });
  const { snapshot_hash, ...content } = tampered;
  tampered.snapshot_hash = hash(canonical(content));
  assert.throws(() => registry.validateSnapshot(tampered), { code: 'INVALID_EXTENSION_SNAPSHOT' });
  const added = structuredClone(snapshot);
  added.extensions.push(registry.get(mcp.id));
  const { snapshot_hash: ignored, ...addedContent } = added;
  added.snapshot_hash = hash(canonical(addedContent));
  assert.throws(() => registry.validateSnapshot(added), { code: 'INVALID_EXTENSION_SNAPSHOT' });
});

test('new denial affects only matching scopes and binding disable never revives old snapshots', (t) => {
  const { registry } = seeded(t);
  const snapshot = registry.resolve(context).snapshot!;
  registry.createBinding({
    id: 'other-deny',
    scope: { type: 'project', target_id: 'other' },
    deny: [skill.id],
  });
  assert.doesNotThrow(() => registry.validateSnapshot(snapshot));
  registry.updateBinding('other-deny', 1, {
    id: 'other-deny',
    scope: { type: 'project', target_id: context.project_id },
    deny: [skill.id],
  });
  assert.throws(() => registry.validateSnapshot(snapshot), { code: 'BINDING_REVOKED' });
  registry.archiveBinding('other-deny', 2);
  const next = registry.resolve(context).snapshot!;
  registry.updateBinding(globalBinding.id, 1, { ...globalBinding, enabled: false });
  assert.throws(() => registry.validateSnapshot(next), { code: 'BINDING_REVOKED' });
  registry.updateBinding(globalBinding.id, 2, globalBinding);
  assert.throws(() => registry.validateSnapshot(next), { code: 'BINDING_REVOKED' });
});

test('binding scope schemas and revision writes reject extra authority and ID substitution', (t) => {
  const { registry } = seeded(t);
  assert.equal(
    extensionBindingSchema.safeParse({
      ...globalBinding,
      scope: { type: 'global', target_id: 'hidden' },
    }).success,
    false,
  );
  assert.equal(
    extensionBindingSchema.safeParse({ ...globalBinding, scope: { type: 'agent' } }).success,
    false,
  );
  assert.equal(
    extensionBindingSchema.safeParse({ ...globalBinding, allow: [skill.id, skill.id] }).success,
    false,
  );
  assert.throws(() => registry.updateBinding(globalBinding.id, 2, globalBinding), {
    code: 'VERSION_CONFLICT',
  });
  assert.throws(() =>
    registry.updateBinding(globalBinding.id, 1, { ...globalBinding, id: 'different' }),
  );
  assert.equal(registry.updateBinding(globalBinding.id, 1, globalBinding).revision, 1);
  const archived = registry.archiveBinding(globalBinding.id, 1);
  assert.equal(archived.revocation_epoch, 1);
  assert.equal(registry.listBindings().length, 0);
  assert.equal(registry.listBindings({ include_archived: true }).length, 1);
});

test('definitions, histories, epochs and snapshots remain valid after SQLite reopen', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-extensions-test-'));
  const filename = path.join(directory, 'registry.sqlite');
  let db = new DatabaseSync(filename);
  t.after(async () => {
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  let registry = new ExtensionRegistry(db);
  registry.create(skill);
  registry.create(mcp);
  registry.createBinding(globalBinding);
  const snapshot = registry.resolve(context).snapshot!;
  registry.update(skill.id, 1, { ...skill, enabled: false });
  registry.update(skill.id, 2, skill);
  db.close();
  db = new DatabaseSync(filename);
  registry = new ExtensionRegistry(db);
  assert.equal(registry.get(skill.id).revocation_epoch, 1);
  assert.equal(registry.history(skill.id).length, 3);
  assert.throws(() => registry.validateSnapshot(snapshot), { code: 'EXTENSION_REVOKED' });
  assert.doesNotThrow(() => registry.validateSnapshot(registry.resolve(context).snapshot));
});
