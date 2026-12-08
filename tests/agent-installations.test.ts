import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeAgentInstallation,
  recommendAgentInstallations,
} from '../packages/workbench/src/lib-agent-installations.ts';
import type { AgentInstallationProfile } from '../packages/workbench/src/lib-agent-installations.ts';
import type { Data } from '../packages/workbench/src/lib-api.ts';

type Candidate = Data<'agent_profiles.discover'>['candidates'][number];
function native(executable: string, overrides: Partial<Candidate> = {}): Candidate {
  const root = executable.replace(/[\\/][^\\/]+$/, '');
  return {
    candidate_id: executable,
    installation_id: 'installation-' + executable,
    installation_root: root,
    provider: 'codex',
    name: 'Codex',
    node_id: 'local',
    executable,
    executable_args: [],
    detected_paths: [executable],
    sources: [],
    confidence: 'filename',
    supported: true,
    adoptable: true,
    reason: 'NATIVE_FILENAME_ONLY',
    requires_configuration: [],
    preparation_required: false,
    version: null,
    version_source: null,
    metadata: null,
    version_checked: false,
    authentication_checked: false,
    model_verified: false,
    profile_draft: {
      name: 'Codex',
      provider: 'codex',
      node_id: 'local',
      executable,
      executable_args: [],
      environment_keys: [],
      web_search: 'disabled',
    },
    ...overrides,
  };
}
function nodePackage(root: string, overrides: Partial<Candidate> = {}): Candidate {
  const entry = root + '/bin/codex.js';
  const executable = 'C:/Program Files/nodejs/node.exe';
  return native(executable, {
    candidate_id: root,
    installation_id: 'installation-' + root,
    installation_root: root,
    executable_args: [entry],
    detected_paths: [entry],
    confidence: 'package_metadata',
    reason: 'KNOWN_NODE_PACKAGE',
    version: '0.153.4',
    version_source: 'package_metadata',
    metadata: { package_name: '@openai/codex', package_json: root + '/package.json' },
    profile_draft: {
      name: 'Codex',
      provider: 'codex',
      node_id: 'local',
      executable,
      executable_args: [entry],
      environment_keys: [],
      web_search: 'disabled',
    },
    ...overrides,
  });
}
const desktop = () =>
  native('C:/Users/A/AppData/Local/OpenAI/Codex/bin/0ab0e7a8f3779036/codex.exe', {
    installation_root: 'C:/Users/A/AppData/Local/OpenAI/Codex/bin',
    sources: ['known_location'],
  });
function profile(
  candidate: Candidate,
  overrides: Partial<AgentInstallationProfile> = {},
): AgentInstallationProfile {
  return {
    provider: candidate.provider,
    node_id: candidate.node_id,
    executable: candidate.executable ?? undefined,
    executable_args: candidate.executable_args,
    archived_at: null,
    ...overrides,
  };
}

test('three discovered Codex copies explain their ownership and recommend desktop over editor and project dependency', () => {
  const dependency = nodePackage('D:/Projects/arbitrarily-named-app/node_modules/@openai/codex');
  const editor = native(
    'c:/Users/A/.vscode/extensions/openai.chatgpt-1.2.3/bin/windows-x86_64/codex.exe',
  );
  const app = desktop();
  assert.equal(describeAgentInstallation(dependency).origin, 'project_dependency');
  assert.equal(describeAgentInstallation(dependency).originLabel, '项目依赖');
  assert.equal(describeAgentInstallation(editor).originLabel, 'VS Code 扩展内置');
  assert.equal(describeAgentInstallation(app).originLabel, 'Codex 桌面端');
  for (const candidates of [
    [dependency, editor, app],
    [app, dependency, editor],
  ]) {
    const result = recommendAgentInstallations(candidates);
    assert.equal(result.recommended, app);
    assert.deepEqual(new Set(result.others), new Set([dependency, editor]));
  }
});

test('an existing managed Codex profile follows the same installation across version-directory changes', () => {
  const app = desktop();
  const saved = profile(app, {
    executable: 'c:\\users\\a\\AppData\\Local\\OpenAI\\Codex\\bin\\2993767bd1dfb009\\codex.exe',
  });
  assert.equal(describeAgentInstallation(app, [saved]).registered, true);
  assert.equal(
    describeAgentInstallation(app, [
      { ...saved, executable: saved.executable!.replace('users\\a', 'users\\b') },
    ]).registered,
    false,
  );
  assert.equal(
    describeAgentInstallation(app, [{ ...saved, executable_args: ['--different-runtime'] }])
      .registered,
    false,
  );
});

test('a deliberately registered custom install outranks desktop without inferring an account choice', () => {
  const custom = native('D:/My Agents/codex-custom.exe');
  const app = desktop();
  const result = recommendAgentInstallations([app, custom], [profile(custom)]);
  assert.equal(result.recommended, custom);
  assert.equal(describeAgentInstallation(custom).registered, false);
  assert.equal(describeAgentInstallation(custom, [profile(custom)]).origin, 'unknown');
});

test('registered_location is only a discovery hint and cannot masquerade as a saved profile', () => {
  const dependency = nodePackage('D:/Projects/tool/node_modules/@openai/codex', {
    sources: ['registered_location'],
  });
  assert.equal(describeAgentInstallation(dependency).registered, false);
  assert.equal(recommendAgentInstallations([dependency]).recommended, null);
});

test('sharing node.exe or a parent directory never merges distinct Agent scripts', () => {
  const first = nodePackage('D:/Projects/first/node_modules/@openai/codex');
  const second = nodePackage('D:/Projects/second/node_modules/@openai/codex');
  assert.equal(describeAgentInstallation(second, [profile(first)]).registered, false);
  const neighbour = profile(first, {
    executable_args: [first.executable_args[0].replace('codex.js', 'other.js')],
  });
  assert.equal(describeAgentInstallation(first, [neighbour]).registered, false);
  assert.equal(describeAgentInstallation(first, [profile(first)]).registered, true);
  const binary = native('/home/dev/agent/bin/codex', {
    detected_paths: ['/home/dev/agent/package.json'],
  });
  assert.equal(
    describeAgentInstallation(binary, [
      profile(binary, { executable: '/home/dev/agent/package.json' }),
    ]).registered,
    false,
  );
});

test('global npm, pnpm, Bun, nvm, fnm and Volta paths are not described as project dependencies', () => {
  const roots = [
    'C:/Users/A/AppData/Roaming/npm/node_modules/@openai/codex',
    'C:/Users/A/AppData/Local/pnpm/global/5/node_modules/@openai/codex',
    'C:/Program Files/nodejs/node_modules/@openai/codex',
    '/home/dev/.npm-global/lib/node_modules/@openai/codex',
    '/home/dev/.local/lib/node_modules/@openai/codex',
    '/home/dev/.local/share/pnpm/global/5/node_modules/@openai/codex',
    '/home/dev/.bun/install/global/node_modules/@openai/codex',
    '/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@openai/codex',
    '/home/dev/.local/share/fnm/node-versions/v22.0.0/installation/lib/node_modules/@openai/codex',
    '/home/dev/.volta/tools/image/packages/@openai/codex/1.0.0/node_modules/@openai/codex',
    '/usr/local/lib/node_modules/@openai/codex',
    '/opt/homebrew/lib/node_modules/@openai/codex',
  ];
  for (const root of roots)
    assert.equal(describeAgentInstallation(nodePackage(root)).origin, 'standalone', root);
  assert.equal(
    describeAgentInstallation(
      nodePackage('/custom/prefix/node_modules/@openai/codex', { sources: ['package_manager'] }),
    ).origin,
    'standalone',
  );
  assert.equal(
    describeAgentInstallation(
      nodePackage('/project/lib/node_modules/@openai/codex', {
        sources: ['project_directory', 'package_manager'],
      }),
    ).origin,
    'project_dependency',
  );
});

test('editor bundles remain editor-owned even when their runtime is a Node package', () => {
  const editor = nodePackage(
    '/home/dev/.vscode-server/extensions/openai.chatgpt-1/node_modules/@openai/codex',
    { sources: ['package_manager', 'path'] },
  );
  assert.equal(describeAgentInstallation(editor).origin, 'editor_bundle');
  assert.equal(describeAgentInstallation(editor).originLabel, 'VS Code 扩展内置');
  assert.equal(
    describeAgentInstallation(native('/home/dev/.cursor/extensions/vendor.agent/bin/codex'))
      .originLabel,
    '编辑器内置',
  );
});

test('multiple equally suitable installations stay selectable without choosing the newer version arbitrarily', () => {
  const old = nodePackage('/usr/lib/node_modules/@openai/codex', { version: '1.0.0' });
  const latest = nodePackage('/usr/local/lib/node_modules/@openai/codex', { version: '9.0.0' });
  const result = recommendAgentInstallations([latest, old]);
  assert.equal(result.recommended, null);
  assert.equal(result.others.length, 2);
  assert.equal(
    recommendAgentInstallations([latest, old], [profile(old), profile(latest)]).recommended,
    null,
  );
});

test('archived profiles and profiles on other nodes or providers do not influence recommendations', () => {
  const custom = native('D:/custom/agent.exe');
  const saved = profile(custom);
  for (const wrong of [
    { ...saved, node_id: 'cloud' },
    { ...saved, provider: 'claude' as const },
    { ...saved, archived_at: '2026-10-30T00:00:00Z' },
  ])
    assert.equal(describeAgentInstallation(custom, [wrong]).registered, false);
});

test('Windows paths compare case-insensitively while Linux paths remain case-sensitive', () => {
  const windows = native('D:/Apps/Agent.exe');
  assert.equal(
    describeAgentInstallation(windows, [profile(windows, { executable: 'd:\\apps\\.\\Agent.EXE' })])
      .registered,
    true,
  );
  const linux = native('/home/dev/Agent/codex', { node_id: 'cloud' });
  assert.equal(
    describeAgentInstallation(linux, [profile(linux, { executable: '/home/dev/agent/codex' })])
      .registered,
    false,
  );
  assert.equal(describeAgentInstallation(linux, [profile(linux)]).registered, true);
});

test('a stable Claude launcher recognizes its own managed version history only', () => {
  const claude = native('/home/dev/.local/bin/claude', {
    provider: 'claude',
    node_id: 'cloud',
    installation_root: '/home/dev/.local/share/claude',
  });
  assert.equal(
    describeAgentInstallation(claude, [
      profile(claude, { executable: '/home/dev/.local/share/claude/versions/2.0.0' }),
    ]).registered,
    true,
  );
  assert.equal(
    describeAgentInstallation(claude, [
      profile(claude, { executable: '/home/other/.local/share/claude/versions/2.0.0' }),
    ]).registered,
    false,
  );
});

test('source checkouts can be recommended but unknown, dependency-only, unprepared and mixed-scope results are not auto-preferred', () => {
  const source = nodePackage('D:/Code/agent-cli');
  assert.equal(describeAgentInstallation(source).origin, 'source_checkout');
  assert.equal(recommendAgentInstallations([source]).recommended, source);
  const unknown = native('D:/custom/codex.exe');
  assert.equal(recommendAgentInstallations([unknown]).recommended, null);
  const unprepared = { ...desktop(), supported: false, profile_draft: null };
  assert.equal(recommendAgentInstallations([unprepared]).recommended, null);
  const remote = { ...desktop(), node_id: 'cloud' };
  const mixed = recommendAgentInstallations([source, remote]);
  assert.equal(mixed.recommended, null);
  assert.equal(mixed.others.length, 2);
});

test('recommendation is a pure view and keeps every alternative without editing source or profile arrays', () => {
  const first = desktop(),
    second = native('D:/other/codex.exe');
  const candidates = Object.freeze([second, first]);
  const saved = Object.freeze([profile(first)]);
  const before = JSON.stringify([candidates, saved]);
  const selection = recommendAgentInstallations(candidates, saved);
  assert.equal(selection.recommended, first);
  assert.deepEqual(selection.others, [second]);
  assert.equal(JSON.stringify([candidates, saved]), before);
});

test('standalone CLI installation outranks desktop-bundled Codex CLI and labels npm global clearly', () => {
  const npmClaude = native(
    'C:/Users/A/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
    {
      provider: 'claude',
      name: 'Claude Code',
      installation_root: 'C:/Users/A/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code',
      sources: ['path', 'package_manager'],
      version: '2.1.316',
    },
  );
  assert.equal(describeAgentInstallation(npmClaude).detail, 'npm 全局安装');

  const npmCodex = nodePackage('C:/Users/A/AppData/Roaming/npm/node_modules/@openai/codex', {
    sources: ['path', 'package_manager'],
  });
  const codexDesktop = desktop();
  assert.equal(describeAgentInstallation(npmCodex).detail, 'npm 全局安装');
  const codexRec = recommendAgentInstallations([codexDesktop, npmCodex]);
  assert.equal(codexRec.recommended, npmCodex, 'standalone CLI strictly outranks desktop-bundled CLI');
  assert.deepEqual(codexRec.others, [codexDesktop]);
});

test('top-level and version-subdir Windows Codex desktop binaries tie instead of auto-picking the top-level copy', () => {
  const topLevel = native('C:/Users/A/AppData/Local/OpenAI/Codex/bin/codex.exe', {
    installation_root: 'C:/Users/A/AppData/Local/OpenAI/Codex/bin',
    sources: ['path', 'known_location'],
  });
  const versioned = native('C:/Users/A/AppData/Local/OpenAI/Codex/bin/0ab0e7a8f3779036/codex.exe', {
    installation_root: 'C:/Users/A/AppData/Local/OpenAI/Codex/bin/0ab0e7a8f3779036',
    sources: ['known_location'],
  });
  const topDesc = describeAgentInstallation(topLevel);
  const verDesc = describeAgentInstallation(versioned);
  assert.equal(topDesc.origin, 'desktop_app');
  assert.equal(verDesc.origin, 'desktop_app');
  assert.equal(topDesc.priority, verDesc.priority);
  assert.notEqual(topDesc.detail, verDesc.detail);

  const selection = recommendAgentInstallations([topLevel, versioned]);
  assert.equal(selection.recommended, null);
  assert.equal(selection.others.length, 2);

  // An existing registered version-subdir profile follows the versioned directory, not the top-level copy.
  const saved = profile(versioned, {
    executable: 'C:\\Users\\A\\AppData\\Local\\OpenAI\\Codex\\bin\\2993767bd1dfb009\\codex.exe',
  });
  assert.equal(describeAgentInstallation(versioned, [saved]).registered, true);
  assert.equal(describeAgentInstallation(topLevel, [saved]).registered, false);
  assert.equal(recommendAgentInstallations([topLevel, versioned], [saved]).recommended, versioned);

  // When the exact registered version directory still exists alongside another version directory,
  // the exact match strictly outranks the sibling managed directory.
  const exact = native('C:/Users/A/AppData/Local/OpenAI/Codex/bin/2993767bd1dfb009/codex.exe', {
    installation_root: 'C:/Users/A/AppData/Local/OpenAI/Codex/bin/2993767bd1dfb009',
    sources: ['known_location'],
  });
  const semver = native('C:/Users/A/AppData/Local/OpenAI/Codex/bin/0.167.0-alpha.4.1/codex.exe', {
    installation_root: 'C:/Users/A/AppData/Local/OpenAI/Codex/bin/0.167.0-alpha.4.1',
    sources: ['known_location'],
    version: '0.167.0-alpha.4.1',
  });
  assert.equal(recommendAgentInstallations([versioned, exact, topLevel], [saved]).recommended, exact);
  assert.equal(describeAgentInstallation(semver, [saved]).registered, true);
  assert.equal(recommendAgentInstallations([topLevel, semver], [saved]).recommended, semver);

  // When an existing profile points to top-level bin/codex.exe and a version subdirectory coexists,
  // editing keeps the exact match while creating a new Agent shows both choices directly.
  const savedTopLevel = profile(topLevel);
  assert.equal(
    recommendAgentInstallations([topLevel, versioned], [savedTopLevel]).recommended,
    topLevel,
  );
  assert.equal(
    recommendAgentInstallations([topLevel, versioned], [savedTopLevel], { creating: true })
      .recommended,
    null,
  );
});

test('the client-managed Qoder CLI directory is described as desktop-bundled', () => {
  const qoder = native('C:/Users/A/.qoder-cn/bin/qoderclicn/qoderclicn.exe', {
    provider: 'qoder',
    name: 'Qoder CLI',
    installation_root: 'C:/Users/A/.qoder-cn/bin/qoderclicn',
    sources: ['known_location'],
  });
  const described = describeAgentInstallation(qoder);
  assert.equal(described.origin, 'desktop_app');
  assert.equal(described.originLabel, 'Qoder 客户端');
  assert.equal(described.registered, false);

  const elsewhere = native('D:/Tools/qoderclicn.exe', {
    provider: 'qoder',
    name: 'Qoder CLI',
    installation_root: 'D:/Tools',
    sources: ['path'],
  });
  assert.equal(describeAgentInstallation(elsewhere).origin, 'standalone');
});
