import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

async function fixture({ existing = false, testOutcome = 'succeeded' as 'succeeded' | 'failed' | 'unknown' | 'unknown-first' | 'unknown-rejected' | 'running', catalogOverride = {} } = {}) {
  const src = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({ stdin: { contents: `import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import ${JSON.stringify(src + '/styles.css')};import ${JSON.stringify(src + '/styles-theme.css')};import ${JSON.stringify(src + '/styles-extra.css')};import ${JSON.stringify(src + '/styles-feedback.css')};
    import{ProfileEditor}from ${JSON.stringify(src + '/form-profile.tsx')};
    function App(){const[open,setOpen]=useState(true);const[done,setDone]=useState('');return <>{open&&<ProfileEditor profile={null} onClose={()=>setOpen(false)} onDone={id=>{setDone(id);setOpen(false)}}/>}<output aria-label='结果'>{done}</output></>};createRoot(document.getElementById('root')).render(<App/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, outdir: 'memory', format: 'esm', platform: 'browser', jsx: 'automatic', loader: { '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' } });
  const js = bundle.outputFiles.find(f => f.path.endsWith('.js'))!.contents;
  const css = bundle.outputFiles.find(f => f.path.endsWith('.css'))!.contents;
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(js); }
    else if (req.url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); }
    else if (req.url === '/poster.png') { res.setHeader('Content-Type', 'image/png'); res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUDsAAAAASUVORK5CYII=', 'base64')); }
    else { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html data-theme="light"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  page.setDefaultTimeout(7000);
  const errors: string[] = [], calls: Array<{ method: string; params: any }> = [];
  page.on('pageerror', error => errors.push(error.message));
  const pack = { id: 'my-animation', revision: 3, name: '我的鲸鱼伙伴', base: 'standalone', builtin_provider: null, poster_media_id: 'poster', slots: {}, created_at: '', updated_at: '', archived_at: null };
  const catalogue = { packs: [pack, { ...pack, id: 'archived', name: '已归档套装', archived_at: '2026-01-01' }], pack_versions: [], bindings: [], media: [{ id: 'poster', label: 'poster', hash: 'sha256:' + 'a'.repeat(64), mime_type: 'image/png', source_mime_type: 'image/png', bytes: 80, width: 1, height: 1, duration_ms: null, animated: false, url: '/poster.png', poster_url: '/poster.png', compact_url: null, created_at: '', archived_at: null }] };
  const catalog = { provider: 'claude', models: [], current_model: null, current_reasoning_effort: null, model_called: false, reason: null, ...catalogOverride };
  await page.route('**/api/v1/rpc', async route => {
    const request = route.request().postDataJSON(); calls.push(request);
    let data: any;
    switch (request.method) {
      case 'system.capabilities': data = { features: { local_agent_discovery: true, agent_discovery_jobs: true, agent_draft_connection_tests: true, character_animations: true, character_animation_packs: true, agent_registration_animation: true } }; break;
      case 'nodes.list': case 'agent_profiles.list': data = []; break;
      case 'character_animations.catalogue': data = catalogue; break;
      case 'agent_profiles.discovery.start': data = { scan_id: 'scan', node_id: request.params.node_id, state: 'completed', report: { node_id: request.params.node_id, candidates: [], providers: [], checked_at: '', scan: { complete: true, truncated: false } }, error: null, cached: false }; break;
      case 'agent_profiles.models': data = catalog; break;
      case 'agent_profiles.load': {
        const profile = { ...request.params.profile, executable: request.params.location || 'C:/fixture/claude.exe', executable_args: [], environment_keys: [], web_search: 'disabled' };
        data = { profile, catalog, issues: [], existing_profile: existing ? { ...profile, id: 'existing-agent', name: '既有成员', revision: 1 } : null }; break;
      }
      case 'agent_profiles.test.start':
        if (testOutcome === 'unknown-rejected' && calls.filter(call => call.method === 'agent_profiles.test.start').length > 1) {
          await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: false,
            error: { code: 'DISCONNECTED', message: 'Connect this node before starting a session.', outcome: 'rejected' } } });
          return;
        }
        if (testOutcome === 'unknown' || (testOutcome === 'unknown-first' || testOutcome === 'unknown-rejected') && calls.filter(call => call.method === 'agent_profiles.test.start').length === 1) {
          await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: false,
            error: { code: 'DISCONNECTED', message: 'Connect this node before starting a session.', outcome: 'unknown' } } });
          return;
        }
        data = { id: request.params.id, state: testOutcome === 'failed' ? 'failed' : testOutcome === 'running' ? 'running' : 'succeeded', mode: request.params.mode, stale: false, model_response_verified: request.params.mode === 'inference' && testOutcome === 'succeeded', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), result: {}, test_overrides: {max_turns_enforced: false}, reason: testOutcome === 'failed' ? 'DISCONNECTED' : null }; break;
      case 'agent_profiles.test.get':
        await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: false,
          error: { code: 'NOT_FOUND', message: 'No such test.', outcome: 'rejected' } } });
        return;
      case 'agent_profiles.create': data = { ...request.params, id: request.params.id, revision: 1 }; break;
      default: throw Error('Unexpected RPC: ' + request.method);
    }
    await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: true, data } });
  });
  await page.goto('http://127.0.0.1:' + (server.address() as {port:number}).port);
  return { page, calls, errors, catalogue, close: async () => { await browser.close(); await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }); } };
}

test('an unconfirmed optional test does not block a new explicit test', { timeout: 30000 }, async t => {
  const f = await fixture({ testOutcome: 'unknown-first' }); t.after(f.close);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
  await f.page.getByText('提交没有收到确认', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '检查启动', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
  await f.page.getByText('CLI 检查通过，模型尚未测试', { exact: true }).first().waitFor();
  const starts = f.calls.filter(call => call.method === 'agent_profiles.test.start');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].params.id, starts[1].params.id);
  assert.deepEqual(f.errors, []);
});

test('a running optional test does not block adding the Agent', { timeout: 30000 }, async t => {
  const f = await fixture({ testOutcome: 'running' }); t.after(f.close);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
  await f.page.getByRole('button', { name: '取消测试', exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(f.calls.filter(call => call.method === 'agent_profiles.create').length, 1);
  assert.deepEqual(f.errors, []);
});

test('the optional model test starts directly on click', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '模型调用测试', exact: true }).click();
  await f.page.getByText('模型调用测试通过', { exact: true }).waitFor();
  const starts = f.calls.filter(call => call.method === 'agent_profiles.test.start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.mode, 'inference');
  assert.equal(starts[0].params.confirm_model_call, true);
  assert.equal(await f.page.getByRole('checkbox', { name: '我确认发起一次真实模型调用' }).count(), 0);
  assert.deepEqual(f.errors, []);
});

for (const testOutcome of ['unknown', 'unknown-rejected'] as const) {
  test(`resubmission after lookup clears the previous error (${testOutcome})`, { timeout: 30000 }, async t => {
    const f = await fixture({ testOutcome }); t.after(f.close);
    await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
    await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
    await f.page.getByText('提交没有收到确认', { exact: true }).waitFor();
    await f.page.getByRole('button', { name: '按原编号查询', exact: true }).click();
    await f.page.getByText('后端没有这个编号的记录', { exact: true }).waitFor();
    assert.equal(await f.page.getByText('提交没有收到确认', { exact: true }).count(), 0);
    await f.page.getByRole('button', { name: '用同一编号重新提交', exact: true }).click();
    if (testOutcome === 'unknown') await f.page.getByText('提交没有收到确认', { exact: true }).waitFor();
    else await f.page.getByText('没有开始', { exact: true }).waitFor();
    assert.equal(await f.page.getByText('后端没有这个编号的记录', { exact: true }).count(), 0);
    const starts = f.calls.filter(call => call.method === 'agent_profiles.test.start');
    assert.equal(starts.length, 2);
    assert.equal(starts[0].params.id, starts[1].params.id);
    assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
    assert.deepEqual(f.errors, []);
  });
}

async function selectPack(page: Awaited<ReturnType<typeof fixture>>['page']) {
  // The actual component exposes a labelled select; use its user-visible label.
  await page.getByRole('combobox', { name: '角色与动画', exact: true }).selectOption('my-animation@3');
}

test('new Agent keeps an explicit imported animation through loading, provider changes and advanced editing without draft writes', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  const { page, calls, errors } = f;
  await selectPack(page);
  assert.equal(await page.getByRole('option', { name: /已归档套装/ }).count(), 0);
  await page.getByRole('textbox', { name: '名称', exact: true }).fill('我的工作搭档');
  await page.getByRole('button', { name: 'Agent 类型', exact: true }).click();
  await page.getByRole('combobox', { name: '搜索 Agent' }).fill('codex');
  await page.getByRole('combobox', { name: '搜索 Agent' }).press('Enter');
  assert.equal(await page.getByRole('combobox', { name: '角色与动画', exact: true }).inputValue(), 'my-animation@3');
  await page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/codex.exe');
  await page.getByRole('region', { name: 'Agent 加载结果' }).waitFor().catch(() => page.getByLabel('Agent 加载结果').waitFor());
  assert.equal(await page.getByRole('textbox', { name: '名称', exact: true }).inputValue(), '我的工作搭档');
  assert.ok(calls.filter(call => call.method === 'agent_profiles.load').every(call => !('animation' in call.params.profile)));
  const dir = path.resolve('.scratch/new-agent-animation-20261030'); await fs.mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, 'selected-light.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(dir, 'selected-narrow-dark.png') });
  assert.ok(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  assert.equal(await page.getByRole('combobox', { name: '角色与动画', exact: true }).inputValue(), 'my-animation@3');
  assert.equal(calls.filter(call => /create|character_bindings.set|test.start/.test(call.method)).length, 0);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(errors, []);
});

test('new Agent submits its selected pack atomically with creation, never as runtime or a second binding mutation', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  await selectPack(f.page);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('region', { name: 'Agent 加载结果' }).waitFor().catch(() => f.page.getByLabel('Agent 加载结果').waitFor());
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByRole('dialog').waitFor({ state: 'detached' });
  const created = f.calls.filter(call => call.method === 'agent_profiles.create');
  assert.equal(created.length, 1);
  assert.equal(f.calls.some(call => call.method === 'agent_profiles.test.start'), false, 'creating an Agent never triggers a model or configuration test');
  assert.deepEqual(created[0].params.animation, { pack_id: 'my-animation', pack_revision: 3 });
  assert.equal(f.calls.some(call => call.method === 'character_bindings.set'), false);
  assert.ok(f.calls.filter(call => /load|test.start/.test(call.method)).every(call => !('animation' in call.params.profile)));
  assert.deepEqual(f.errors, []);
});

for (const outcome of ['failed', 'unknown'] as const) {
  test(`a ${outcome} optional test does not prevent saving the loaded Agent`, { timeout: 30000 }, async t => {
    const f = await fixture({ testOutcome: outcome }); t.after(f.close);
    await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
    await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
    if (outcome === 'unknown') await f.page.getByText('提交没有收到确认', { exact: true }).waitFor();
    else await f.page.getByText('测试失败', { exact: true }).first().waitFor();
    assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
    await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
    await f.page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(f.calls.filter(call => call.method === 'agent_profiles.create').length, 1);
    assert.equal(f.calls.filter(call => call.method === 'agent_profiles.test.start').length, 1);
    assert.deepEqual(f.errors, []);
  });
}

test('rediscovering an existing Agent never applies the new draft animation', { timeout: 30000 }, async t => {
  const f = await fixture({ existing: true }); t.after(f.close);
  await selectPack(f.page);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '打开已有档案', exact: true }).click();
  assert.equal(await f.page.getByRole('status', { name: '结果' }).textContent(), 'existing-agent');
  assert.equal(f.calls.some(call => /create|character_bindings.set|test.start/.test(call.method)), false);
  assert.deepEqual(f.errors, []);
});

test('the default stays inherited and an archived selected pack blocks creation until choosing default', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  const picker = f.page.getByRole('combobox', { name: '角色与动画', exact: true });
  assert.equal(await picker.inputValue(), '');
  await selectPack(f.page);
  f.catalogue.packs[0].archived_at = '2026-10-30' as any;
  await f.page.getByRole('button', { name: '刷新素材', exact: true }).click();
  await f.page.getByText('这套动画已归档或不可用，请重新选择。', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isDisabled(), true);
  await f.page.getByRole('combobox', { name: /^角色与动画/ }).selectOption('');
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByRole('dialog').waitFor({ state: 'detached' });
  const created = f.calls.filter(call => call.method === 'agent_profiles.create');
  assert.equal(created.length, 1);
  assert.equal(Object.hasOwn(created[0].params, 'animation'), false);
  assert.equal(f.calls.some(call => call.method === 'character_bindings.set'), false);
  assert.deepEqual(f.errors, []);
});

test('an imported animation stays pinned to the selected revision when its head is updated', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  await selectPack(f.page);
  f.catalogue.packs[0] = { ...f.catalogue.packs[0], revision: 4, name: '鲸鱼新版本' };
  await f.page.getByRole('button', { name: '刷新素材', exact: true }).click();
  await f.page.getByRole('option', { name: '鲸鱼新版本 · r4', exact: true }).waitFor({ state: 'attached' });
  assert.equal(await f.page.getByRole('combobox', { name: '角色与动画', exact: true }).inputValue(), 'my-animation@3');
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByRole('button', { name: '检查启动', exact: true }).click();
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByRole('dialog').waitFor({ state: 'detached' });
  const created = f.calls.filter(call => call.method === 'agent_profiles.create');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].params.animation, { pack_id: 'my-animation', pack_revision: 3 });
  assert.deepEqual(f.errors, []);
});

test('default character preview inherits the provider binding before the global binding without creating an override', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  const globalPack = { ...f.catalogue.packs[0], id: 'global-pack', name: '全局角色' };
  const providerPack = { ...f.catalogue.packs[0], id: 'provider-pack', name: 'Claude 默认角色' };
  f.catalogue.packs.push(globalPack, providerPack);
  (f.catalogue.bindings as any[]).push(
    { scope: 'global', target: '*', pack_id: globalPack.id, pack_revision: 3, revision: 1 },
    { scope: 'provider', target: 'claude', pack_id: providerPack.id, pack_revision: 3, revision: 1 },
  );
  await f.page.getByRole('button', { name: '刷新素材', exact: true }).click();
  await f.page.locator('.agent-animation-foot').getByText('Claude 默认角色', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('combobox', { name: '角色与动画', exact: true }).inputValue(), '');
  await f.page.getByRole('button', { name: 'Agent 类型', exact: true }).click();
  await f.page.getByRole('combobox', { name: '搜索 Agent' }).fill('codex');
  await f.page.getByRole('combobox', { name: '搜索 Agent' }).press('Enter');
  await f.page.locator('.agent-animation-foot').getByText('全局角色', { exact: true }).waitFor();
  assert.equal(f.calls.some(call => /create|character_bindings.set|test.start/.test(call.method)), false);
  assert.deepEqual(f.errors, []);
});

test('a Qoder profile saves the reasoning level its catalog offers and never a native configuration', { timeout: 30000 }, async t => {
  const levels = [
    { id: 'tier-1', name: 'Tier One' }, { id: 'tier-2', name: 'Tier Two' },
    { id: 'tier-3', name: 'Tier Three' }, { id: 'tier-4', name: 'Tier Four' },
  ];
  const f = await fixture({ catalogOverride: {
    provider: 'qoder', source: 'agent', checked_at: new Date().toISOString(),
    current_model: 'qoder-auto', current_reasoning_effort: 'tier-4',
    models: [{ id: 'qoder-auto', name: 'Auto', is_default: true, reasoning_efforts: levels, default_reasoning_effort: 'tier-4' }],
  } }); t.after(f.close);
  const { page, calls, errors } = f;
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.getByRole('button', { name: 'Agent 类型', exact: true }).click();
  await page.getByRole('combobox', { name: '搜索 Agent' }).fill('qoder');
  await page.getByRole('combobox', { name: '搜索 Agent' }).press('Enter');
  await page.getByRole('textbox', { name: /档案 ID/ }).fill('qoder-local');
  await page.getByRole('textbox', { name: '名称', exact: true }).fill('Qoder 成员');
  await page.getByRole('textbox', { name: /可执行文件/ }).fill('C:/fixture/qoder.exe');
  // Qoder offers no native configuration reference, so the toggle is not rendered at all.
  assert.equal(await page.getByRole('checkbox', { name: /引用一份原生配置/ }).count(), 0);
  const effort = page.getByRole('combobox', { name: /推理强度/ });
  await effort.locator('option[value="tier-2"]').waitFor({ state: 'attached' });
  await effort.selectOption('tier-2');
  await page.getByRole('button', { name: '登记', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  const created = calls.filter(call => call.method === 'agent_profiles.create');
  assert.equal(created.length, 1);
  assert.equal(created[0].params.provider, 'qoder');
  assert.equal(created[0].params.reasoning_effort, 'tier-2');
  assert.equal('native_config' in created[0].params, false);
  assert.equal('subagent_policy' in created[0].params, false);
  assert.equal(created[0].params.web_search, 'disabled');
  assert.deepEqual(errors, []);
});
