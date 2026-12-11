import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import { discoveryAdapter } from '../packages/coordinator/src/agent-discovery-adapters.ts';
import { providerCapabilities, providerSupportsPlatform } from '../packages/coordinator/src/provider-capabilities.ts';

const profile = {
  id: 'qoder-fixture',
  name: 'Qoder fixture',
  node_id: 'local',
  provider: 'qoder',
  executable: 'qoderclicn',
};

const issuePaths = (input: unknown) => {
  const parsed = agentProfileSchema.safeParse(input);
  assert.equal(parsed.success, false);
  return (parsed as { error: { issues: Array<{ path: PropertyKey[] }> } }).error.issues.map(issue =>
    issue.path.join('.'),
  );
};

test('a Qoder profile accepts only the surfaces its ACP session exposes', () => {
  assert.equal(agentProfileSchema.safeParse(profile).success, true);
  assert.equal(agentProfileSchema.safeParse({ ...profile, model: 'qmodel_latest' }).success, true);
  assert.equal(agentProfileSchema.safeParse({ ...profile, reasoning_effort: 'xhigh' }).success, true);

  // The measured ACP session advertises no web-search option and no subagent policy,
  // so a stored value would be accepted and then silently ignored by the runtime.
  assert.deepEqual(issuePaths({ ...profile, web_search: 'cached' }), ['web_search']);
  assert.deepEqual(issuePaths({ ...profile, web_search: 'live' }), ['web_search']);
  for (const subagent_policy of ['off', 'balanced', 'aggressive'] as const) {
    assert.deepEqual(issuePaths({ ...profile, subagent_policy }), ['subagent_policy']);
  }

  // The rule is Qoder's alone: Claude still implements both surfaces.
  assert.equal(
    agentProfileSchema.safeParse({
      ...profile,
      provider: 'claude',
      web_search: 'live',
      subagent_policy: 'balanced',
    }).success,
    true,
  );
  assert.deepEqual(issuePaths({ ...profile, provider: 'minimax', web_search: 'live' }), ['web_search']);
});

test('Qoder discovery and the capability snapshot agree on win32 only', () => {
  const adapter = discoveryAdapter('qoder');
  assert.equal(adapter.supportsPlatform('win32', 'local'), true);
  assert.equal(adapter.supportsPlatform('linux', 'local'), false);
  assert.equal(adapter.supportsPlatform('darwin', 'local'), false);

  assert.deepEqual([...providerCapabilities('qoder').supported_platforms], ['win32']);
  assert.equal(providerSupportsPlatform('qoder', 'windows'), true);
  assert.equal(providerSupportsPlatform('qoder', 'linux'), false);
  assert.equal(providerSupportsPlatform('qoder', 'darwin'), false);

  for (const provider of ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'] as const) {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      assert.equal(discoveryAdapter(provider).supportsPlatform(platform, 'local'), true, provider);
    }
  }
});
