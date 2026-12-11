/**
 * Reads what Qoder's ACP surface never reports: the native session title, the
 * context usage ratio and the credits spent.
 *
 * Qoder CLI writes an append-only JSONL transcript per native session under
 * `<config root>/projects/<project>/<sessionId>.jsonl`. Its prompt result
 * reports token counts as zero, so the transcript is the only place where
 * `message.usage.context_usage_ratio` and `message.usage.credits` appear.
 *
 * Only numbers and the provider's own title are projected; prompt bodies, tool
 * inputs and attachments are never forwarded.
 */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface QoderSessionReading {
  /** Newest reported context usage as a 0..1 ratio, or null when the transcript has none. */
  context_usage_ratio: number | null;
  /** Billable credits summed once per distinct model request, or null when no usage was recorded. */
  credits: number | null;
  /** Qoder's own session title: the newest human message, before Crossnode strips its own context. */
  title: string | null;
}

/**
 * Resume point for an append-only transcript, so a long conversation is parsed
 * once instead of once per turn.
 */
export interface QoderSessionCursor {
  file: string | null;
  offset: number;
  credits: number;
  usageEntries: number;
  requests: Set<string>;
  ratio: number | null;
  title: string | null;
}

export const newQoderSessionCursor = (): QoderSessionCursor => ({
  file: null,
  offset: 0,
  credits: 0,
  usageEntries: 0,
  requests: new Set<string>(),
  ratio: null,
  title: null,
});

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** A transcript is read whole; the bound only stops a pathological file from exhausting the runtime. */
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** Qoder marks its own automated turns; they are not what the session is named after. */
const AUTOMATED_MESSAGE = /^\s*\[SYSTEM NOTIFICATION/;

const record = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (record(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('');
}

/** Qoder's own configuration root, honouring the environment overrides its CLI reads. */
export function qoderHomeDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const key of ['QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR', 'QODERCLI_CONFIG_DIR']) {
    const value = env[key]?.trim();
    if (value && path.isAbsolute(value)) return value;
  }
  const home = os.homedir() || env.USERPROFILE?.trim() || env.HOME?.trim();
  return home ? path.join(home, '.qoder-cn') : null;
}

/** The transcript of one native session, wherever its project directory was encoded. */
export async function findQoderSessionTranscript(
  nativeSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!SESSION_ID.test(nativeSessionId) || signal?.aborted) return null;
  const home = qoderHomeDirectory(env);
  if (!home) return null;
  const projects = path.join(home, 'projects');
  const entries = await fs.readdir(projects, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (signal?.aborted) return null;
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projects, entry.name, `${nativeSessionId}.jsonl`);
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return null;
}

function consume(line: string, cursor: QoderSessionCursor): void {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (!record(entry)) return;
  if (entry.type === 'user' && entry.isMeta !== true && entry.isSidechain !== true) {
    const text = textOf(record(entry.message) ? entry.message.content : undefined);
    // Tool results and Qoder's own notifications are not human messages.
    if (text.trim() && !AUTOMATED_MESSAGE.test(text)) cursor.title = text;
  }
  const message = record(entry.message) ? entry.message : undefined;
  const usage = message && record(message.usage) ? message.usage : undefined;
  if (!usage) return;
  cursor.usageEntries += 1;
  if (finite(usage.context_usage_ratio) && usage.context_usage_ratio <= 1)
    cursor.ratio = usage.context_usage_ratio;
  if (!finite(usage.credits)) return;
  const request = typeof usage.request_id === 'string' && usage.request_id
    ? usage.request_id
    : typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
  if (request) {
    if (cursor.requests.has(request)) return;
    cursor.requests.add(request);
  }
  cursor.credits += usage.credits;
}

/**
 * Projects one native session's transcript. The cursor makes repeated reads
 * incremental; it resets when the transcript is replaced or truncated.
 */
export async function readQoderSession(input: {
  nativeSessionId: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  cursor: QoderSessionCursor;
}): Promise<QoderSessionReading | null> {
  const { cursor, signal } = input;
  const known = cursor.file && (await fs.stat(cursor.file).catch(() => null))?.isFile()
    ? cursor.file
    : null;
  const file = known ?? await findQoderSessionTranscript(input.nativeSessionId, input.env, signal);
  if (!file || signal?.aborted) return null;
  const size = (await fs.stat(file).catch(() => null))?.size;
  if (size === undefined) return null;
  if (cursor.file !== file || size < cursor.offset) {
    cursor.file = file;
    cursor.offset = 0;
    cursor.credits = 0;
    cursor.usageEntries = 0;
    cursor.requests = new Set<string>();
    cursor.ratio = null;
    cursor.title = null;
  }
  if (size === cursor.offset) return reading(cursor);

  const stream = createReadStream(file, { encoding: 'utf8', start: cursor.offset, highWaterMark: 1024 * 1024 });
  let pending = '';
  let consumed = cursor.offset;
  let aborted = false;
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) { aborted = true; break; }
      pending += chunk as string;
      for (;;) {
        const end = pending.indexOf('\n');
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        consumed += Buffer.byteLength(line) + 1;
        if (Buffer.byteLength(line) <= MAX_LINE_BYTES) consume(line, cursor);
      }
      if (consumed - cursor.offset > MAX_TRANSCRIPT_BYTES) { aborted = true; break; }
    }
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
  if (aborted) return null;
  // A trailing fragment is only consumed once it parses, so a line still being
  // written is read again from its start instead of losing its remainder.
  if (pending && Buffer.byteLength(pending) <= MAX_LINE_BYTES && parses(pending)) {
    consume(pending, cursor);
    consumed += Buffer.byteLength(pending);
  }
  cursor.offset = consumed;
  return reading(cursor);
}

function parses(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

function reading(cursor: QoderSessionCursor): QoderSessionReading {
  return {
    context_usage_ratio: cursor.ratio,
    credits: cursor.usageEntries > 0 ? cursor.credits : null,
    title: cursor.title,
  };
}
