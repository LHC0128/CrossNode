import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyModelCatalog, type CatalogModel, type CatalogProfile, type ModelCatalog } from './model-catalog.ts';
import { agentEnvironment } from './runtime-settings.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import type { QoderRuntime } from './qoder-runtime.ts';

/**
 * Qoder CLI CN model picker.
 *
 * Only the values `session/set_config_option {configId:'model'}` accepts are
 * selectable, so `configOptions` (category `model`) is authoritative. The
 * `models.availableModels` list repeats the same ids with display metadata and
 * is used to fill names/descriptions and as the sole source when a degraded
 * session returned no model option.
 *
 * Qoder also advertises a `thought_level` select option (`configId`
 * `reasoning_effort`). Its value list is per-model and can be absent entirely
 * (the `auto` model advertises none), so every model row carries the session's
 * currently advertised list — exactly what `session/set_config_option` accepts
 * right now — and a session that advertises none keeps `reasoning_efforts: []`.
 */
type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const effortId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const label = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : fallback;
const description = (value: unknown) =>
  typeof value === 'string' && value.length > 0 && value.length <= 2000 && !/[\x00-\x1f\x7f]/.test(value)
    ? { description: value }
    : {};

function selectOption(configOptions: unknown, category: string) {
  if (!Array.isArray(configOptions)) return undefined;
  const option = configOptions.find(row => record(row) && row.category === category && row.type === 'select');
  return record(option) && Array.isArray(option.options) ? option : undefined;
}

/**
 * Qoder advertises its levels in an arbitrary order (e.g. `xhigh, high, low,
 * max, medium`), so the picker is given them low to high. A level this build
 * does not know keeps its advertised position after the known ones.
 */
const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const effortRank = (id: string) => {
  const index = EFFORT_RANK.indexOf(id.toLowerCase());
  return index < 0 ? EFFORT_RANK.length : index;
};

/**
 * The reasoning-effort dimension Qoder currently advertises for the session's
 * selected model. These are exactly the values
 * `session/set_config_option {configId:'reasoning_effort'}` accepts, so a
 * selected level never fails the runtime's advertised-value check.
 */
export function qoderReasoningEfforts(configOptions: unknown) {
  const thought = selectOption(configOptions, 'thought_level');
  const efforts = ((thought?.options as unknown[] | undefined) ?? []).slice(0, 20).flatMap(row =>
    record(row) && typeof row.value === 'string' && effortId.test(row.value)
      ? [{ id: row.value, name: label(row.name, row.value) }] : [])
    .sort((left, right) => effortRank(left.id) - effortRank(right.id));
  const current = typeof thought?.currentValue === 'string' && efforts.some(effort => effort.id === thought.currentValue)
    ? thought.currentValue : null;
  return { efforts, current };
}

export function qoderModels(nativeSession: unknown): ModelCatalog {
  const out = emptyModelCatalog('qoder');
  if (!record(nativeSession)) return emptyModelCatalog('qoder', 'MODEL_CATALOG_INVALID');
  const option = selectOption(nativeSession.configOptions, 'model');
  const { efforts: reasoningEfforts, current: currentEffort } = qoderReasoningEfforts(nativeSession.configOptions);
  const available = record(nativeSession.models) && Array.isArray(nativeSession.models.availableModels)
    ? (nativeSession.models.availableModels as unknown[]).slice(0, 500)
    : [];
  const byId = new Map<string, ObjectValue>();
  for (const row of available) {
    if (record(row) && typeof row.modelId === 'string') byId.set(row.modelId, row);
  }
  const rows: Array<{ value: string; name?: unknown; description?: unknown }> = option
    ? (option.options as unknown[]).slice(0, 500).flatMap(row =>
        record(row) && typeof row.value === 'string' ? [{ value: row.value, name: row.name, description: row.description }] : [])
    : available.flatMap(row =>
        record(row) && typeof row.modelId === 'string'
          ? [{ value: row.modelId, name: row.name, description: row.description }]
          : []);
  out.models = rows.flatMap((row): CatalogModel[] => {
    if (!modelIdentifier.test(row.value)) return [];
    const fallback = byId.get(row.value);
    const name = label(row.name, label(fallback?.name, row.value));
    const detail = description(row.description ?? fallback?.description);
    return [{
      id: row.value,
      name,
      reasoning_efforts: [...reasoningEfforts],
      default_reasoning_effort: currentEffort,
      is_default: option ? row.value === option.currentValue : row.value === (record(nativeSession.models) ? nativeSession.models.currentModelId : undefined),
      ...detail,
    }];
  });
  out.models = out.models.filter((row, index) => out.models.findIndex(other => other.id === row.id) === index);
  if (!out.models.length) return emptyModelCatalog('qoder', 'MODEL_CATALOG_EMPTY');
  out.current_model = out.models.find(row => row.is_default)?.id ?? null;
  out.current_reasoning_effort = currentEffort;
  return out;
}

/** Passive ModelCatalog snapshot from an already-open resident Qoder ACP session. */
export function buildQoderResidentCatalog(nativeSession: unknown): ModelCatalog | null {
  const catalog = qoderModels(nativeSession);
  return catalog.reason ? null : catalog;
}

/** Switching models is a real native request, so the probe is bounded and always undone. */
const EFFORT_PROBE_BUDGET_MS = 8000;
const RESTORE_CALL_MS = 3000;
const RESTORE_SESSION_MS = 8000;

export interface QoderCatalogOptions {
  /** Total time spent switching models to read each model's own effort list. */
  effortProbeBudgetMs?: number;
  /** Time allowed to put the CLI's own model preference back. */
  restoreTimeoutMs?: number;
}

/** The model the CLI itself is on: the preference a read must leave exactly as it found it. */
function currentModelId(nativeSession: unknown): string | null {
  const option = selectOption(record(nativeSession) ? nativeSession.configOptions : undefined, 'model');
  if (typeof option?.currentValue === 'string' && option.currentValue) return option.currentValue;
  const models = record(nativeSession) ? nativeSession.models : undefined;
  const id = record(models) ? models.currentModelId : undefined;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Qoder advertises the effort dimension per model: `auto` lists none, a concrete
 * model lists its own. `session/new` only describes the session's current model,
 * so every other row is read by switching to it. A model left unread keeps the
 * session-wide list.
 */
async function probeModelEfforts(
  runtime: QoderRuntime,
  catalog: ModelCatalog,
  signal: AbortSignal,
  budgetMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  let switched = false;
  for (const row of catalog.models) {
    // The session already describes its own model exactly.
    if (row.is_default) continue;
    if (signal.aborted || Date.now() >= deadline) break;
    let applied = false;
    try {
      applied = await runtime.configureTurn({ model: row.id }, signal);
    } catch {
      applied = false;
    }
    if (!applied) continue;
    switched = true;
    const levels = qoderReasoningEfforts(runtime.nativeSession.configOptions);
    row.reasoning_efforts = levels.efforts;
    row.default_reasoning_effort = levels.current;
  }
  return switched;
}

/** `session/set_config_option` persists the model, so the preference is put back before the read ends. */
async function restoreModelPreference(
  profile: CatalogProfile,
  env: NodeJS.ProcessEnv,
  cwd: string,
  runtime: QoderRuntime | undefined,
  original: string,
  timeoutMs: number,
): Promise<boolean> {
  if (runtime?.alive) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const applied = await Promise.race([
      runtime.configureTurn({ model: original }, new AbortController().signal).then(value => value, () => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (applied && currentModelId(runtime.nativeSession) === original) return true;
  }
  // The probe session may already be gone; the preference still belongs to the CLI.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESTORE_SESSION_MS);
  let fresh: QoderRuntime | undefined;
  try {
    const { createQoderRuntime } = await import('./qoder-runtime.ts');
    fresh = await createQoderRuntime({
      executable: profile.executable!,
      executableArgs: profile.executable_args ?? [],
      cwd,
      env,
      signal: controller.signal,
      requestTimeoutMs: Math.max(1000, Math.min(timeoutMs, RESTORE_SESSION_MS)),
    });
    const applied = await fresh.configureTurn({ model: original }, controller.signal);
    return applied && currentModelId(fresh.nativeSession) === original;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    await fresh?.close().catch(() => {});
  }
}

let qoderCatalogReads: Promise<unknown> = Promise.resolve();

/**
 * Cold Qoder model-catalog read.
 *
 * Qoder's selectable models only exist inside a live ACP session, so this reader
 * opens a throwaway one through the Qoder runtime and reads `session/new`
 * (`configOptions` / `models.availableModels`) from it. It is prompt-free:
 * `initialize` + `session/new` + close, never `runtime.prompt()`, so no model is
 * called and no quota is spent.
 *
 * The runtime is the only launcher used here, so the CLI always starts with
 * `--acp --tools ""` and `mode = default`; it can neither open an interactive
 * TUI nor run a Qoder built-in tool on its own. No model, reasoning effort or
 * MCP server is requested, and the session directory is an owned temporary
 * directory removed before the read resolves.
 *
 * Reads are serialized: two probes would fight over the model preference the CLI
 * persists, and a read that could not put it back reports
 * `MODEL_CATALOG_STATE_CHANGED` instead of quietly moving the user's default.
 */
export function readQoderModelCatalog(
  profile: CatalogProfile,
  timeoutMs = 20000,
  signal?: AbortSignal,
  options: QoderCatalogOptions = {},
): Promise<ModelCatalog> {
  if (signal?.aborted) return Promise.resolve(emptyModelCatalog('qoder', 'CANCELLED'));
  const read = () => readQoderModelCatalogOnce(profile, timeoutMs, signal, options);
  const run = qoderCatalogReads.then(read, read);
  qoderCatalogReads = run.then(() => undefined, () => undefined);
  return run;
}

async function readQoderModelCatalogOnce(
  profile: CatalogProfile,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  options: QoderCatalogOptions,
): Promise<ModelCatalog> {
  if (signal?.aborted) return emptyModelCatalog('qoder', 'CANCELLED');
  // Fail closed before launching anything. The Qoder runtime has no native-config
  // arm, so the field must stay absent rather than being ignored.
  if (!profile.executable) return emptyModelCatalog('qoder', 'EXECUTABLE_REQUIRED');
  if (profile.native_config) return emptyModelCatalog('qoder', 'NATIVE_CONFIG_INVALID');
  // One controller bounds the read by the caller's deadline and signal.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const aborted = () => emptyModelCatalog('qoder', signal?.aborted ? 'CANCELLED' : 'MODEL_CATALOG_TIMEOUT');
  let runtime: QoderRuntime | undefined;
  let tempRoot: string | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  let catalog: ModelCatalog | undefined;
  let original: string | null = null;
  let switched = false;
  try {
    env = agentEnvironment(profile.environment_keys);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-qoder-models-'));
    const { createQoderRuntime } = await import('./qoder-runtime.ts');
    runtime = await createQoderRuntime({
      executable: profile.executable,
      executableArgs: profile.executable_args ?? [],
      cwd: tempRoot,
      env,
      signal: controller.signal,
      requestTimeoutMs: Math.max(1000, Math.min(timeoutMs, 30000)),
    });
    if (controller.signal.aborted) catalog = aborted();
    else {
      original = currentModelId(runtime.nativeSession);
      // The projection already carries MODEL_CATALOG_INVALID / MODEL_CATALOG_EMPTY.
      catalog = qoderModels(runtime.nativeSession);
      if (!catalog.reason && original) {
        switched = await probeModelEfforts(
          runtime,
          catalog,
          controller.signal,
          options.effortProbeBudgetMs ?? EFFORT_PROBE_BUDGET_MS,
        );
      }
    }
  } catch (cause) {
    if (controller.signal.aborted) catalog = aborted();
    else {
      const code = record(cause) && typeof cause.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(cause.code)
        ? cause.code : null;
      // AGENT_START_FAILED means the CLI process itself could not be spawned.
      catalog = emptyModelCatalog('qoder', code === 'AGENT_START_FAILED' ? 'EXECUTABLE_UNAVAILABLE' : code ?? 'MODEL_CATALOG_UNAVAILABLE');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  // Leaving the CLI's own preference as it was found is part of the read, so it
  // runs on its own budget after the read deadline has already passed.
  let restored = true;
  if (switched && original && tempRoot && env) {
    restored = await restoreModelPreference(
      profile,
      env,
      tempRoot,
      runtime,
      original,
      options.restoreTimeoutMs ?? RESTORE_CALL_MS,
    );
  }
  await runtime?.close().catch(() => {});
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  if (!restored) return emptyModelCatalog('qoder', 'MODEL_CATALOG_STATE_CHANGED');
  return catalog ?? emptyModelCatalog('qoder', 'MODEL_CATALOG_UNAVAILABLE');
}
