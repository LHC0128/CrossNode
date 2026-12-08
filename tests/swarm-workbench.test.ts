import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSwarmSlots,
  isCoordinatorCalmStandby,
  isSwarmActiveForMainChat,
  isSwarmOpen,
  mergeCallSeatsIntoSwarmInput,
  parseSwarmBoardBodyPrefix,
  pickConversationSwarm,
  resolveTurnSentMentions,
  shouldHideSwarmUserBubble,
  splitTextWithSentMentions,
  swarmSlotCandidates,
  turnSwarmMeta,
  type SentMentionInfo,
} from '../packages/workbench/src/lib-swarm-core.ts';
import {
  composerSegmentsAtoms,
  composerSegmentsEqual,
  composerSegmentsHasContent,
  composerSegmentsLength,
  composerSegmentsMentions,
  composerSegmentsModelText,
  composerSegmentsQuotes,
  formatComposerSegments,
  insertSegmentsAtRange,
  mentionQuoteItem,
  parseComposerDoc,
  serializeComposerDoc,
  type ComposerSegment,
} from '../packages/workbench/src/lib-quote.ts';
import { chatDraftKeyPattern } from '../packages/workbench/chat-storage-contract.ts';
import { analyzeComposerSlash } from '../packages/workbench/src/lib-composer-slash.ts';

const profile = (
  id: string,
  name: string,
  provider: string,
  extra: { model?: string; reasoning_effort?: string; archived_at?: string | null } = {},
) => ({ id, name, provider, node_id: 'local', archived_at: null, ...extra });

const profiles = [
  profile('p_claude', 'Claude Code', 'claude', { model: 'claude-opus-4-6', reasoning_effort: 'high' }),
  profile('p_claude_max', 'Claude Code Max', 'claude'),
  profile('p_codex', 'Codex', 'codex', { model: 'gpt-5.4' }),
  profile('p_agy', 'Antigravity', 'antigravity'),
  profile('p_old', 'Old Agent', 'claude', { archived_at: '2026-01-01T00:00:00.000Z' }),
  profile('p_other', 'Gemini CLI', 'gemini'),
];

test('swarm slot candidates exclude archived profiles and unsupported providers', () => {
  assert.deepEqual(
    swarmSlotCandidates(profiles).map((p) => p.id),
    ['p_claude', 'p_claude_max', 'p_codex', 'p_agy'],
  );
});

test('@ mentions in /swarm text become authorized slots', () => {
  const { slots, mentioned } = extractSwarmSlots(
    '重构支付模块，@Codex 写测试，＠Antigravity 做性能验证。',
    profiles,
  );
  assert.deepEqual(mentioned.map((p) => p.id).sort(), ['p_agy', 'p_codex']);
  const codex = slots.find((slot) => slot.agent_profile_id === 'p_codex');
  assert.deepEqual(codex, {
    agent_profile_id: 'p_codex',
    provider: 'codex',
    node_id: 'local',
    model: 'gpt-5.4',
    reasoning_effort: null,
    max_instances: 1,
    display_label: 'Codex · gpt-5.4',
  });
});

test('longest profile name wins and partial names are not mentions', () => {
  assert.deepEqual(
    extractSwarmSlots('@Claude Code Max 主导', profiles).mentioned.map((p) => p.id),
    ['p_claude_max'],
  );
  assert.deepEqual(
    extractSwarmSlots('@Claude Code 和 @Claude Code Max', profiles).mentioned.map((p) => p.id).sort(),
    ['p_claude', 'p_claude_max'],
  );
  assert.deepEqual(extractSwarmSlots('@Codexes', profiles).mentioned, []);
});

test('e-mail addresses and archived agents are not authorized', () => {
  assert.deepEqual(extractSwarmSlots('发到 ops@Codex 邮箱', profiles).mentioned, []);
  assert.deepEqual(extractSwarmSlots('@Old Agent 帮忙', profiles).mentioned, []);
  assert.deepEqual(extractSwarmSlots('没有提到任何人', profiles).slots, []);
});

test('the same @ mention twice authorizes the agent once', () => {
  const { slots } = extractSwarmSlots('@Codex 写测试，写完让 @Codex 再跑一遍', profiles);
  assert.deepEqual(slots.map((s) => s.agent_profile_id), ['p_codex']);
});

const codexMention = mentionQuoteItem('m1', { profileId: 'p_codex', provider: 'codex', name: 'Codex' });

test('an inline @Agent token sits in the text flow and sends as @Name', () => {
  const doc: ComposerSegment[] = [
    { type: 'text', text: '重构支付，' },
    { type: 'quote', quote: codexMention },
    { type: 'text', text: ' 写测试' },
  ];
  assert.equal(formatComposerSegments(doc), '重构支付，@Codex 写测试');
  assert.deepEqual(composerSegmentsQuotes(doc), []);
  assert.equal(composerSegmentsAtoms(doc).length, 1);
  assert.equal(composerSegmentsLength(doc), composerSegmentsModelText(doc).length);
  assert.equal(composerSegmentsModelText(doc), '重构支付，￼ 写测试');
  assert.equal(composerSegmentsHasContent([{ type: 'quote', quote: codexMention }]), true);
  assert.deepEqual(extractSwarmSlots(formatComposerSegments(doc), profiles).mentioned.map((p) => p.id), ['p_codex']);
});

test('a mention next to a real quote stays inline while the quote stays a block', () => {
  const doc: ComposerSegment[] = [
    { type: 'quote', quote: { id: 'q1', text: '原文片段' } },
    { type: 'text', text: '请 ' },
    { type: 'quote', quote: codexMention },
    { type: 'text', text: ' 看一下' },
  ];
  assert.equal(formatComposerSegments(doc), '> 原文片段\n\n请 @Codex 看一下');
  assert.deepEqual(composerSegmentsQuotes(doc).map((q) => q.id), ['q1']);
});

test('picking from the @ menu replaces the typed @query at the caret, not at the front', () => {
  // "让 @co写测试" with the caret after "@co": the query occupies [2, 5).
  const args: ComposerSegment[] = [{ type: 'text', text: '让 @co写测试' }];
  const { segments, caret } = insertSegmentsAtRange(
    args,
    [{ type: 'quote', quote: codexMention }, { type: 'text', text: ' ' }],
    { start: 2, end: 5 },
  );
  assert.equal(formatComposerSegments(segments), '让 @Codex 写测试');
  assert.equal(segments[1]?.type, 'quote');
  assert.equal(caret, 4);
});

test('the /swarm chip argument carries inline mentions as @Name', () => {
  const state = analyzeComposerSlash({
    useRichQuotes: true,
    segments: [
      { type: 'text', text: '/swarm 修复登录，' },
      { type: 'quote', quote: codexMention },
      { type: 'text', text: ' 补测试' },
    ],
    text: '',
    legacyQuotes: [],
    selection: null,
    commands: [{ name: 'swarm', acceptsArgument: true, requiresArgument: true }],
  });
  assert.equal(state.chipActive, true);
  assert.equal(state.args, '修复登录，@Codex 补测试');
  assert.equal(state.hasTrailingQuotes, false);
});

test('the open swarm wins over newer closed ones; otherwise the newest', () => {
  const closedNew = { id: 's3', status: 'shutdown', created_at: '2026-11-29T03:00:00.000Z' };
  const open = { id: 's2', status: 'paused', created_at: '2026-11-29T02:00:00.000Z' };
  const closedOld = { id: 's1', status: 'completed', created_at: '2026-11-29T01:00:00.000Z' };
  assert.equal(pickConversationSwarm([closedOld, closedNew, open])?.id, 's2');
  assert.equal(pickConversationSwarm([closedOld, closedNew])?.id, 's3');
  assert.equal(pickConversationSwarm([]), null);
  assert.equal(isSwarmOpen(open), true);
  assert.equal(isSwarmOpen({ status: 'needs_attention' }), true);
  assert.equal(isSwarmOpen(closedNew), false);
  assert.equal(isSwarmOpen(null), false);
});

test('inline @Agent mention overrides preserve user-selected model & reasoning_effort in authorized_slots', () => {
  const customMention = mentionQuoteItem('m2', {
    profileId: 'p_claude',
    provider: 'claude',
    name: 'Claude Code',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
  });
  const defaultMention = mentionQuoteItem('m2', {
    profileId: 'p_claude',
    provider: 'claude',
    name: 'Claude Code',
  });
  // Changing model/effort on a mention must mark segments unequal so InlineQuoteInput updates the DOM pill.
  assert.equal(
    composerSegmentsEqual([{ type: 'quote', quote: defaultMention }], [{ type: 'quote', quote: customMention }]),
    false,
  );
  const doc: ComposerSegment[] = [
    { type: 'text', text: '让 ' },
    { type: 'quote', quote: customMention },
    { type: 'text', text: ' 写文档，再让 @Codex 复核' },
  ];
  const mentions = composerSegmentsMentions(doc);
  assert.equal(mentions.length, 1);
  const { slots, mentioned } = extractSwarmSlots(formatComposerSegments(doc), profiles, mentions);
  assert.deepEqual(
    mentioned.map((p) => p.id),
    ['p_claude', 'p_codex'],
  );
  const claudeSlot = slots.find((s) => s.agent_profile_id === 'p_claude');
  assert.deepEqual(claudeSlot, {
    agent_profile_id: 'p_claude',
    provider: 'claude',
    node_id: 'local',
    model: 'claude-sonnet-4-6',
    reasoning_effort: 'medium',
    max_instances: 1,
    display_label: 'Claude Code · claude-sonnet-4-6',
  });
  // Overriding model with effort=null must not leak the profile's default effort onto the new model.
  const modelOnly = extractSwarmSlots('@Claude Code 写文档', profiles, [
    { profileId: 'p_claude', model: 'claude-haiku-4-5', effort: null },
  ]);
  assert.equal(modelOnly.slots.length, 1);
  assert.equal(modelOnly.slots[0]?.model, 'claude-haiku-4-5');
  assert.equal(modelOnly.slots[0]?.reasoning_effort, null);
});

test('isSwarmActiveForMainChat is true only for active and needs_attention', () => {
  assert.equal(isSwarmActiveForMainChat({ status: 'active' }), true);
  assert.equal(isSwarmActiveForMainChat({ status: 'needs_attention' }), true);
  assert.equal(isSwarmActiveForMainChat({ status: 'paused' }), false);
  assert.equal(isSwarmActiveForMainChat({ status: 'completed' }), false);
  assert.equal(isSwarmActiveForMainChat({ status: 'cancelled' }), false);
  assert.equal(isSwarmActiveForMainChat({ status: 'shutdown' }), false);
  assert.equal(isSwarmActiveForMainChat(null), false);
  assert.equal(isSwarmActiveForMainChat(undefined), false);
});

test('direct main-chat @Agent mentions without /swarm preserve inline model & reasoning_effort overrides', () => {
  const codexCustom = mentionQuoteItem('m_direct_1', {
    profileId: 'p_codex',
    provider: 'codex',
    name: 'Codex',
    model: 'gpt-5.4-mini',
    effort: 'high',
  });
  const doc: ComposerSegment[] = [
    { type: 'text', text: '把接口单测补齐，请 ' },
    { type: 'quote', quote: codexCustom },
    { type: 'text', text: ' 顺便压测一下，再叫 @Antigravity 复查' },
  ];
  const text = formatComposerSegments(doc);
  assert.equal(text, '把接口单测补齐，请 @Codex 顺便压测一下，再叫 @Antigravity 复查');
  const mentions = composerSegmentsMentions(doc);
  assert.equal(mentions.length, 1);
  const { slots, mentioned } = extractSwarmSlots(text, profiles, mentions);
  assert.deepEqual(
    mentioned.map((p) => p.id),
    ['p_codex', 'p_agy'],
  );
  assert.deepEqual(slots.find((s) => s.agent_profile_id === 'p_codex'), {
    agent_profile_id: 'p_codex',
    provider: 'codex',
    node_id: 'local',
    model: 'gpt-5.4-mini',
    reasoning_effort: 'high',
    max_instances: 1,
    display_label: 'Codex · gpt-5.4-mini',
  });
  assert.deepEqual(slots.find((s) => s.agent_profile_id === 'p_agy'), {
    agent_profile_id: 'p_agy',
    provider: 'antigravity',
    node_id: 'local',
    model: null,
    reasoning_effort: null,
    max_instances: 1,
    display_label: 'Antigravity',
  });
});

test('shouldHideSwarmUserBubble keeps attachment-only Swarm dispatch turns visible and hides followup reports', () => {
  const dispatchMeta = { swarm_id: 'sw_1', role: 'coordinator', phase: 'dispatch' } as const;
  const followupMeta = {
    swarm_id: 'sw_1',
    role: 'coordinator',
    phase: 'report',
    is_followup_report: true,
  } as const;

  assert.equal(
    shouldHideSwarmUserBubble({
      text: '',
      attachments: [{ artifact_id: 'art_1' }],
      swarm: dispatchMeta,
    } as Parameters<typeof shouldHideSwarmUserBubble>[0]),
    false,
  );
  assert.equal(
    shouldHideSwarmUserBubble({
      text: '   ',
      attachments: [],
      swarm: dispatchMeta,
    } as Parameters<typeof shouldHideSwarmUserBubble>[0]),
    true,
  );
  assert.equal(
    shouldHideSwarmUserBubble({
      text: 'follow-up summary',
      attachments: [{ artifact_id: 'art_1' }],
      swarm: followupMeta,
    } as Parameters<typeof shouldHideSwarmUserBubble>[0]),
    true,
  );
  assert.equal(
    shouldHideSwarmUserBubble({
      text: '',
      attachments: [],
    }),
    false,
  );
});

test('mergeCallSeatsIntoSwarmInput folds Call capsules, model/effort overrides, and attachments into Swarm payload', () => {
  const profiles = [
    profile('p_claude', '美8-Claude Code', 'claude', { model: 'sonnet', reasoning_effort: 'medium' }),
    profile('p_codex', 'Codex', 'codex', { model: 'gpt-5.4' }),
  ];

  const merged = mergeCallSeatsIntoSwarmInput(
    '我发现这里，往下滑点击很早之前的历史后，还需要划上去才能看详情',
    ['art_main'],
    [],
    [
      {
        profile: { id: 'p_claude', provider: 'claude', name: '美8-Claude Code' },
        model: 'opus',
        modelProvider: 'claude',
        effort: 'high',
        text: '你负责优化这里的布局逻辑，给出一套优化方案',
        attachmentIds: ['art_seat', 'art_main'],
      },
    ],
  );

  assert.equal(
    merged.text,
    '我发现这里，往下滑点击很早之前的历史后，还需要划上去才能看详情 @美8-Claude Code 你负责优化这里的布局逻辑，给出一套优化方案',
  );
  assert.deepEqual(merged.attachmentIds, ['art_main', 'art_seat']);
  const { slots, mentioned } = extractSwarmSlots(merged.text, profiles, merged.mentions);
  assert.deepEqual(
    mentioned.map((p) => p.id),
    ['p_claude'],
  );
  assert.deepEqual(slots, [
    {
      agent_profile_id: 'p_claude',
      provider: 'claude',
      node_id: 'local',
      model: 'opus',
      reasoning_effort: 'high',
      max_instances: 1,
      display_label: '美8-Claude Code · opus',
    },
  ]);
});

test('serializeComposerDoc and parseComposerDoc preserve inline @Agent pills and model/effort overrides across restarts', () => {
  assert.equal(
    chatDraftKeyPattern.test('crossnode.chat-doc.v1.proj_1.conversation%3Achat-abc'),
    true,
  );
  const pill = mentionQuoteItem('m_1', {
    profileId: 'p_claude',
    provider: 'claude',
    name: '美8-Claude Code',
    model: 'opus',
    modelProvider: 'claude',
    effort: 'high',
  });
  const doc: ComposerSegment[] = [
    { type: 'text', text: '/swarm 优化布局 ' },
    { type: 'quote', quote: pill },
    { type: 'text', text: ' 给出方案' },
  ];
  const serialized = serializeComposerDoc(doc);
  assert.ok(serialized);
  const restored = parseComposerDoc(serialized);
  assert.deepEqual(restored, doc);
  assert.equal(serializeComposerDoc([{ type: 'text', text: 'plain only' }]), null);
  assert.equal(parseComposerDoc('{bad json'), null);
  assert.equal(parseComposerDoc('[{"type":"quote","quote":{"id":"x","text":"@a","mention":{"bad":1}}}]'), null);
});

test('resolveTurnSentMentions uses exact per-turn authorized_slots including duplicate labels with different models', () => {
  const customProfiles = [
    profile('p_meiba', '美8-Claude Code', 'claude', { model: 'sonnet', reasoning_effort: 'medium' }),
    profile('p_codex', 'Codex', 'codex', { model: 'gpt-5.4' }),
  ];
  const turn = {
    text: '/swarm 请 @美8-Claude Code 写架构，再让 @美8-Claude Code 写测试',
    swarm: {
      swarm_id: 'sw_1',
      role: 'coordinator',
      phase: 'dispatch',
      authorized_slots: [
        {
          slot_id: 'slot_1',
          agent_profile_id: 'p_meiba',
          provider: 'claude',
          node_id: 'local',
          model: 'claude-opus-4-6',
          reasoning_effort: 'high',
          max_instances: 1,
          display_label: '美8-Claude Code · claude-opus-4-6',
        },
        {
          slot_id: 'slot_2',
          agent_profile_id: 'p_meiba',
          provider: 'claude',
          node_id: 'local',
          model: 'claude-sonnet-4-6',
          reasoning_effort: 'low',
          max_instances: 1,
          display_label: '美8-Claude Code · claude-sonnet-4-6',
        },
      ],
    },
  };

  const meta = turnSwarmMeta(turn);
  assert.equal(meta?.authorized_slots?.length, 2);

  const mentions = resolveTurnSentMentions(turn, null, customProfiles);
  assert.deepEqual(mentions, [
    {
      label: '美8-Claude Code',
      provider: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      authorized: true,
    },
    {
      label: '美8-Claude Code',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'low',
      authorized: true,
    },
  ]);

  const parts = splitTextWithSentMentions(
    '请 @美8-Claude Code 写架构，再让 @美8-Claude Code 写测试，最后 @美8-Claude Code 复核',
    mentions,
  );
  assert.deepEqual(parts, [
    { type: 'text', text: '请 ' },
    { type: 'mention', raw: '@美8-Claude Code', mention: mentions[0]! },
    { type: 'text', text: ' 写架构，再让 ' },
    { type: 'mention', raw: '@美8-Claude Code', mention: mentions[1]! },
    { type: 'text', text: ' 写测试，最后 ' },
    { type: 'mention', raw: '@美8-Claude Code', mention: mentions[1]! },
    { type: 'text', text: ' 复核' },
  ]);
});

test('resolveTurnSentMentions falls back to swarmSnapshot (latest epoch) and then profiles for historical turns', () => {
  const customProfiles = [
    profile('p_meiba', '美8-Claude Code', 'claude', { model: 'sonnet', reasoning_effort: 'medium' }),
    profile('p_codex', 'Codex', 'codex', { model: 'gpt-5.4' }),
    profile('p_old', 'Old Agent', 'claude', { archived_at: '2026-01-01T00:00:00.000Z' }),
  ];

  // Historical active-Swarm follow-up without `/swarm` prefix and without per-turn `authorized_slots`.
  const historicalFollowup = {
    text: '让 @美8-Claude Code 和 @Codex 核对一下',
    swarm: {
      swarm_id: 'sw_hist',
      role: 'coordinator',
      phase: 'dispatch',
    },
  };
  const snapshot = {
    swarm: { id: 'sw_hist' },
    authorized_slots: [
      {
        slot_id: 'slot_e1',
        epoch: 1,
        agent_profile_id: 'p_meiba',
        provider: 'claude',
        model: 'claude-sonnet-4-5',
        reasoning_effort: 'low',
        display_label: '美8-Claude Code · claude-sonnet-4-5',
      },
      {
        slot_id: 'slot_e2',
        epoch: 2,
        agent_profile_id: 'p_meiba',
        provider: 'claude',
        model: 'claude-opus-4-6',
        reasoning_effort: 'max',
        display_label: '美8-Claude Code · claude-opus-4-6',
      },
    ],
  };

  const resolved = resolveTurnSentMentions(historicalFollowup, snapshot, customProfiles);
  assert.deepEqual(resolved, [
    {
      label: '美8-Claude Code',
      provider: 'claude',
      model: 'claude-opus-4-6',
      effort: 'max',
      authorized: true,
    },
    {
      label: 'Codex',
      provider: 'codex',
      model: 'gpt-5.4',
      effort: null,
      authorized: true,
    },
  ]);

  // Older closed swarm (different swarm_id from snapshot) falls back to profiles only.
  const closedTurn = {
    text: '/swarm 请 @Codex 协助',
    swarm: {
      swarm_id: 'sw_older',
      role: 'coordinator',
      phase: 'dispatch',
    },
  };
  const closedResolved = resolveTurnSentMentions(closedTurn, snapshot, customProfiles);
  assert.deepEqual(closedResolved, [
    {
      label: '美8-Claude Code',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium',
      authorized: true,
    },
    {
      label: 'Codex',
      provider: 'codex',
      model: 'gpt-5.4',
      effort: null,
      authorized: true,
    },
  ]);

  // Leading `/swarm` turn before `turn.swarm` metadata is hydrated still resolves via snapshot + profiles.
  const optimisticLaunch = { text: '  /swarm\n@美8-Claude Code 启动' };
  const optimisticResolved = resolveTurnSentMentions(optimisticLaunch, snapshot, customProfiles);
  assert.equal(optimisticResolved[0]?.model, 'claude-opus-4-6');
});

test('resolveTurnSentMentions returns [] for normal non-Swarm turns even if text contains @Agent', () => {
  const customProfiles = [
    profile('p_meiba', '美8-Claude Code', 'claude', { model: 'opus', reasoning_effort: 'high' }),
  ];
  const snapshot = {
    swarm: { id: 'sw_1' },
    authorized_slots: [
      {
        agent_profile_id: 'p_meiba',
        provider: 'claude',
        model: 'opus',
        reasoning_effort: 'high',
        display_label: '美8-Claude Code · opus',
      },
    ],
  };

  assert.deepEqual(
    resolveTurnSentMentions({ text: '普通聊天里提到 @美8-Claude Code 不应渲染为授权胶囊' }, snapshot, customProfiles),
    [],
  );
  assert.deepEqual(
    resolveTurnSentMentions(
      {
        text: '这是 coordinator 汇报里的 @美8-Claude Code',
        swarm: { swarm_id: 'sw_1', role: 'coordinator', phase: 'report' },
      },
      snapshot,
      customProfiles,
    ),
    [],
  );
  assert.deepEqual(resolveTurnSentMentions(null, snapshot, customProfiles), []);
});

test('splitTextWithSentMentions handles boundaries, punctuation, full-width @, adjacent mentions, and longest-name-first', () => {
  const mentions: SentMentionInfo[] = [
    { label: '美8-Claude Code', provider: 'claude', model: 'opus', effort: 'high', authorized: true },
    { label: 'Claude Code', provider: 'claude', model: 'sonnet', effort: null, authorized: true },
    { label: 'Claude Code Max', provider: 'claude', model: 'opus', effort: 'max', authorized: true },
    { label: 'Codex', provider: 'codex', model: 'gpt-5.4', effort: 'medium', authorized: true },
  ];

  // Chinese punctuation + full-width ＠ + email rejection + partial-word rejection + newlines preserved
  const text =
    '布局调整，@美8-Claude Code 负责方案\n发到 user@美8-Claude Code 和 @Codexes 不匹配，＠Codex 负责测试';
  const parts = splitTextWithSentMentions(text, mentions);
  assert.deepEqual(parts, [
    { type: 'text', text: '布局调整，' },
    { type: 'mention', raw: '@美8-Claude Code', mention: mentions[0]! },
    { type: 'text', text: ' 负责方案\n发到 user@美8-Claude Code 和 @Codexes 不匹配，' },
    { type: 'mention', raw: '＠Codex', mention: mentions[3]! },
    { type: 'text', text: ' 负责测试' },
  ]);

  // Adjacent mentions `@A@B` both match cleanly, while `user@A@B` matches neither.
  const adjacent = splitTextWithSentMentions('@美8-Claude Code@Codex', mentions);
  assert.deepEqual(adjacent, [
    { type: 'mention', raw: '@美8-Claude Code', mention: mentions[0]! },
    { type: 'mention', raw: '@Codex', mention: mentions[3]! },
  ]);
  assert.deepEqual(splitTextWithSentMentions('user@美8-Claude Code@Codex', mentions), [
    { type: 'text', text: 'user@美8-Claude Code@Codex' },
  ]);

  // Longest-name-first: `@Claude Code Max` does not partially match `@Claude Code`.
  const longest = splitTextWithSentMentions('@Claude Code Max 和 @Claude Code', mentions);
  assert.deepEqual(longest, [
    { type: 'mention', raw: '@Claude Code Max', mention: mentions[2]! },
    { type: 'text', text: ' 和 ' },
    { type: 'mention', raw: '@Claude Code', mention: mentions[1]! },
  ]);

  // Empty inputs.
  assert.deepEqual(splitTextWithSentMentions('', mentions), []);
  assert.deepEqual(splitTextWithSentMentions('hello', []), [{ type: 'text', text: 'hello' }]);
});

test('parseSwarmBoardBodyPrefix promotes leading [done] protocol tags and preserves body prose', () => {
  assert.deepEqual(parseSwarmBoardBodyPrefix('[done] 全流程验收通过'), {
    done: true,
    body: '全流程验收通过',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix('`[done]` 全流程验收通过'), {
    done: true,
    body: '全流程验收通过',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix('**[done]** - 全部测试通过'), {
    done: true,
    body: '全部测试通过',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix('**`[DONE]`**：\n- 第一项'), {
    done: true,
    body: '- 第一项',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix('[done]'), {
    done: true,
    body: '',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix('All work is [done] now.'), {
    done: false,
    body: 'All work is [done] now.',
  });
  assert.deepEqual(parseSwarmBoardBodyPrefix(''), {
    done: false,
    body: '',
  });
});

test('isCoordinatorCalmStandby distinguishes completed standby from genuine decision/attention states', () => {
  const coord = { role: 'coordinator', member_state: 'waiting_for_user', runtime_state: 'warm' };
  const workerIdle = { role: 'worker', member_state: 'waiting', runtime_state: 'warm' };
  const baseSnap = {
    swarm: {
      status: 'active',
      attention_reason: null,
      overview: {
        workstreams: [{ status: 'verified' }, { status: 'landed' }],
      },
    },
    members: [coord, workerIdle],
    landings: [{ status: 'landed' }],
    active_loop_edges: [{ paused: false }],
    budget: { exhausted: false },
  };

  assert.equal(isCoordinatorCalmStandby(coord, baseSnap), true);
  assert.equal(isCoordinatorCalmStandby(workerIdle, baseSnap), false);

  // Genuine attention/blocker cases must remain false (keep "等你处理" / amber attention).
  assert.equal(
    isCoordinatorCalmStandby(coord, { ...baseSnap, swarm: { ...baseSnap.swarm, status: 'needs_attention' } }),
    false,
  );
  assert.equal(
    isCoordinatorCalmStandby(coord, {
      ...baseSnap,
      swarm: { ...baseSnap.swarm, overview: { workstreams: [{ status: 'verified' }, { status: 'blocked' }] } },
    }),
    false,
  );
  assert.equal(
    isCoordinatorCalmStandby(coord, { ...baseSnap, landings: [{ status: 'held_for_user' }] }),
    false,
  );
  assert.equal(
    isCoordinatorCalmStandby(coord, { ...baseSnap, active_loop_edges: [{ paused: true }] }),
    false,
  );
  assert.equal(
    isCoordinatorCalmStandby(coord, { ...baseSnap, budget: { exhausted: true } }),
    false,
  );
  assert.equal(
    isCoordinatorCalmStandby(coord, {
      ...baseSnap,
      members: [coord, { role: 'worker', member_state: 'failed', runtime_state: 'cold' }],
    }),
    false,
  );
});

test('qoder profiles are swarm-eligible alongside the other adapters', () => {
  const qoder = profile('p_qoder', 'Qoder CLI', 'qoder', { model: 'auto' });
  assert.deepEqual(
    swarmSlotCandidates([...profiles, qoder]).map((p) => p.id),
    ['p_claude', 'p_claude_max', 'p_codex', 'p_agy', 'p_qoder'],
  );
  const { slots } = extractSwarmSlots('整理仓库，@Qoder CLI 做一次全量检查。', [...profiles, qoder]);
  assert.deepEqual(slots, [
    {
      agent_profile_id: 'p_qoder',
      provider: 'qoder',
      node_id: 'local',
      model: 'auto',
      reasoning_effort: null,
      max_instances: 1,
      display_label: 'Qoder CLI · auto',
    },
  ]);
});
