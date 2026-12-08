import { t as agentT, useLocale } from './lib-i18n.ts';
import type { Data } from './lib-api.ts';

type Candidate = Data<'agent_profiles.discover'>['candidates'][number];
export interface AgentInstallationProfile {
  provider: Candidate['provider'];
  node_id: string;
  executable?: string;
  executable_args: readonly string[];
  archived_at?: string | null;
}
export type AgentInstallationOrigin =
  | 'desktop_app'
  | 'editor_bundle'
  | 'project_dependency'
  | 'standalone'
  | 'source_checkout'
  | 'unknown';
export interface AgentInstallationDescription {
  origin: AgentInstallationOrigin;
  originLabel: string;
  detail: string;
  registered: boolean;
  priority: number;
}

const windowsPath = (value: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(value);
/** Browser-safe lexical normalization, not a claim that two filesystem targets are identical. */
function location(value: string) {
  const windows = windowsPath(value);
  const slash = value.replace(/\\/g, '/');
  const unc = slash.startsWith('//');
  const absolute = slash.startsWith('/') || /^[A-Za-z]:\//.test(slash);
  const parts: string[] = [];
  for (const part of slash.split('/')) {
    if (!part || part === '.') continue;
    if (
      part === '..' &&
      parts.length &&
      parts.at(-1) !== '..' &&
      !/^[A-Za-z]:$/.test(parts.at(-1)!)
    )
      parts.pop();
    else if (part !== '..' || !absolute) parts.push(part);
  }
  const normalized = (unc ? '//' : slash.startsWith('/') ? '/' : '') + parts.join('/');
  return windows ? normalized.toLowerCase() : normalized;
}
const pathArgument = (value: string) =>
  /^[A-Za-z]:[\\/]|^[\\/]/.test(value) ? location(value) : value;
const sameArguments = (first: readonly string[], second: readonly string[]) =>
  first.length === second.length &&
  first.every((value, index) => pathArgument(value) === pathArgument(second[index]));

function managedRoot(value: string, provider: Candidate['provider']) {
  const normalized = location(value);
  if (provider === 'codex')
    return (
      /^(.*\/OpenAI\/Codex\/bin)\/(?:[a-f0-9]{8,64}|v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?)\/codex\.exe$/i.exec(
        normalized,
      )?.[1] ?? null
    );
  if (provider === 'claude')
    return (
      /^(.*\/(?:\.local\/share\/claude|\.claude))\/versions\/[^/]+(?:\/claude(?:\.exe)?)?$/.exec(
        normalized,
      )?.[1] ?? null
    );
  return null;
}

/** Match launch locations only. It neither selects a stored account nor reuses its credentials. */
function registrationMatch(
  candidate: Candidate,
  profiles: readonly AgentInstallationProfile[],
): 'exact' | 'managed' | null {
  if (!candidate.executable) return null;
  const executable = location(candidate.executable);
  const args = candidate.executable_args ?? [];
  let managed = false;
  for (const profile of profiles) {
    if (
      profile.archived_at ||
      profile.node_id !== candidate.node_id ||
      profile.provider !== candidate.provider ||
      !profile.executable
    )
      continue;
    const previous = location(profile.executable);
    const previousArgs = profile.executable_args ?? [];
    if (executable === previous && sameArguments(previousArgs, args)) return 'exact';
    // Native launcher aliases are discovery evidence. Never treat a shared node.exe or
    // a neighbouring package/script as the same Agent installation.
    if (args.length || previousArgs.length) continue;
    if (
      (candidate.detected_paths ?? []).some((alias) => {
        const normalized = location(alias);
        return normalized === previous && /(?:^|\/)[^/.]+(?:\.exe)?$/.test(normalized);
      })
    )
      return 'exact';
    const oldRoot = managedRoot(previous, candidate.provider);
    if (!oldRoot) continue;
    const currentRoot = managedRoot(executable, candidate.provider);
    if (candidate.provider === 'codex') {
      if (currentRoot === oldRoot) managed = true;
      continue;
    }
    if (oldRoot !== location(candidate.installation_root ?? '')) continue;
    if (
      currentRoot === oldRoot ||
      // Claude's stable launcher may resolve to the managed versions directory.
      (candidate.provider === 'claude' && /\/(?:\.local\/bin|bin)\/claude(?:\.exe)?$/.test(executable))
    )
      managed = true;
  }
  return managed ? 'managed' : null;
}

function installationOrigin(
  candidate: Candidate,
): Pick<AgentInstallationDescription, 'origin' | 'originLabel' | 'detail' | 'priority'> {
  const paths = [
    candidate.installation_root,
    candidate.metadata?.package_json,
    ...(candidate.executable_args ?? []),
    candidate.executable,
  ]
    .filter((value): value is string => typeof value === 'string' && !!value)
    .map(location);
  // Editors and desktop apps can contain node_modules too, so their surrounding
  // installation is classified before the generic package/dependency case.
  if (
    paths.some((value) =>
      /\/(?:\.vscode(?:-insiders|-server(?:-insiders)?)?|\.vscodium|\.cursor|\.windsurf)\/extensions\//i.test(
        value,
      ),
    )
  ) {
    const vscode = paths.some((value) =>
      /\/\.vscode(?:-insiders|-server(?:-insiders)?)?\/extensions\//i.test(value),
    );
    return {
      origin: 'editor_bundle',
      originLabel: vscode ? agentT("VS Code 扩展内置", "Bundled with VS Code extension") : agentT("编辑器内置", "Bundled with editor"),
      detail: agentT("随编辑器扩展更新", "Updated with the editor extension"),
      priority: 100,
    };
  }
  if (
    candidate.provider === 'codex' &&
    paths.some((value) => /\/OpenAI\/Codex\/bin(?:\/|$)/i.test(value))
  ) {
    const inSubdir = paths.some((value) =>
      /\/OpenAI\/Codex\/bin\/[^/]+\/codex(?:\.exe)?$/i.test(value),
    );
    return {
      origin: 'desktop_app',
      originLabel: agentT("Codex 桌面端", "Codex desktop"),
      detail: inSubdir
        ? agentT("随 Codex 桌面端更新", "Updated with Codex desktop")
        : agentT("顶层目录入口", "Top-level bin entry"),
      priority: 200,
    };
  }
  // Qoder ships its CLI inside the client-managed `.qoder-cn` directory.
  if (
    candidate.provider === 'qoder' &&
    paths.some((value) => /\/\.qoder-cn(?:\/|$)/i.test(value))
  )
    return {
      origin: 'desktop_app',
      originLabel: agentT("Qoder 客户端", "Qoder desktop"),
      detail: agentT("随 Qoder 客户端更新", "Updated with Qoder desktop"),
      priority: 200,
    };
  const inNodeModules = paths.some((value) => /\/node_modules\//.test(value));
  if (inNodeModules) {
    const globalPackage = paths.some(
      (value) =>
        /\/(?:AppData\/Roaming\/npm|\.npm-global|\.local\/lib|\.bun\/install\/global|\.volta\/tools\/image\/packages|(?:[^/]+\/)?pnpm\/global)(?:\/|$)/i.test(
          value,
        ) ||
        /\/(?:usr(?:\/local)?|opt\/homebrew)\/lib\/node_modules\//.test(value) ||
        /\/(?:\.nvm|nvm)\/(?:versions\/node\/)?v[^/]+\/(?:lib\/)?node_modules\//.test(value) ||
        /\/node-versions\/[^/]+\/installation\/(?:lib\/)?node_modules\//.test(value) ||
        /\/(?:Program Files(?: \(x86\))?\/)?nodejs\/node_modules\//i.test(value),
    );
    const managerIndex =
      (candidate.sources ?? []).includes('package_manager') &&
      !(candidate.sources ?? []).some(
        (source) => source === 'project_directory' || source === 'project_parent',
      );
    if (globalPackage || managerIndex) {
      const managerDetail = paths.some((value) => /\/(?:AppData\/Roaming\/npm|\.npm-global)(?:\/|$)/i.test(value))
        ? agentT("npm 全局安装", "Global npm installation")
        : paths.some((value) => /\/pnpm\/global(?:\/|$)/i.test(value))
          ? agentT("pnpm 全局安装", "Global pnpm installation")
          : paths.some((value) => /\/\.bun\/install\/global(?:\/|$)/i.test(value))
            ? agentT("Bun 全局安装", "Global Bun installation")
            : paths.some((value) => /\/\.volta\/tools\/image\/packages(?:\/|$)/i.test(value))
              ? agentT("Volta 全局安装", "Global Volta installation")
              : paths.some((value) => /\/opt\/homebrew\//i.test(value))
                ? agentT("Homebrew 安装", "Installed via Homebrew")
                : agentT("由包管理器安装", "Installed by a package manager");
      return {
        origin: 'standalone',
        originLabel: agentT("命令行安装", "CLI installation"),
        detail: managerDetail,
        priority: 350,
      };
    }
    return {
      origin: 'project_dependency',
      originLabel: agentT("项目依赖", "Project dependency"),
      detail: agentT("由所在项目管理", "Managed by its project"),
      priority: 0,
    };
  }
  if (candidate.metadata?.package_name)
    return {
      origin: 'source_checkout',
      originLabel: agentT("源码安装", "Source checkout"),
      detail: agentT("从源码目录启动", "Launched from source"),
      priority: 250,
    };
  if (
    (candidate.sources ?? []).includes('path') ||
    paths.some((value) =>
      /\/(?:usr\/(?:local\/)?bin|opt\/homebrew\/bin|\.local\/bin|\.local\/share\/claude)(?:\/|$)/.test(
        value,
      ),
    )
  )
    return {
      origin: 'standalone',
      originLabel: agentT("命令行安装", "CLI installation"),
      detail: agentT("独立命令行入口", "Standalone CLI entry"),
      priority: 350,
    };
  return { origin: 'unknown', originLabel: agentT("自定义位置", "Custom location"), detail: agentT("来源尚未确认", "Source unconfirmed"), priority: 0 };
}

export function describeAgentInstallation(
  candidate: Candidate,
  profiles: readonly AgentInstallationProfile[] = [],
): AgentInstallationDescription {
  const origin = installationOrigin(candidate);
  const match = registrationMatch(candidate, profiles);
  return {
    ...origin,
    registered: match !== null,
    priority: match === 'exact' ? 1000 : match === 'managed' ? 900 : origin.priority,
  };
}

function isCodexDesktopTopLevel(candidate: Candidate): boolean {
  if (candidate.provider !== 'codex' || !candidate.executable || candidate.executable_args.length)
    return false;
  return /\/OpenAI\/Codex\/bin\/codex(?:\.exe)?$/i.test(location(candidate.executable));
}

function isCodexDesktopSubdir(candidate: Candidate): boolean {
  if (candidate.provider !== 'codex' || !candidate.executable || candidate.executable_args.length)
    return false;
  return /\/OpenAI\/Codex\/bin\/[^/]+\/codex(?:\.exe)?$/i.test(location(candidate.executable));
}

/** Recommend only a unique, usable preference. Version strings never break a tie. */
export function recommendAgentInstallations(
  candidates: readonly Candidate[],
  profiles: readonly AgentInstallationProfile[] = [],
  options: { creating?: boolean } = {},
): {
  recommended: Candidate | null;
  others: Candidate[];
} {
  const ranked = candidates
    .map((candidate) => ({
      candidate,
      description: describeAgentInstallation(candidate, profiles),
    }))
    .sort(
      (a, b) =>
        b.description.priority - a.description.priority ||
        a.candidate.candidate_id.localeCompare(b.candidate.candidate_id),
    );
  const usable = ranked.filter(({ candidate }) => candidate.supported && candidate.profile_draft);
  const highest = usable[0]?.description.priority ?? 0;
  const choices = usable.filter((entry) => entry.description.priority === highest);
  const sameScope =
    new Set(candidates.map((candidate) => JSON.stringify([candidate.node_id, candidate.provider])))
      .size <= 1;
  let recommended =
    sameScope && highest > 0 && choices.length === 1 ? choices[0].candidate : null;
  // When creating a new Agent, do not auto-select a previously registered top-level
  // Windows Codex binary when a version-subdirectory binary coexists beside it.
  if (
    options.creating &&
    recommended &&
    isCodexDesktopTopLevel(recommended) &&
    usable.some(({ candidate }) => isCodexDesktopSubdir(candidate))
  ) {
    recommended = null;
  }
  return {
    recommended,
    others: ranked.map((entry) => entry.candidate).filter((candidate) => candidate !== recommended),
  };
}
