import assert from 'node:assert/strict';
import test from 'node:test';
import { animationClipFor, animationPlaybackRange, animationProviderKey, animationSlotFor, interruptsAnimationMilestone, presenceForAnimationSlot, resolveAnimationBinding, resolveAnimationFrame, sameOriginAnimationUrl } from '../packages/workbench/src/lib-animation-player.ts';
import type { AnimationBinding, AnimationCatalogue, AnimationClip, AnimationMedia, AnimationPack, AnimationSlot } from '../packages/teams/src/animation-contracts.ts';

const clip = (media_ids = ['work'], extra: Partial<AnimationClip> = {}): AnimationClip => ({ media_ids, loop: true, fit: 'contain', position_x: 50, position_y: 50, start_ms: 0, end_ms: null, speed: 1, ...extra });
const media = (id: string, extra: Partial<AnimationMedia> = {}): AnimationMedia => ({ id, label: id, hash: `sha256:${'a'.repeat(64)}`, mime_type: 'video/mp4', source_mime_type: 'video/mp4', bytes: 100, width: 512, height: 512, duration_ms: 5000, animated: true, url: `/media/${id}.mp4`, poster_url: `/media/${id}.jpg`, compact_url: `/media/${id}-compact.mp4`, created_at: '', archived_at: null, ...extra });
const pack = (id: string, extra: Partial<AnimationPack> = {}): AnimationPack => ({ id, name: id, revision: 1, base: 'standalone', builtin_provider: null, poster_media_id: 'portrait', slots: { working: clip(), daily: clip(['day']) }, created_at: '', updated_at: '', archived_at: null, ...extra });
const binding = (scope: AnimationBinding['scope'], target: string, pack_id: string | null, pack_revision: number | null = 1): AnimationBinding => ({ scope, target, pack_id, pack_revision, revision: 1, updated_at: '' });
const assets = [media('work'), media('day'), media('portrait'), media('second')];
const catalogue = (bindings: AnimationBinding[], packs = [pack('profile'), pack('provider'), pack('global')], pack_versions: AnimationPack[] = []): AnimationCatalogue => ({ packs, pack_versions, media: assets, bindings });

test('no user catalogue or binding preserves the built-in resolution path', () => {
  assert.equal(resolveAnimationBinding(null, 'p', 'codex'), null);
  assert.equal(resolveAnimationBinding(catalogue([]), 'p', 'codex'), null);
});

test('profile wins over provider and global independently of display identity', () => {
  const data = catalogue([binding('global', '*', 'global'), binding('provider', 'codex', 'provider'), binding('profile', 'p', 'profile')]);
  assert.equal(resolveAnimationBinding(data, 'p', 'codex')?.pack.id, 'profile');
  assert.equal(resolveAnimationBinding(data, 'other', 'codex')?.pack.id, 'provider');
  assert.equal(resolveAnimationBinding(data, 'other', 'claude')?.pack.id, 'global');
});

test('a cleared override falls through and unknown CLI types use the default provider binding', () => {
  const data = catalogue([binding('profile', 'p', null, null), binding('provider', 'default', 'provider'), binding('global', '*', 'global')]);
  assert.equal(resolveAnimationBinding(data, 'p', 'custom-cli')?.pack.id, 'provider');
  assert.equal(resolveAnimationBinding(data, 'p', 'claude')?.pack.id, 'global');
  assert.equal(animationProviderKey(undefined), 'default');
  assert.equal(animationProviderKey('dsh'), 'dsh');
});

test('an explicit execution provider snapshot wins over the current profile provider', () => {
  const data = catalogue([binding('provider', 'codex', 'profile'), binding('provider', 'claude', 'provider')]);
  assert.equal(resolveAnimationBinding(data, 'same-profile', 'codex')?.pack.id, 'profile');
  assert.equal(resolveAnimationBinding(data, 'same-profile', 'claude')?.pack.id, 'provider');
});

test('qoder owns its provider binding and never inherits another provider\'s pack', () => {
  assert.equal(animationProviderKey('qoder'), 'qoder');
  const own = catalogue([binding('provider', 'qoder', 'provider'), binding('provider', 'codex', 'global'), binding('global', '*', 'global')]);
  assert.equal(resolveAnimationBinding(own, 'p', 'qoder')?.pack.id, 'provider');
  const other = catalogue([binding('provider', 'codex', 'provider'), binding('global', '*', 'global')]);
  assert.equal(resolveAnimationBinding(other, 'p', 'qoder')?.pack.id, 'global');
  // A partial pack may name qoder as its built-in; missing slots fall back to that character.
  const partial = pack('partial', { base: 'builtin', builtin_provider: 'qoder' });
  assert.equal(resolveAnimationFrame(partial, assets, 'waiting_approval').builtinProvider, 'qoder');
});

test('a pinned historical pack never silently advances to its latest version', () => {
  const previous = pack('profile', { revision: 2, name: 'pinned' });
  const latest = pack('profile', { revision: 3, name: 'new' });
  const data = catalogue([binding('profile', 'p', 'profile', 2)], [latest], [previous]);
  assert.equal(resolveAnimationBinding(data, 'p', 'codex')?.pack.name, 'pinned');
  assert.equal(resolveAnimationBinding({ ...data, pack_versions: [] }, 'p', 'codex'), null);
});

test('missing or archived bindings fall through without resurrecting an archived current pack', () => {
  const data = catalogue([binding('profile', 'p', 'profile'), binding('global', '*', 'global')], [pack('profile', { archived_at: 'now' }), pack('global')], [pack('profile')]);
  assert.equal(resolveAnimationBinding(data, 'p', 'codex')?.pack.id, 'global');
});

test('daily, legacy presence and recorded phases remain distinct', () => {
  assert.equal(animationSlotFor({ state: 'working', daily: true, activityPhase: 'testing', milestone: true }), 'daily');
  assert.equal(animationSlotFor({ state: 'working' }), 'working');
  assert.equal(animationSlotFor({ state: 'starting', activityPhase: 'connecting_node' }), 'connecting_node');
  assert.equal(animationSlotFor({ state: 'working', activityPhase: 'reading' }), 'reading');
  assert.equal(animationSlotFor({ state: 'working', activityPhase: 'inferred_from_text' }), 'working');
  assert.equal(animationSlotFor({ state: 'standby', activityPhase: 'thinking' }), 'standby');
  assert.equal(animationSlotFor({ state: 'standby', activityPhase: 'finishing' }), 'finishing');
});

test('terminal and attention evidence immediately supersede activity and celebration', () => {
  for (const state of ['failed', 'waiting_approval', 'disconnected', 'unknown', 'blocked', 'cancelled', 'stale', 'paused'] as const) {
    assert.equal(animationSlotFor({ state, activityPhase: 'testing', milestone: true }), state);
    assert.equal(interruptsAnimationMilestone(state, 'testing'), true);
  }
  assert.equal(animationSlotFor({ state: 'working', activityPhase: 'waiting_approval', milestone: true }), 'waiting_approval');
  assert.equal(animationSlotFor({ state: 'working', activityPhase: 'cancelling', milestone: true }), 'cancelling');
  assert.equal(interruptsAnimationMilestone('completed', 'waiting_approval'), false);
});

test('completion alone never synthesizes a milestone', () => {
  assert.equal(animationSlotFor({ state: 'completed' }), 'completed');
  assert.equal(animationSlotFor({ state: 'completed', milestone: true }), 'milestone');
});

test('missing standalone attention slots retain same-character poster, never working media', () => {
  for (const slot of ['waiting_approval', 'failed', 'disconnected', 'unknown', 'daily', 'milestone'] as const) {
    const selected = resolveAnimationFrame(pack('own', { slots: { working: clip() } }), assets, slot);
    assert.equal(selected.media, null);
    assert.equal(selected.builtinProvider, null);
    assert.equal(selected.posterUrls[0], '/media/portrait.jpg');
    assert.equal(selected.slot, slot);
  }
});

test('refined work phases share only their own generic work clip and retain the truthful slot', () => {
  for (const slot of ['reading', 'searching', 'editing', 'running_command', 'testing', 'building', 'browsing', 'thinking', 'responding', 'waiting_model'] as const) {
    const selected = resolveAnimationFrame(pack('own'), assets, slot);
    assert.equal(selected.media?.id, 'work');
    assert.equal(selected.slot, slot);
  }
  const own = pack('own', { slots: { working: clip(), testing: clip(['second']) } });
  assert.equal(resolveAnimationFrame(own, assets, 'testing').media?.id, 'second');
  assert.equal(animationClipFor(own, 'waiting_approval'), null);
  assert.equal(animationClipFor(own, 'failed'), null);
});

test('startup may share a startup clip but cannot borrow a working clip', () => {
  assert.equal(resolveAnimationFrame(pack('own'), assets, 'preparing_bridge').media, null);
  const own = pack('own', { slots: { starting: clip(['second']), working: clip() } });
  for (const slot of ['connecting_node', 'preparing_bridge', 'starting_cli', 'restoring_session'] as const)
    assert.equal(resolveAnimationFrame(own, assets, slot).media?.id, 'second');
});

test('partial packs inherit only their configured builtin provider for missing slots', () => {
  const own = pack('partial', { base: 'builtin', builtin_provider: 'claude' });
  assert.equal(resolveAnimationFrame(own, assets, 'waiting_approval').builtinProvider, 'claude');
  assert.equal(resolveAnimationFrame(own, assets, 'failed').builtinProvider, 'claude');
  assert.equal(resolveAnimationFrame(own, assets, 'working').builtinProvider, null);
  assert.equal(resolveAnimationFrame(own, assets, 'working').media?.id, 'work');
});

test('broken configured media uses a poster rather than another identity or another active loop', () => {
  const own = pack('partial', { base: 'builtin', builtin_provider: 'dsh', slots: { failed: clip(['deleted']), working: clip() } });
  const selected = resolveAnimationFrame(own, assets, 'failed');
  assert.equal(selected.reason, 'media_unavailable');
  assert.equal(selected.media, null);
  assert.equal(selected.builtinProvider, null);
  assert.equal(selected.posterUrls[0], '/media/portrait.jpg');
});

test('per-entry choice filters archived media and is stable for the supplied sample', () => {
  const own = pack('own', { slots: { working: clip(['gone', 'work', 'second']) } });
  const all = [...assets, media('gone', { archived_at: 'now' })];
  assert.equal(resolveAnimationFrame(own, all, 'working', 0).media?.id, 'work');
  assert.equal(resolveAnimationFrame(own, all, 'working', 0.9).media?.id, 'second');
  assert.equal(resolveAnimationFrame(own, [...all], 'working', 0.9).media?.id, 'second');
  assert.equal(resolveAnimationFrame(own, all, 'working', 1).media?.id, 'second');
});

test('milestones are one-shot even if a saved definition requests looping', () => {
  const own = pack('own', { slots: { milestone: clip(['second'], { loop: true }), working: clip() } });
  assert.equal(resolveAnimationFrame(own, assets, 'milestone').clip?.loop, false);
  assert.equal(resolveAnimationFrame(own, assets, 'working').clip?.loop, true);
  assert.equal(own.slots.milestone?.loop, true);
});

test('source URLs stay on the authenticated owner origin, including double-slash paths', () => {
  const origin = 'http://127.0.0.1:49319';
  assert.equal(sameOriginAnimationUrl('/media/a.mp4', origin), `${origin}/media/a.mp4`);
  assert.equal(sameOriginAnimationUrl(`${origin}//attacker.test/x`, origin), `${origin}//attacker.test/x`);
  for (const url of ['https://attacker.test/x', '//attacker.test/x', 'data:video/mp4;base64,AA==', 'file:///C:/secret', 'javascript:alert(1)', 'http://u:p@127.0.0.1:49319/x', '/media/\nsecret'])
    assert.equal(sameOriginAnimationUrl(url, origin), undefined, url);
});

test('clip timing rejects an impossible start and clamps an end to the decoded duration', () => {
  assert.deepEqual(animationPlaybackRange(clip(['work'], { start_ms: 1200, end_ms: 3400 }), 5), { start: 1.2, end: 3.4 });
  assert.deepEqual(animationPlaybackRange(clip(['work'], { start_ms: 1200, end_ms: 9000 }), 5), { start: 1.2, end: 5 });
  assert.equal(animationPlaybackRange(clip(['work'], { start_ms: 5000 }), 5), null);
  assert.equal(animationPlaybackRange(clip(), Number.NaN), null);
  assert.equal(animationPlaybackRange(clip(), Infinity), null);
});

test('preview slots map to a presentation presence without manufacturing execution evidence', () => {
  const examples: Array<[AnimationSlot, string]> = [['daily', 'standby'], ['connecting_node', 'starting'], ['testing', 'working'], ['milestone', 'completed'], ['waiting_approval', 'waiting_approval']];
  for (const [slot, state] of examples) assert.equal(presenceForAnimationSlot(slot), state);
});
