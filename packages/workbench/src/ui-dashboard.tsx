import { t as tr, getLocale, useLocale as useChatLocale } from './lib-i18n.ts';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { DashboardSnapshot } from '../../contracts/src/dashboard.ts';
import { read, toApiError } from './lib-api.ts';
import { createStore, useEventCallback, useStoreSelector } from './lib-store.ts';
import { useFeature } from './lib-caps.ts';
import {
  quotaLevel,
  quotaDisplayViews,
  quotaCompactSegments,
  quotaResetPending,
  quotaResetShortText,
  quotaResetText,
} from './lib-quota-presentation.ts';
import { MascotBadge, SpeedTrail } from './ui-dashboard-speed.tsx';
import { AntigravityQuota } from './ui-dashboard-antigravity.tsx';
import { antigravityCompactQuotaSegments } from './lib-antigravity-quota.ts';
import { QuotaRatioRow } from './ui-dashboard-quota-row.tsx';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { clawdMood, clawdRelativeSpeed, clawdStride, speedMascot } from './lib-clawd.ts';
import {
  dashboardQuotaScopeChanged,
  mergeDashboardReading,
  staleDashboardReading,
  type DashboardReading,
} from './lib-dashboard-reading.ts';
import './styles-dashboard.css';

/** Completed model calls the status-bar speed averages over, weighted by their output tokens. */
const RECENT_SPEED_CALLS = 5;

export interface DashboardMember {
  profileId: string;
  name: string;
  sessionId?: string | null;
}
interface DashboardProps {
  projectId: string;
  contextRequest?: number;
  conversationId?: string;
  teamConversationId?: string;
  sessionId?: string;
  /** Keeps old team runs without a conversation ID isolated from one another. */
  scopeKey?: string;
  members?: DashboardMember[];
  defaultProfileId?: string;
  /** Known conversation provider before the first snapshot arrives. */
  provider?: string;
  /** The conversation view knows whether the current turn is still active. */
  active?: boolean;
}
type DashboardRequest = { project_id: string } & (
  | { conversation_id: string }
  | { team_conversation_id: string; agent_profile_id?: string }
  | { session_id: string }
);
type Reading = { key: string; data?: DashboardReading; error?: string; loading: boolean };
type QuotaReading = {
  key: string;
  busy: boolean;
  quota?: DashboardSnapshot['quota'];
  error?: string;
};
const finite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const temporaryQuotaReasons = new Set([
  'read_failed',
  'rate_limited',
  'node_disconnected',
  'reader_unavailable',
]);
function quotaTemporarilyUnavailable(quota: DashboardSnapshot['quota']) {
  return (
    temporaryQuotaReasons.has(quota.reason ?? '') ||
    (quota.reason === 'not_reported' && !!quota.refreshing)
  );
}
// Switching conversations or team members must not replace another scope's last sample.
// Keep a small in-memory history; nothing is persisted or shared across scopes.
const retainedReadings = new Map<string, DashboardReading>();
const dashboardSnapshots = createStore<Record<string, DashboardReading>>({});
const MAX_SHARED_SNAPSHOTS = 64;

function rememberReading(key: string, data: DashboardReading) {
  retainedReadings.delete(key);
  retainedReadings.set(key, data);
  if (retainedReadings.size > 128) retainedReadings.delete(retainedReadings.keys().next().value!);
  const current = dashboardSnapshots.get();
  const kept = Object.keys(current).filter((existing) => existing !== key);
  const start = Math.max(0, kept.length - (MAX_SHARED_SNAPSHOTS - 1));
  const next: Record<string, DashboardReading> = {};
  for (let i = start; i < kept.length; i += 1) {
    const existingKey = kept[i]!;
    next[existingKey] = current[existingKey]!;
  }
  next[key] = data;
  dashboardSnapshots.set(next);
}

const number = (value: number, digits = 1) =>
  new Intl.NumberFormat(getLocale(), { maximumFractionDigits: digits }).format(value);
const tokens = (value: number | null | undefined) =>
  finite(value)
    ? value >= 1000000
      ? `${number(value / 1000000, 2)}M`
      : `${number(value / 1000)}K`
    : '—';

/** Canonical request key shared between SessionDashboard and right-sidebar Overview. */
export function dashboardRequestKeyFor(input: {
  projectId: string;
  conversationId?: string | null;
  teamConversationId?: string | null;
  sessionId?: string | null;
  agentProfileId?: string | null;
}): string | null {
  if (!input.projectId) return null;
  const params: DashboardRequest | null = input.conversationId
    ? { project_id: input.projectId, conversation_id: input.conversationId }
    : input.teamConversationId
      ? {
          project_id: input.projectId,
          team_conversation_id: input.teamConversationId,
          ...(input.agentProfileId ? { agent_profile_id: input.agentProfileId } : {}),
        }
      : input.sessionId
        ? { project_id: input.projectId, session_id: input.sessionId }
        : null;
  return params ? JSON.stringify(params) : null;
}

/** Subscribes to live readings published by SessionDashboard without opening a duplicate poller. */
export function useSharedDashboardSnapshot(requestKey: string | null): DashboardReading | undefined {
  const live = useStoreSelector(dashboardSnapshots, (snapshots) =>
    requestKey ? snapshots[requestKey] : undefined,
  );
  if (live) return live;
  return requestKey ? retainedReadings.get(requestKey) : undefined;
}

export type ContextMeterSummary = {
  percent: number | null;
  percentText: string;
  tokenText: string;
  usedText: string;
  capacityText: string;
  level: 'ok' | 'warn' | 'full' | 'unknown';
  note: string | null;
  stale: boolean;
  hasValue: boolean;
  compactText: string;
};

const CONTEXT_PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek',
  minimax: 'MiniMax',
  zcode: 'ZCode',
  grok: 'Grok',
  qoder: 'Qoder',
};

/** Initial-context wording names the conversation's own agent instead of assuming Claude. */
function initializingContextNote(provider: string | null | undefined): string {
  const name = provider ? CONTEXT_PROVIDER_NAMES[provider] : undefined;
  return name
    ? tr(`正在建立 ${name} 会话并读取初始上下文…`, `Initializing the ${name} session and reading its initial context…`)
    : tr('正在建立会话并读取初始上下文…', 'Initializing the session and reading its initial context…');
}

/** Pure context-meter projection aligned with DashboardSurface calculations and bilingual wording. */
export function summarizeDashboardContext(
  data: DashboardReading | undefined,
  opts?: { active?: boolean; loading?: boolean },
): ContextMeterSummary {
  const context = data?.context;
  const contextKnown = context?.quality !== 'unavailable';
  const reportedPercent =
    contextKnown && finite(context?.used_percent) ? context.used_percent : null;
  const derivedPercent =
    contextKnown &&
    reportedPercent === null &&
    finite(context?.used_tokens) &&
    finite(context?.window_tokens) &&
    context.window_tokens > 0
      ? Math.min(100, (context.used_tokens / context.window_tokens) * 100)
      : null;
  const percent = reportedPercent ?? derivedPercent;
  const percentText = percent !== null ? `${number(percent)}%` : '—';
  const usedText = contextKnown && finite(context?.used_tokens) ? tokens(context.used_tokens) : '—';
  const capacityText = finite(context?.window_tokens) ? tokens(context.window_tokens) : '—';
  const tokenText =
    (contextKnown && finite(context?.used_tokens)) || finite(context?.window_tokens)
      ? `${usedText} / ${capacityText}`
      : '';
  const level: ContextMeterSummary['level'] =
    percent === null ? 'unknown' : percent >= 90 ? 'full' : percent >= 70 ? 'warn' : 'ok';
  const stale = Boolean(context?.stale);
  const hasValue = Boolean(contextKnown && (percent !== null || finite(context?.used_tokens)));
  const initialContextPhase = data?.context_phase;
  const contextCompaction =
    !hasValue && (context?.reason === 'compacting' || context?.reason === 'compacted')
      ? context.reason
      : null;
  const compactText =
    contextCompaction === 'compacted'
      ? tr('已压缩', 'Compacted')
      : contextCompaction === 'compacting'
        ? tr('压缩中', 'Compacting')
        : !hasValue && initialContextPhase === 'initializing'
          ? tr('初始化中', 'Initializing')
          : !hasValue && initialContextPhase === 'unavailable'
            ? tr('待初始化', 'Not initialized')
            : percentText;
  const note =
    initialContextPhase === 'initial' && hasValue
      ? null
      : initialContextPhase === 'initializing' && !hasValue
        ? initializingContextNote(data?.provider)
        : initialContextPhase === 'unavailable' && !hasValue
          ? tr(
              '初始上下文尚未就绪，可以继续发送消息。',
              'Initial context is not ready. You can still send a message.',
            )
          : contextCompaction === 'compacted'
            ? tr('已压缩，等待更新用量', 'Compacted; waiting for updated usage')
            : contextCompaction === 'compacting'
              ? tr('正在压缩上下文', 'Compacting context')
              : !hasValue
                ? opts?.loading
                  ? tr('读取中', 'Loading')
                  : context?.reason === 'model_changed'
                    ? tr('已切换模型，发送下一条消息后更新', 'Model changed; updates on the next message')
                    : data?.session_id === null
                      ? tr('尚未开始', 'Not started')
                      : opts?.active
                        ? tr('正在等待本轮用量', "Waiting for this turn's usage")
                        : tr('暂不可用', 'Unavailable')
                : stale
                  ? tr('上次读数，等待新用量', 'Last reading; waiting for new usage')
                  : null;
  return {
    percent,
    percentText,
    tokenText,
    usedText,
    capacityText,
    level,
    note,
    stale,
    hasValue,
    compactText,
  };
}

/** Metrics and member selection stay in memory. */
export function SessionDashboard(props: DashboardProps) {
  useChatLocale();
  const capability = useFeature('agent_dashboard');
  if (capability.flag !== true) return null;
  const key = `${props.projectId}/${props.conversationId ?? props.teamConversationId ?? props.scopeKey ?? props.sessionId ?? 'empty'}`;
  return <DashboardSurface key={key} {...props} />;
}

function DashboardSurface({
  projectId,
  conversationId,
  teamConversationId,
  sessionId,
  members = [],
  defaultProfileId,
  contextRequest = 0,
  provider,
  active = false,
}: DashboardProps) {
  useChatLocale();
  const quotaRefreshCapability = useFeature('dashboard_quota_refresh');
  const root = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(defaultProfileId ?? members[0]?.profileId ?? '');
  const [visible, setVisible] = useState(() => !document.hidden);
  const [onScreen, setOnScreen] = useState(true);
  const [reading, setReading] = useState<Reading>({ key: '', loading: false });
  const [quotaReading, setQuotaReading] = useState<QuotaReading>({ key: '', busy: false });
  const [, updateRetryClock] = useState(0);
  const quotaRequest = useRef<{ key: string; controller: AbortController } | null>(null);
  const quotaGeneration = useRef(0);
  const latestQuota = useRef<{ key: string; quota: DashboardSnapshot['quota'] } | null>(null);
  const latestSnapshot = useRef<{ key: string; data: DashboardReading } | null>(null);
  const usageOpenRef = useRef(false);
  const idleWarmPollsRef = useRef(1);
  const reschedulePollRef = useRef<(() => void) | null>(null);
  const choices = [...new Map(members.map((member) => [member.profileId, member])).values()];
  const member =
    choices.find((item) => item.profileId === selected) ??
    choices.find((item) => item.profileId === defaultProfileId) ??
    choices[0];
  const params: DashboardRequest | null = conversationId
    ? { project_id: projectId, conversation_id: conversationId }
    : teamConversationId
      ? {
          project_id: projectId,
          team_conversation_id: teamConversationId,
          ...(member ? { agent_profile_id: member.profileId } : {}),
        }
      : member?.sessionId || sessionId
        ? { project_id: projectId, session_id: member?.sessionId ?? sessionId! }
        : null;
  const requestKey = params ? JSON.stringify(params) : '';
  const activeScope = useRef({ key: requestKey, active: visible && onScreen });
  activeScope.current = { key: requestKey, active: visible && onScreen };

  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    const observer = new IntersectionObserver((entries) =>
      setOnScreen(entries.some((entry) => entry.isIntersecting)),
    );
    if (root.current) observer.observe(root.current);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const bumpQuotaGeneration = useCallback(() => {
    quotaGeneration.current += 1;
  }, []);

  useEffect(() => {
    bumpQuotaGeneration();
    if (latestQuota.current?.key !== requestKey) latestQuota.current = null;
    setQuotaReading((previous) =>
      previous.key === requestKey ? { ...previous, busy: false } : { key: requestKey, busy: false },
    );
    return () => {
      quotaRequest.current?.controller.abort();
      quotaRequest.current = null;
      bumpQuotaGeneration();
    };
  }, [requestKey, visible, onScreen, bumpQuotaGeneration]);

  useEffect(() => {
    if (!visible || !onScreen || !requestKey) {
      setReading((previous) =>
        previous.key === requestKey
          ? {
              ...previous,
              loading: false,
              ...(previous.data ? { data: staleDashboardReading(previous.data) } : {}),
            }
          : { key: requestKey, loading: false },
      );
      return;
    }
    if (latestSnapshot.current?.key !== requestKey) {
      const previous = retainedReadings.get(requestKey);
      const retained = previous ? staleDashboardReading(previous) : undefined;
      latestSnapshot.current = retained ? { key: requestKey, data: retained } : null;
      if (retained) setReading({ key: requestKey, data: retained, loading: false });
    }
    let disposed = false;
    let timer: number | undefined;
    let inFlight: AbortController | null = null;
    let lastPollCompletedAt = 0;
    let lastSnapshot: DashboardReading | undefined =
      latestSnapshot.current?.key === requestKey ? latestSnapshot.current.data : undefined;
    idleWarmPollsRef.current = 1;
    const query = JSON.parse(requestKey) as DashboardRequest;
    const resolveDelay = (consumeWarm: boolean) => {
      if (active || usageOpenRef.current || lastSnapshot?.context_phase === 'initializing') {
        return 2000;
      }
      if (idleWarmPollsRef.current > 0) {
        if (consumeWarm) idleWarmPollsRef.current -= 1;
        return 2000;
      }
      return 15000;
    };
    const scheduleNext = (fromCompletedAt: boolean, consumeWarm: boolean) => {
      if (disposed || inFlight) return;
      if (timer !== undefined) window.clearTimeout(timer);
      const targetDelay = resolveDelay(consumeWarm);
      const delay =
        fromCompletedAt && lastPollCompletedAt > 0
          ? Math.max(0, targetDelay - (Date.now() - lastPollCompletedAt))
          : targetDelay;
      timer = window.setTimeout(() => {
        timer = undefined;
        void poll();
      }, delay);
    };
    reschedulePollRef.current = () => {
      if (timer !== undefined) scheduleNext(true, false);
    };
    const poll = async () => {
      if (disposed || inFlight) return;
      const controller = new AbortController();
      const quotaVersion = quotaGeneration.current;
      inFlight = controller;
      setReading((previous) =>
        previous.key === requestKey
          ? previous.data && !previous.loading
            ? previous
            : { ...previous, loading: !previous.data }
          : {
              key: requestKey,
              data:
                latestSnapshot.current?.key === requestKey
                  ? latestSnapshot.current.data
                  : undefined,
              loading: true,
            },
      );
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      try {
        const data = await read('dashboard.get', query, controller.signal);
        if (!disposed) {
          const previousData =
            latestSnapshot.current?.key === requestKey ? latestSnapshot.current.data : undefined;
          let receivedData = mergeDashboardReading(previousData, data);
          // A snapshot already in flight must not undo a manual quota refresh.
          if (quotaVersion === quotaGeneration.current || latestQuota.current?.key !== requestKey)
            latestQuota.current = { key: requestKey, quota: receivedData.quota };
          const receivedQuota =
            latestQuota.current?.key === requestKey
              ? latestQuota.current.quota
              : receivedData.quota;
          receivedData = { ...receivedData, quota: receivedQuota };
          lastSnapshot = receivedData;
          latestSnapshot.current = { key: requestKey, data: receivedData };
          rememberReading(requestKey, receivedData);
          setReading({ key: requestKey, data: receivedData, loading: false });
          setQuotaReading((previous) =>
            previous.key === requestKey &&
            previous.error &&
            !previous.busy &&
            receivedQuota.status === 'available' &&
            !receivedQuota.stale &&
            Date.parse(receivedQuota.observed_at ?? '') >
              Date.parse(previous.quota?.observed_at ?? '1970-01-01T00:00:00Z')
              ? { key: requestKey, busy: false, quota: receivedQuota }
              : previous,
          );
        }
      } catch (error) {
        const failure = toApiError(error);
        if (!disposed)
          setReading((previous) => ({
            key: requestKey,
            ...(previous.key === requestKey ? { data: previous.data } : {}),
            error: controller.signal.aborted
              ? tr('读取超时', 'Loading timed out')
              : failure.httpStatus === 401
                ? tr('需要重新登录', 'Sign in again')
                : failure.httpStatus === 403
                  ? tr('无权读取', 'Access denied')
                  : tr('暂时无法读取', 'Temporarily unavailable'),
            loading: false,
          }));
      } finally {
        window.clearTimeout(timeout);
        inFlight = null;
        lastPollCompletedAt = Date.now();
        scheduleNext(false, true);
      }
    };
    void poll();
    return () => {
      disposed = true;
      reschedulePollRef.current = null;
      if (timer !== undefined) window.clearTimeout(timer);
      inFlight?.abort();
    };
  }, [requestKey, visible, onScreen, active]);

  const retained = retainedReadings.get(requestKey);
  const current =
    reading.key === requestKey
      ? reading
      : retained
        ? { key: requestKey, data: staleDashboardReading(retained), loading: true }
        : undefined;
  const data = current?.data;
  const context = data?.context;
  const speed = data?.speed;
  const quotaStatus = quotaReading.key === requestKey ? quotaReading : undefined;
  const quota = data?.quota ?? quotaStatus?.quota;
  const stale = !!current?.error || !visible || !onScreen;

  const contextKnown = context?.quality !== 'unavailable';
  const reportedPercent =
    contextKnown && finite(context?.used_percent) ? context.used_percent : null;
  const derivedPercent =
    contextKnown &&
    reportedPercent === null &&
    finite(context?.used_tokens) &&
    finite(context?.window_tokens) &&
    context.window_tokens > 0
      ? Math.min(100, (context.used_tokens / context.window_tokens) * 100)
      : null;
  const contextPercent = reportedPercent ?? derivedPercent;
  const contextPercentText = contextPercent !== null ? `${number(contextPercent)}%` : '—';
  const contextUsedText =
    contextKnown && finite(context?.used_tokens) ? tokens(context.used_tokens) : '—';
  const contextCapacityText =
    finite(context?.window_tokens) ? tokens(context.window_tokens) : '—';
  const contextTokenText =
    (contextKnown && finite(context?.used_tokens)) || finite(context?.window_tokens)
      ? `${contextUsedText} / ${contextCapacityText}`
      : '';
  const contextLevel = contextPercent === null ? 'unknown' : quotaLevel(contextPercent);
  const contextStale = stale || !!context?.stale;
  const contextHasValue = contextKnown && (contextPercent !== null || finite(context?.used_tokens));
  const initialContextPhase = data?.context_phase;
  const contextCompaction = !contextHasValue &&
    (context?.reason === 'compacting' || context?.reason === 'compacted') ? context.reason : null;
  const contextCompactText = contextCompaction === 'compacted' ? tr('已压缩', 'Compacted')
    : contextCompaction === 'compacting' ? tr('压缩中', 'Compacting')
    : !contextHasValue && initialContextPhase === 'initializing' ? tr('初始化中', 'Initializing')
    : !contextHasValue && initialContextPhase === 'unavailable' ? tr('待初始化', 'Not initialized')
    : contextPercentText;
  const contextNote = initialContextPhase === 'initial' && contextHasValue
    ? null
    : initialContextPhase === 'initializing' && !contextHasValue
      ? initializingContextNote(data?.provider ?? provider)
      : initialContextPhase === 'unavailable' && !contextHasValue
        ? tr('初始上下文尚未就绪，可以继续发送消息。', 'Initial context is not ready. You can still send a message.')
        : contextCompaction === 'compacted'
    ? tr('已压缩，等待更新用量', 'Compacted; waiting for updated usage')
    : contextCompaction === 'compacting'
      ? tr('正在压缩上下文', 'Compacting context')
      : !contextHasValue
        ? current?.loading
          ? tr('读取中', 'Loading')
          : context?.reason === 'model_changed'
            ? tr('已切换模型，发送下一条消息后更新', 'Model changed; updates on the next message')
            : !requestKey || data?.session_id === null
              ? tr('尚未开始', 'Not started')
              : active
                ? tr('正在等待本轮用量', "Waiting for this turn's usage")
                : tr('暂不可用', 'Unavailable')
        : contextStale
          ? tr('上次读数，等待新用量', 'Last reading; waiting for new usage')
          : null;

  const effectiveProvider = data?.provider ?? provider;
  const isAntigravity = effectiveProvider === 'antigravity';
  const isCodex = effectiveProvider === 'codex';
  const speedKnown = speed?.quality !== 'unavailable' && finite(speed?.tokens_per_second);
  // A completed sample marked stale is the previous output, kept visible while
  // context maintenance has no generation speed of its own.
  const previousSpeed = speedKnown && (!!speed?.stale || stale);
  const speedInactive =
    !active && (speed?.phase === 'idle' || stale || (!!speed?.stale && !previousSpeed));
  const speedSamples = (speed?.samples ?? [])
    .map((sample) => sample.tokens_per_second)
    .filter((value) => finite(value));
  // The newest measured call leads. Older Hosts may only supply a single speed reading.
  const latestSpeed = speedSamples.at(-1) ?? (speedKnown ? speed!.tokens_per_second! : null);
  // Antigravity emits live per-step estimates during a turn and calibrates them at turn end;
  // show the rolling recent-sample mean to contrast with latest/peak.
  const recentAverageSpeed = speedSamples.length
    ? speedSamples.reduce((sum, value) => sum + value, 0) / speedSamples.length
    : speedKnown
      ? speed!.tokens_per_second!
      : null;
  const speedAverageLabel = isAntigravity
    ? tr('近期平均', 'Recent average')
    : isCodex && previousSpeed ? tr('上次平均', 'Last measured turn average') : tr('本轮平均', 'Turn average');
  const speedAverageValue = isAntigravity
    ? recentAverageSpeed
    : speedKnown && (!isCodex || speedSamples.length > 0)
      ? speed!.tokens_per_second!
      : null;
  // Older Codex snapshots only contain one response rate. It supplies the headline,
  // but carries neither the per-call history nor a verified aggregate for the turn.
  const peakSpeed = speedSamples.length ? Math.max(...speedSamples) : isCodex ? null : latestSpeed;
  // The status bar shows the recent calls weighted by their tokens (their tokens over their time):
  // a single short tool call measures in a fraction of a second, so its speed swings with network
  // timing and made the bar jump. The popover still shows every call as it was measured.
  // Antigravity's samples are live per-step estimates refreshed while a turn streams, so its bar
  // keeps following the latest one.
  const recentCalls = (isAntigravity ? [] : speed?.samples ?? [])
    .filter((sample) => finite(sample.tokens_per_second) && sample.tokens_per_second > 0 &&
      finite(sample.output_tokens) && sample.output_tokens > 0)
    .slice(-RECENT_SPEED_CALLS);
  const recentSeconds = recentCalls.reduce((sum, sample) => sum + sample.output_tokens / sample.tokens_per_second, 0);
  const recentWeightedSpeed = recentSeconds > 0
    ? recentCalls.reduce((sum, sample) => sum + sample.output_tokens, 0) / recentSeconds
    : null;
  const barSpeed = recentWeightedSpeed ?? latestSpeed;
  const speedEstimate = isCodex && (speed?.quality === 'estimated' || speedSamples.length > 0) ? '≈' : '';
  const formatSpeed = (value: number) => speedEstimate + number(value);
  const speedCompact = barSpeed !== null ? `${formatSpeed(barSpeed)} tok/s` : '—';
  const speedTitle = speedSamples.length && !(isCodex && previousSpeed)
    ? tr('最新速度', 'Latest speed')
    : tr('上次输出速度', 'Last output speed');
  const lastCall = speed?.samples?.at(-1);
  const latestTokens = lastCall?.output_tokens ?? speed?.output_tokens;
  const latestSeconds = lastCall && lastCall.tokens_per_second > 0
    ? lastCall.output_tokens / lastCall.tokens_per_second
    : finite(speed?.duration_ms) ? speed.duration_ms / 1000 : null;
  const speedDetail = isCodex && latestSpeed !== null && finite(latestTokens) && finite(latestSeconds)
    ? tr('可测文本输出 {0} tok ÷ 计速时长 {1} s', '{0} measured text tokens over {1} s',
      { 0: number(latestTokens, 0), 1: number(latestSeconds, 3) })
    : undefined;
  const recentSpeedDetail = isCodex && recentWeightedSpeed !== null
    ? tr('最近 {0} 次可测调用的非推理文本输出总量 ÷ 对应计速总时长', 'Non-reasoning text output divided by measured time over the last {0} calls',
      { 0: recentCalls.length })
    : speedDetail;

  const rawQuotaWindows = useMemo(() => quota?.windows ?? [], [quota?.windows]);
  const views = quotaDisplayViews(rawQuotaWindows);
  const now = Date.now();
  // Antigravity reports a 5-hour + weekly pair per model family; it gets a grouped layout.
  const antigravityQuota = isAntigravity && views.some((view) => view.kind === 'ratio');
  const quotaSegments = antigravityQuota
    ? antigravityCompactQuotaSegments(rawQuotaWindows, data?.model, now)
    : quotaCompactSegments(rawQuotaWindows, now, data?.provider);
  const quotaStale = stale || !!quota?.stale || !!quotaStatus?.error;
  const quotaTemporary =
    !!quota && (quotaTemporarilyUnavailable(quota) || quota.status === 'error');
  // Qoder exposes neither usage/quota nor account probing over ACP. Its reader answers
  // `unsupported_provider`, so the whole allowance surface stays hidden and no refresh
  // is ever issued for it.
  const quotaUnsupported = effectiveProvider === 'qoder';
  // Claude, DSH and Grok keep their quota surface while the next reading is pending, so the
  // toolbar does not shift when it arrives (Grok's first CLI read can take many seconds).
  // Codex can use an API/proxy configuration with no readable account quota.
  const showQuota =
    !quotaUnsupported &&
    (views.length > 0 || data?.provider === 'claude' || data?.provider === 'dsh' || data?.provider === 'grok' || quotaTemporary);
  const retryAt =
    quota?.reason === 'rate_limited' && quota.retry_after ? Date.parse(quota.retry_after) : NaN;
  const quotaRateLimited = Number.isFinite(retryAt) && retryAt > Date.now();
  const quotaBusy = !!quotaStatus?.busy || !!quota?.refreshing;
  const quotaLoading = quotaBusy || current?.loading || (!current && !!requestKey);
  const allQuotaPending =
    quotaSegments.length === 0 || quotaSegments.every((segment) => segment.pending);
  const quotaCompactFallback =
    showQuota && allQuotaPending
      ? quota?.reason === 'auth_required'
        ? tr('额度 未登录', 'Quota signed out')
        : quota?.reason === 'permission_required'
          ? tr('额度 无权限', 'Quota no access')
          : quota?.reason === 'node_disconnected'
            ? tr('节点离线', 'Node offline')
            : null
      : null;
  const usageLabel = [
    tr('会话用量', 'Conversation usage'),
    `${tr('上下文', 'Context')} ${contextCompactText}`,
    ...(quotaCompactFallback
      ? [quotaCompactFallback]
      : quotaSegments.map((segment) => [segment.spoken, segment.reset].filter(Boolean).join(' · '))),
    `${tr('输出速度', 'Output speed')} ${speedCompact}`,
  ]
    .filter((part): part is string => !!part)
    .join(' · ');

  // Keep settled notes steady during background/hover refreshes so the popover height never jumps.
  const rawQuotaNote = quotaStatus?.error ?? current?.error ?? quotaMessage(quota);
  const quotaNoteText =
    views.length > 0 && quota?.reason === 'rate_limited'
      ? ''
      : !views.length && quotaLoading
        ? ''
        : rawQuotaNote;
  const hasContextBarReading =
    contextPercent !== null ||
    contextCompaction !== null ||
    initialContextPhase === 'initializing' ||
    initialContextPhase === 'unavailable';
  const hasSpeedBarReading = latestSpeed !== null;
  const hasUrgentQuotaAlert =
    Boolean(quotaCompactFallback) || quotaSegments.some((segment) => segment.level === 'full');
  // When the toolbar is too narrow for quota numbers they collapse into this dot, so a nearly
  // exhausted or signed-out quota is never hidden by the compact layout.
  const quotaAlertLevel = hasUrgentQuotaAlert
    ? 'full'
    : quotaSegments.some((segment) => segment.level === 'high')
      ? 'high'
      : undefined;
  // Antigravity collapses to quiet icons until this conversation produces its first real reading
  // (or an urgent quota/auth warning needs attention), matching Antigrative Dashboard.
  const compactEmpty =
    isAntigravity && !hasContextBarReading && !hasSpeedBarReading && !hasUrgentQuotaAlert;
  const [springExpanding, setSpringExpanding] = useState(false);
  const expandTracker = useRef({
    key: requestKey,
    seenEmpty: false,
    wasCompactEmpty: compactEmpty,
  });
  useEffect(() => {
    const tracker = expandTracker.current;
    if (tracker.key !== requestKey) {
      tracker.key = requestKey;
      tracker.seenEmpty = compactEmpty && (!!data || !requestKey);
      tracker.wasCompactEmpty = compactEmpty;
      setSpringExpanding(false);
      return;
    }
    if (compactEmpty) {
      if (data || !requestKey) tracker.seenEmpty = true;
      tracker.wasCompactEmpty = true;
      return;
    }
    const shouldSpring = tracker.wasCompactEmpty && tracker.seenEmpty;
    tracker.wasCompactEmpty = false;
    tracker.seenEmpty = false;
    if (!shouldSpring) return;
    setSpringExpanding(true);
    const timer = window.setTimeout(() => setSpringExpanding(false), 480);
    return () => window.clearTimeout(timer);
  }, [requestKey, compactEmpty, data]);
  // The mascot's gait follows the newest call against the recent window, and rests off screen.
  const speedRelative = clawdRelativeSpeed(speedSamples);
  const clawd = {
    mascot: speedMascot(data?.provider ?? provider),
    mood:
      visible && onScreen
        ? clawdMood({ active, relative: speedRelative, observedAt: speed?.observed_at, now })
        : ('idle' as const),
    stride: clawdStride(speedRelative),
  };

  // Relative ages and reset deadlines keep moving even without a fresh sample.
  useEffect(() => {
    if (!visible || !onScreen) return;
    const futureResets = rawQuotaWindows
      .map((window) => Date.parse(window.resets_at ?? '') - Date.now())
      .filter((ms) => ms > 0);
    const timer = window.setTimeout(
      () => updateRetryClock((value) => value + 1),
      Math.min(30000, ...futureResets.map((ms) => ms + 20)),
    );
    return () => window.clearTimeout(timer);
  }, [visible, onScreen, now, rawQuotaWindows]);

  useEffect(() => {
    if (!quotaRateLimited) return;
    const timer = window.setTimeout(
      () => updateRetryClock((value) => value + 1),
      Math.min(2147483647, Math.max(1, retryAt - Date.now() + 20)),
    );
    return () => window.clearTimeout(timer);
  }, [retryAt, quotaRateLimited]);

  const refreshQuota = async () => {
    if (
      !requestKey ||
      !visible ||
      !onScreen ||
      quotaUnsupported ||
      quotaRefreshCapability.flag !== true ||
      quotaRequest.current ||
      quotaBusy
    )
      return;
    const key = requestKey;
    const requestedSnapshot =
      latestSnapshot.current?.key === key ? latestSnapshot.current.data : undefined;
    const controller = new AbortController();
    quotaRequest.current = { key, controller };
    quotaGeneration.current++;
    setQuotaReading({ key, busy: true, quota });
    const timeout = window.setTimeout(
      () => controller.abort(),
      effectiveProvider === 'antigravity' ? 52000 : 30000,
    );
    const isCurrent = () =>
      quotaRequest.current?.controller === controller &&
      activeScope.current.key === key &&
      activeScope.current.active;
    try {
      const refreshed = await read(
        'dashboard.quota.refresh',
        JSON.parse(key) as DashboardRequest,
        controller.signal,
      );
      if (!isCurrent()) return;
      quotaGeneration.current++;
      const previousData =
        latestSnapshot.current?.key === key ? latestSnapshot.current.data : undefined;
      // The same conversation can select another provider/account while this
      // refresh is pending. An old reply must not replace that newer source.
      if (
        previousData &&
        dashboardQuotaScopeChanged(refreshed, previousData) &&
        (!requestedSnapshot || dashboardQuotaScopeChanged(requestedSnapshot, previousData))
      ) {
        setQuotaReading({ key, busy: false, quota: previousData.quota });
        return;
      }
      const receivedQuota = previousData
        ? mergeDashboardReading(previousData, { ...previousData, quota: refreshed.quota }).quota
        : refreshed.quota;
      latestQuota.current = { key, quota: receivedQuota };
      // Keep newer context and speed values; this request refreshes only quota.
      setReading((previous) =>
        previous.key === key && previous.data
          ? { ...previous, data: { ...previous.data, quota: receivedQuota } }
          : previous,
      );
      if (previousData)
        latestSnapshot.current = { key, data: { ...previousData, quota: receivedQuota } };
      if (latestSnapshot.current?.key === key) rememberReading(key, latestSnapshot.current.data);
      setQuotaReading({ key, busy: false, quota: receivedQuota });
    } catch (error) {
      if (!isCurrent()) return;
      const failure = toApiError(error);
      const message =
        failure.httpStatus === 401
          ? tr('需要重新登录 Crossnode', 'Sign in to Crossnode again')
          : failure.httpStatus === 403
            ? tr('没有额度查询权限', 'Quota access denied')
            : undefined;
      setQuotaReading({ key, busy: false, quota, ...(message ? { error: message } : {}) });
    } finally {
      window.clearTimeout(timeout);
      if (quotaRequest.current?.controller === controller) quotaRequest.current = null;
    }
  };
  const refreshQuotaRef = useRef(refreshQuota);
  refreshQuotaRef.current = refreshQuota;
  const lastHoverRefresh = useRef(0);
  const previousActivity = useRef({ key: requestKey, active });
  const pendingQuotaRefresh = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousActivity.current;
    previousActivity.current = { key: requestKey, active };
    if (previous.key !== requestKey) {
      pendingQuotaRefresh.current = null;
      lastHoverRefresh.current = 0;
    } else if (previous.active && !active) pendingQuotaRefresh.current = requestKey;
  }, [active, requestKey]);
  const handleUsageOpenChange = (isOpen: boolean) => {
    usageOpenRef.current = isOpen;
    if (!isOpen) idleWarmPollsRef.current = 1;
    reschedulePollRef.current?.();
    if (
      !isOpen ||
      !requestKey ||
      !visible ||
      !onScreen ||
      quotaRefreshCapability.flag !== true ||
      quotaRateLimited ||
      quotaRequest.current ||
      quotaBusy
    )
      return;
    // Idle Claude quota does not change without a turn and local reset timers already zero out
    // expired windows; users can click the explicit refresh button after external CLI usage.
    if (
      data?.provider === 'claude' &&
      quota?.status === 'available' &&
      rawQuotaWindows.length > 0
    )
      return;
    const nowMs = Date.now();
    if (nowMs - lastHoverRefresh.current < 5000) return;
    lastHoverRefresh.current = nowMs;
    void refreshQuotaRef.current();
  };
  useEffect(() => {
    if (
      pendingQuotaRefresh.current !== requestKey ||
      active ||
      !requestKey ||
      !visible ||
      !onScreen ||
      quotaRefreshCapability.flag !== true ||
      quotaBusy ||
      quotaRateLimited ||
      quotaRequest.current
    )
      return;
    pendingQuotaRefresh.current = null;
    // Claude turns emit real-time rate_limit_event telemetry directly, and Antigravity
    // quota probes are heavier; skip a redundant post-turn refresh when a fresh reading
    // was just observed.
    const observedMs = Date.parse(quota?.observed_at ?? '');
    const nowMs = Date.now();
    const claudeAlreadyFresh =
      data?.provider === 'claude' &&
      quota?.status === 'available' &&
      !quota.stale &&
      rawQuotaWindows.length > 0 &&
      !rawQuotaWindows.some((w) => w.resets_at && Date.parse(w.resets_at) <= nowMs) &&
      Number.isFinite(observedMs) &&
      nowMs - observedMs < 30000;
    const antigravityAlreadyFresh =
      data?.provider === 'antigravity' &&
      quota?.status === 'available' &&
      !quota.stale &&
      rawQuotaWindows.length > 0 &&
      Number.isFinite(observedMs) &&
      nowMs - observedMs < 30000;
    if (claudeAlreadyFresh || antigravityAlreadyFresh) return;
    void refreshQuotaRef.current();
  }, [
    active,
    requestKey,
    visible,
    onScreen,
    quotaRefreshCapability.flag,
    quotaBusy,
    quotaRateLimited,
    data?.provider,
    quota?.status,
    quota?.stale,
    quota?.observed_at,
    rawQuotaWindows,
  ]);

  return (
    <div
      ref={root}
      className="session-dashboard"
      aria-label={tr('会话用量', 'Conversation usage')}
    >
        <>
          {choices.length > 1 && (
            <MetricPopover
              label={tr('查看 {0} 的用量', 'View usage for {0}', {
                0: member?.name ?? tr('成员', 'Member'),
              })}
              trigger={
                <>
                  <span className="dashboard-member-name">
                    {member?.name ?? tr('成员', 'Member')}
                  </span>
                  <Chevron />
                </>
              }
              className="dashboard-member"
            >
              {(close) => (
                <div
                  className="dashboard-members"
                  role="group"
                  aria-label={tr('查看成员', 'View member')}
                >
                  {choices.map((option) => (
                    <button
                      type="button"
                      key={option.profileId}
                      className="dashboard-member-option"
                      aria-pressed={option.profileId === member?.profileId}
                      onClick={() => {
                        setSelected(option.profileId);
                        close();
                      }}
                    >
                      <span>{option.name}</span>
                      <span aria-hidden="true">
                        {option.profileId === member?.profileId ? '✓' : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </MetricPopover>
          )}
          <MetricPopover
            label={usageLabel}
            className="dashboard-usage"
            openRequest={contextRequest}
            onOpenChange={handleUsageOpenChange}
            triggerProps={{
              'data-provider': effectiveProvider || undefined,
              'data-compact-empty': compactEmpty ? 'true' : undefined,
              'data-expanding': springExpanding ? 'spring' : undefined,
            }}
            trigger={
              compactEmpty ? (
                <>
                  <span className="dashboard-compact-context" title={tr('上下文', 'Context')}>
                    <ContextRing percent={null} stale={contextStale} minimal />
                  </span>
                  <span className="dashboard-usage-speed" data-empty="true">
                    <MascotBadge mascot={clawd.mascot} mood={clawd.mood} stride={clawd.stride} />
                  </span>
                </>
              ) : (
                <>
                  <span className="dashboard-compact-context" title={tr('上下文', 'Context')}>
                    <ContextRing
                      percent={contextPercent}
                      stale={contextStale}
                      minimal={isAntigravity}
                    />
                    {(!isAntigravity || hasContextBarReading) && (
                      <span
                        className="dashboard-usage-percent"
                        data-empty={contextPercent === null ? 'true' : undefined}
                        data-stale={contextStale ? 'true' : undefined}
                      >
                        {contextCompactText}
                      </span>
                    )}
                  </span>
                  {(quotaSegments.length > 0 || showQuota) && (
                    <span className="dashboard-usage-sep" data-after="context" aria-hidden="true" />
                  )}
                  {quotaCompactFallback ? (
                    <span className="dashboard-usage-quota" data-stale="true">
                      {quotaCompactFallback}
                    </span>
                  ) : (
                    <>
                      {quotaSegments.map((segment) => (
                        <span
                          className="dashboard-usage-quota"
                          key={segment.id}
                          data-level={segment.level}
                          data-stale={quotaStale ? 'true' : undefined}
                        >
                          <span>{segment.text}</span>
                          {segment.narrowState && (
                            <span className="dashboard-compact-narrow">{segment.narrowState}</span>
                          )}
                          {segment.resetShort && (
                            <span className="dashboard-compact-reset" title={segment.reset}>
                              <span aria-hidden="true">↻</span>
                              {segment.resetShort}
                            </span>
                          )}
                        </span>
                      ))}
                      {!quotaSegments.length && showQuota && (
                        <span className="dashboard-usage-quota">{tr('额度 —', 'Quota —')}</span>
                      )}
                    </>
                  )}
                  {quotaAlertLevel && (
                    <span
                      className="dashboard-quota-dot"
                      data-level={quotaAlertLevel}
                      aria-hidden="true"
                    />
                  )}
                  <span className="dashboard-usage-sep" data-after="quota" aria-hidden="true" />
                  <span
                    className="dashboard-usage-speed"
                    data-empty={speedCompact === '—' ? 'true' : undefined}
                    data-stale={previousSpeed ? 'true' : undefined}
                    title={recentSpeedDetail}
                  >
                    <MascotBadge mascot={clawd.mascot} mood={clawd.mood} stride={clawd.stride} />
                    {(!isAntigravity || hasSpeedBarReading) && (
                      <span className="dashboard-speed-value">{speedCompact}</span>
                    )}
                  </span>
                  <span className="dashboard-usage-chevron">
                    <Chevron />
                  </span>
                </>
              )
            }
          >
            {() => (
              <div className="dashboard-usage-panel">
                <div className="dashboard-panel-body">
                  <section
                    className="dashboard-section"
                    aria-label={tr('当前上下文', 'Current context')}
                  >
                    <div className="dashboard-usage-row">
                      <span className="dashboard-usage-row-label">{tr('上下文', 'Context')}</span>
                      {contextPercent !== null ? (
                        <div
                          className="dashboard-track"
                          data-level={contextLevel}
                          data-stale={contextStale ? 'true' : undefined}
                          aria-hidden="true"
                        >
                          <i style={{ width: `${contextPercent}%` }} />
                        </div>
                      ) : (
                        <span className="dashboard-track-empty" aria-hidden="true" />
                      )}
                      <strong
                        className="dashboard-usage-row-value"
                        data-level={contextLevel === 'unknown' ? undefined : contextLevel}
                        title={tr('已用', 'Used')}
                      >
                        {contextPercentText}
                      </strong>
                      <span className="dashboard-usage-row-meta">{contextTokenText}</span>
                    </div>
                    {contextNote && <p className="dashboard-note">{contextNote}</p>}
                  </section>
                  {showQuota && (
                    <section
                      className="dashboard-section"
                      aria-label={tr('账号额度', 'Account allowance')}
                    >
                      <div className="dashboard-section-head">
                        <h4>{tr('账号额度', 'Account allowance')}</h4>
                        <div className="dashboard-panel-actions" style={{ gap: '4px' }}>
                          <span
                            className="dashboard-quota-status"
                            data-visible={
                              quotaBusy || (quotaRateLimited && allQuotaPending)
                                ? 'true'
                                : undefined
                            }
                            data-busy={quotaBusy ? 'true' : undefined}
                            aria-live="polite"
                            aria-hidden={
                              !(quotaBusy || (quotaRateLimited && allQuotaPending)) || undefined
                            }
                          >
                            {quotaBusy ? (
                              <>
                                {quotaRefreshCapability.flag !== true && <RefreshIcon />}
                                <span>{tr('更新中', 'Updating')}</span>
                              </>
                            ) : quotaRateLimited && allQuotaPending ? (
                              <span>{tr('查询受限', 'Rate limited')}</span>
                            ) : null}
                          </span>
                          {quotaRefreshCapability.flag === true && (
                            <button
                              type="button"
                              className="dashboard-icon-button"
                              aria-label={tr('刷新账号额度', 'Refresh account quota')}
                              title={tr('刷新账号额度', 'Refresh account quota')}
                              aria-busy={quotaBusy || undefined}
                              disabled={quotaBusy}
                              onClick={() => {
                                void refreshQuotaRef.current();
                              }}
                            >
                              <RefreshIcon />
                            </button>
                          )}
                        </div>
                      </div>
                      <SmoothHeight className="dashboard-quota-rows">
                        {antigravityQuota ? (
                          <AntigravityQuota
                            windows={rawQuotaWindows}
                            model={data?.model}
                            now={now}
                            stale={quotaStale}
                          />
                        ) : (
                          <>
                            {views.length === 0 && <p className="dashboard-empty-value">—</p>}
                            {views.map((view) => {
                              const pendingReset = quotaResetPending(view, now);
                              const level = pendingReset ? 'normal' : view.level;
                              const valueLevel = level === 'normal' ? undefined : level;
                              if (view.kind === 'amount')
                                return (
                                  <div
                                    className="dashboard-usage-row dashboard-quota-row dashboard-amount-row"
                                    key={view.id}
                                    data-quota-id={view.id}
                                    data-level={level}
                                  >
                                    <span className="dashboard-usage-row-label" title={view.label}>
                                      {view.rowLabel}
                                    </span>
                                    <strong
                                      className="dashboard-usage-row-value"
                                      data-level={valueLevel}
                                    >
                                      {view.text}
                                    </strong>
                                    {view.detail && (
                                      <p className="dashboard-quota-detail">{view.detail}</p>
                                    )}
                                  </div>
                                );
                              return (
                                <QuotaRatioRow
                                  key={view.id}
                                  view={view}
                                  now={now}
                                  stale={quotaStale}
                                  provider={data?.provider}
                                />
                              );
                            })}
                          </>
                        )}
                      </SmoothHeight>
                      {quotaNoteText && (
                        <p className="dashboard-note" role="status">
                          {quotaNoteText}
                        </p>
                      )}
                    </section>
                  )}
                  <section
                    className="dashboard-section dashboard-speed-section"
                    aria-label={tr('上次输出速度', 'Last output speed')}
                  >
                    <div className="dashboard-speed">
                      <div className="dashboard-speed-main">
                        <div className="dashboard-section-head">
                          <h4 className="dashboard-speed-title">
                            <MascotBadge mascot={clawd.mascot} mood="idle" stride={clawd.stride} />
                            {speedTitle}
                          </h4>
                        </div>
                        <div
                          className="dashboard-speed-value"
                          data-empty={latestSpeed === null ? 'true' : undefined}
                        >
                          <strong title={speedDetail}>{latestSpeed !== null ? formatSpeed(latestSpeed) : '—'}</strong>{' '}
                          <small>tok/s</small>
                        </div>
                      </div>
                      <SpeedTrail samples={speedSamples} mascot={clawd.mascot} mood={clawd.mood} stride={clawd.stride} />
                    </div>
                    <dl className="dashboard-speed-stats">
                      <div>
                        <dt title={isCodex ? tr('可测速响应的非推理输出总量 ÷ 对应文本计速总时长', 'Non-reasoning output across measured calls divided by their total measured text time') : undefined}>{speedAverageLabel}</dt>
                        <dd>{speedAverageValue !== null ? <>{formatSpeed(speedAverageValue)}<small> tok/s</small></> : '—'}</dd>
                      </div>
                      <div>
                        <dt>{isCodex && speedKnown
                          ? previousSpeed ? tr('上次计速输出', 'Last measured output') : tr('计速输出', 'Measured output')
                          : tr('输出', 'Output')}</dt>
                        <dd title={isCodex && finite(speed?.output_tokens) ? number(speed.output_tokens, 0) + ' tok' : undefined}>
                          {finite(speed?.output_tokens) ? <>{isCodex && speed.output_tokens < 1000 ? number(speed.output_tokens, 0) : tokens(speed.output_tokens)}<small> tok</small></> : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt title={isCodex && speedSamples.length ? tr('最近 {0} 次可测调用中的最高均速', 'Highest call average among the last {0} measured calls', { 0: speedSamples.length }) : undefined}>
                          {isCodex ? tr('近期峰值', 'Recent peak') : tr('峰值', 'Peak')}
                        </dt>
                        <dd>{peakSpeed !== null ? <>{formatSpeed(peakSpeed)}<small> tok/s</small></> : '—'}</dd>
                      </div>
                    </dl>
                  </section>
                </div>
              </div>
            )}
          </MetricPopover>
        </>
    </div>
  );
}

function ContextRing({
  percent,
  stale,
  minimal = false,
}: {
  percent: number | null;
  stale?: boolean;
  minimal?: boolean;
}) {
  return (
    <svg
      className="dashboard-ring"
      width="19"
      height="19"
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-level={percent === null ? 'unknown' : quotaLevel(percent)}
      data-stale={stale ? 'true' : undefined}
    >
      <circle className="dashboard-ring-track" cx="12" cy="12" r="8.5" />
      {percent !== null ? (
        <circle
          className="dashboard-ring-value"
          cx="12"
          cy="12"
          r="8.5"
          pathLength="100"
          strokeDasharray={`${Math.max(0, Math.min(100, percent))} 100`}
          transform="rotate(-90 12 12)"
        />
      ) : minimal ? null : (
        <path d="M9 12h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      )}
    </svg>
  );
}
function Chevron() {
  return (
    <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path d="m2 4 3 3 3-3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}
function RefreshIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 11a8 8 0 0 0-14.6-4.4M4 4v4h4m-4 5a8 8 0 0 0 14.6 4.4M20 20v-4h-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function quotaMessage(quota: DashboardSnapshot['quota'] | undefined) {
  if (!quota) return tr('尚未读取额度', 'Quota not loaded');
  switch (quota.reason) {
    case 'unsupported_provider':
      return tr(
        '暂未接入当前供应商的额度查询',
        'Quota queries are not supported for this provider yet',
      );
    case 'unsupported_auth':
      return tr(
        '当前认证方式暂未接入额度查询',
        'Quota queries are not supported for this authentication method yet',
      );
    case 'auth_required':
      return tr(
        'Agent 认证不可用，请检查其原生配置',
        'Agent authentication unavailable. Check its native settings.',
      );
    case 'permission_required':
      return tr('当前认证没有额度读取权限', 'Current credentials cannot read quota');
    case 'rate_limited':
      return tr('额度查询暂时受限', 'Quota query temporarily rate limited');
    case 'node_disconnected':
      return tr('节点未连接', 'Node disconnected');
    case 'reader_unavailable':
      return tr('额度读取组件暂不可用', 'Quota component unavailable');
    case 'read_failed':
      return '';
    case 'not_reported':
      return quota.observed_at
        ? tr('尚未获得额度数据', 'No quota data yet')
        : tr('尚未读取额度', 'Quota not loaded');
    default:
      return quota.status === 'error' || quota.windows.length
        ? ''
        : tr('尚未读取额度', 'Quota not loaded');
  }
}

/** Portalled so the composer's scrolling container never clips the small details. */
function MetricPopover({
  label,
  trigger,
  children,
  className = '',
  stale = false,
  openRequest = 0,
  onOpenChange,
  triggerProps,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  className?: string;
  stale?: boolean;
  openRequest?: number;
  onOpenChange?: (open: boolean) => void;
  triggerProps?: Record<string, string | undefined>;
}) {
  useChatLocale();
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pinned = useRef(false);
  const suppressFocus = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const wasOpen = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const [position, setPosition] = useState<{ left: number; top?: number; bottom?: number } | null>(
    null,
  );
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    onOpenChangeRef.current?.(open);
  }, [open]);
  const cancelClose = () => {
    if (timer.current) window.clearTimeout(timer.current);
  };
  const show = useEventCallback(() => {
    cancelClose();
    document.dispatchEvent(new CustomEvent('crossnode:dashboard-popover', { detail: id }));
    setOpen(true);
  });
  const close = useEventCallback((restoreFocus = false) => {
    cancelClose();
    pinned.current = false;
    setOpen(false);
    if (restoreFocus) {
      suppressFocus.current = true;
      anchor.current?.focus();
      queueMicrotask(() => {
        suppressFocus.current = false;
      });
    }
  });
  const scheduleClose = () => {
    cancelClose();
    timer.current = window.setTimeout(() => {
      if (
        !pinned.current &&
        !anchor.current?.matches(':hover') &&
        !panel.current?.matches(':hover') &&
        document.activeElement !== anchor.current &&
        !panel.current?.contains(document.activeElement)
      )
        setOpen(false);
    }, 120);
  };
  useEffect(() => {
    if (!openRequest) return;
    pinned.current = true;
    show();
    anchor.current?.focus();
  }, [openRequest, show]);
  useEffect(() => () => cancelClose(), []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (
        !anchor.current?.contains(event.target as Node) &&
        !panel.current?.contains(event.target as Node)
      )
        close();
    };
    const focusOutside = (event: FocusEvent) => {
      if (
        !anchor.current?.contains(event.target as Node) &&
        !panel.current?.contains(event.target as Node)
      )
        close();
    };
    const another = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close(true);
      }
    };
    const visibility = () => {
      if (document.hidden) close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('focusin', focusOutside, true);
    document.addEventListener('crossnode:dashboard-popover', another);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('focusin', focusOutside, true);
      document.removeEventListener('crossnode:dashboard-popover', another);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [open, close, id]);
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const place = () => {
      if (!anchor.current || !panel.current) return;
      const box = anchor.current.getBoundingClientRect();
      const { width, height } = panel.current.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, box.right - width));
      const above = box.top - height - 8;
      if (above >= 8) {
        const bottom = Math.max(8, window.innerHeight - box.top + 8);
        setPosition((previous) =>
          previous?.left === left && previous.bottom === bottom && previous.top === undefined
            ? previous
            : { left, bottom },
        );
      } else {
        const top = Math.max(8, Math.min(window.innerHeight - height - 8, box.bottom + 8));
        setPosition((previous) =>
          previous?.left === left && previous.top === top && previous.bottom === undefined
            ? previous
            : { left, top },
        );
      }
    };
    place();
    const observer = new ResizeObserver(place);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [open]);
  return (
    <>
      <button
        type="button"
        ref={anchor}
        className={`dashboard-metric ${className}`}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-stale={stale ? 'true' : undefined}
        {...triggerProps}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') show();
        }}
        onPointerLeave={scheduleClose}
        onFocus={() => {
          if (!suppressFocus.current) show();
        }}
        onBlur={scheduleClose}
        onClick={() => {
          pinned.current = !pinned.current;
          if (pinned.current) show();
          else setOpen(false);
        }}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={panel}
            role="dialog"
            aria-label={label}
            className={`dashboard-popover ${className ? `${className}-popover` : ''}`}
            style={{
              left: position?.left ?? 0,
              ...(position?.bottom !== undefined
                ? { bottom: position.bottom }
                : { top: position?.top ?? 0 }),
              visibility: position ? 'visible' : 'hidden',
            }}
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
            onFocus={cancelClose}
            onBlur={scheduleClose}
          >
            {typeof children === 'function' ? children(() => close(true)) : children}
          </div>,
          document.body,
        )}
    </>
  );
}
