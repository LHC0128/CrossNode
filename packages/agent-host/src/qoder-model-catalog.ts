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
 * The reasoning-effort dimension Qoder currently advertises for the session's
 * selected model. These are exactly the values
 * `session/set_config_option {configId:'reasoning_effort'}` accepts, so a
 * selected level never fails the runtime's advertised-value check.
 */
export function qoderReasoningEfforts(configOptions: unknown) {
  const thought = selectOption(configOptions, 'thought_level');
  const efforts = ((thought?.options as unknown[] | undefined) ?? []).slice(0, 20).flatMap(row =>
    record(row) && typeof row.value === 'string' && effortId.test(row.value)
      ? [{ id: row.value, name: label(row.name, row.value) }] : []);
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
 * directory removed in `finally`.
 */
export async function readQoderModelCatalog(
  profile: CatalogProfile,
  timeoutMs = 20000,
  signal?: AbortSignal,
): Promise<ModelCatalog> {
  if (signal?.aborted) return emptyModelCatalog('qoder', 'CANCELLED');
  // Fail closed before launching anything. The Qoder runtime has no native-config
  // arm, so the field must stay absent rather than being ignored.
  if (!profile.executable) return emptyModelCatalog('qoder', 'EXECUTABLE_REQUIRED');
  if (profile.native_config) return emptyModelCatalog('qoder', 'NATIVE_CONFIG_INVALID');
  // One controller bounds the whole read by the caller's deadline and signal.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const aborted = () => emptyModelCatalog('qoder', signal?.aborted ? 'CANCELLED' : 'MODEL_CATALOG_TIMEOUT');
  let runtime: QoderRuntime | undefined;
  let tempRoot: string | undefined;
  try {
    const env = agentEnvironment(profile.environment_keys);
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
    if (controller.signal.aborted) return aborted();
    // The projection already carries MODEL_CATALOG_INVALID / MODEL_CATALOG_EMPTY.
    return qoderModels(runtime.nativeSession);
  } catch (cause) {
    if (controller.signal.aborted) return aborted();
    const code = record(cause) && typeof cause.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(cause.code)
      ? cause.code : null;
    // AGENT_START_FAILED means the CLI process itself could not be spawned.
    return emptyModelCatalog('qoder', code === 'AGENT_START_FAILED' ? 'EXECUTABLE_UNAVAILABLE' : code ?? 'MODEL_CATALOG_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await runtime?.close().catch(() => {});
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}
