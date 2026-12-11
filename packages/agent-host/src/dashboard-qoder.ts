import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import type { QoderSessionReading } from './qoder-session-store.ts';

/** Qoder's spend has no allowance to exhaust, so the window is identified by what it measures. */
const CREDITS_WINDOW_ID = 'session_credits';

/**
 * Publishes the two readings Qoder's ACP surface never carries: how much of the
 * context window the session has used, and the credits it has spent.
 *
 * Qoder reports every token count as zero, so no speed and no token usage entry
 * is ever published; the transcript's own ratio is the only context evidence.
 */
export class QoderDashboardCollector {
  private readonly emit: (update: DashboardUpdate) => void;
  private readonly sessionId: () => string | undefined;
  private readonly model: () => string | undefined;

  constructor(options: {
    emit?: (update: DashboardUpdate) => void;
    sessionId: () => string | undefined;
    model?: () => string | undefined;
  }) {
    this.emit = options.emit ?? (() => {});
    this.sessionId = options.sessionId;
    this.model = options.model ?? (() => undefined);
  }

  publish(reading: QoderSessionReading | null): void {
    if (!reading) return;
    const update: DashboardUpdate = {
      version: 1,
      provider: 'qoder',
      observed_at: new Date().toISOString(),
    };
    const nativeSessionId = this.sessionId();
    if (nativeSessionId) update.native_session_id = nativeSessionId;
    const model = this.model();
    if (model) update.model = model;
    if (reading.context_usage_ratio !== null) {
      update.context = {
        used_tokens: null,
        window_tokens: null,
        used_percent: Math.min(100, Math.round(reading.context_usage_ratio * 10000) / 100),
        quality: 'reported',
      };
    }
    if (reading.credits !== null) {
      update.quota = {
        status: 'available',
        windows: [{ id: CREDITS_WINDOW_ID, unit: 'credits', used: reading.credits }],
      };
    }
    if (!update.context && !update.quota) return;
    this.emit(update);
  }
}
