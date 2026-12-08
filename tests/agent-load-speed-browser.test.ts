import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

async function fixture({ holdLoad = false, holdReload = false, clock = false, profile = null }: { holdLoad?: boolean; holdReload?: boolean; clock?: boolean; profile?: unknown } = {}) {
  const src = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({ stdin: { contents: `import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import{AgentLoaderEditor}from ${JSON.stringify(src + '/form-agent-load.tsx')};
    function App(){const[open,setOpen]=useState(true);return open?<AgentLoaderEditor profile={${JSON.stringify(profile)}} onClose={()=>setOpen(false)} onDone={()=>setOpen(false)} renderAdvanced={()=>null}/>:<output>已保存</output>};createRoot(document.getElementById('root')).render(<App/>);`,
    resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, outdir: 'memory', format: 'esm', platform: 'browser', jsx: 'automatic',
    loader: { '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' } });
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.contents;
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(js); }
    else { res.setHeader('Content-Type', 'text/html'); res.end('<html><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage(); page.setDefaultTimeout(7000);
  if (clock) await page.clock.install();
  const calls: Array<{ method: string; params: any }> = [], failures: string[] = [], errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => { try { const body = request.postDataJSON(); if (body?.method === 'agent_profiles.load') failures.push(body.params.location); } catch {} });
  let releaseLoad!: () => void, releaseModels!: () => void;
  const loadGate = new Promise<void>(resolve => { releaseLoad = resolve; });
  const modelGate = new Promise<void>(resolve => { releaseModels = resolve; });
  let loading = 0;
  const empty = { provider: 'claude', models: [], current_model: null, current_reasoning_effort: null, source: 'unavailable', reason: 'MODEL_CATALOG_DEFERRED', model_called: false, checked_at: new Date().toISOString() };
  await page.route('**/api/v1/rpc', async route => {
    const request = route.request().postDataJSON(); calls.push(request);
    let data: any;
    switch (request.method) {
      case 'system.capabilities': data = { features: { local_agent_discovery: true, agent_discovery_jobs: true, agent_draft_connection_tests: true, character_animations: true, character_animation_packs: true, agent_registration_animation: true } }; break;
      case 'nodes.list': case 'agent_profiles.list': data = []; break;
      case 'character_animations.catalogue': data = { packs: [], pack_versions: [], bindings: [], media: [] }; break;
      case 'agent_profiles.discovery.start': data = { scan_id: 'scan', node_id: 'local', state: 'completed', report: { node_id: 'local', candidates: [], providers: [], checked_at: '', scan: { complete: true } }, error: null, cached: false }; break;
      case 'agent_profiles.load': {
        loading++;
        if (holdLoad && loading === 1 || holdReload && loading === 2) await loadGate;
        data = { profile: { ...request.params.profile, executable: request.params.location, executable_args: [], environment_keys: [], web_search: 'disabled' },
          loaded: true, configuration_ready: true, issues: [], catalog: empty, existing_profile: null, model_called: false, registered: false }; break;
      }
      case 'agent_profiles.models': await modelGate; data = { ...empty, source: 'native_configuration', reason: null }; break;
      case 'agent_profiles.create': data = { ...request.params, revision: 1 }; break;
      case 'agent_profiles.update': data = { ...request.params.profile, id: request.params.id, revision: 2 }; break;
      default: throw Error('Unexpected RPC ' + request.method);
    }
    try { await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: true, data } }); } catch { /* An obsolete read was cancelled. */ }
  });
  await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port);
  return { page, calls, failures, errors, releaseLoad, releaseModels, close: async () => {
    releaseLoad(); releaseModels(); await browser.close();
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  } };
}

test('connection metadata is immediately saveable while the deferred model list is still loading', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close);
  const models = f.page.waitForRequest(request => { try { return request.postDataJSON()?.method === 'agent_profiles.models'; } catch { return false; } });
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByText('模型列表在后台读取，不影响添加。', { exact: true }).waitFor();
  await models;
  assert.equal(f.calls.find(call => call.method === 'agent_profiles.load')!.params.include_catalog, false);
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(f.calls.filter(call => call.method === 'agent_profiles.create').length, 1);
  assert.deepEqual(f.errors, []);
});

test('changing the selected location cancels an obsolete load and never saves its late response', { timeout: 30000 }, async t => {
  const f = await fixture({ holdLoad: true }); t.after(f.close);
  const location = f.page.getByRole('textbox', { name: 'Agent 位置', exact: true });
  const first = f.page.waitForRequest(request => { try { return request.postDataJSON()?.method === 'agent_profiles.load'; } catch { return false; } });
  await location.fill('C:/fixture/old.exe'); await first;
  await location.fill('C:/fixture/new.exe');
  await f.page.getByText('模型列表在后台读取，不影响添加。', { exact: true }).waitFor();
  f.releaseLoad();
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(f.calls.find(call => call.method === 'agent_profiles.create')!.params.executable, 'C:/fixture/new.exe');
  assert.ok(f.failures.includes('C:/fixture/old.exe'));
  assert.deepEqual(f.errors, []);
});

test('loading can be stopped and retried without closing the editor or starting a test', { timeout: 30000 }, async t => {
  const f = await fixture({ holdLoad: true }); t.after(f.close);
  const first = f.page.waitForRequest(request => { try { return request.postDataJSON()?.method === 'agent_profiles.load'; } catch { return false; } });
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe'); await first;
  await f.page.getByRole('button', { name: '停止加载', exact: true }).click();
  await f.page.getByText('已停止加载，可重新加载或选择其他位置。', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '重新加载', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '重新加载', exact: true }).click();
  await f.page.getByText('模型列表在后台读取，不影响添加。', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
  assert.equal(f.calls.some(call => call.method === 'agent_profiles.test.start'), false);
  assert.deepEqual(f.errors, []);
});

test('refreshing metadata does not block saving the already loaded connection', { timeout: 30000 }, async t => {
  const f = await fixture({ holdReload: true }); t.after(f.close);
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.getByText('模型列表在后台读取，不影响添加。', { exact: true }).waitFor();
  const refresh = f.page.waitForRequest(request => { try { return request.postDataJSON()?.method === 'agent_profiles.load'; } catch { return false; } });
  await f.page.getByRole('button', { name: '重新加载', exact: true }).click(); await refresh;
  assert.equal(await f.page.getByRole('button', { name: '添加 Agent', exact: true }).isEnabled(), true);
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click();
  await f.page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(f.calls.find(call => call.method === 'agent_profiles.create')!.params.executable, 'C:/fixture/claude.exe');
  assert.deepEqual(f.errors, []);
});

test('a stalled metadata request times out after the backend allowance and releases the loading state', { timeout: 30000 }, async t => {
  const f = await fixture({ holdLoad: true, clock: true }); t.after(f.close);
  const first = f.page.waitForRequest(request => { try { return request.postDataJSON()?.method === 'agent_profiles.load'; } catch { return false; } });
  await f.page.getByRole('textbox', { name: 'Agent 位置', exact: true }).fill('C:/fixture/claude.exe');
  await f.page.clock.runFor(700); await first;
  await f.page.clock.runFor(30100);
  await f.page.getByText('AGENT_LOAD_TIMEOUT', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '重新加载', exact: true }).first().isEnabled(), true);
  assert.equal(await f.page.getByRole('button', { name: '停止加载', exact: true }).count(), 0);
  assert.deepEqual(f.errors, []);
});

test('editing a Qoder connection keeps the reasoning level and model saved on its profile', { timeout: 30000 }, async t => {
  const profile = { id: 'qoder-local', name: 'Qoder 成员', provider: 'qoder', node_id: 'local', executable: 'C:/fixture/qoder.exe',
    executable_args: [], environment_keys: [], web_search: 'disabled', model: 'qoder-auto', reasoning_effort: 'tier-2',
    revision: 1, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', archived_at: null };
  const f = await fixture({ profile }); t.after(f.close);
  await f.page.getByText('已加载，测试可选', { exact: true }).waitFor();
  await f.page.getByRole('button', { name: '保存', exact: true }).click();
  await f.page.getByText('已保存', { exact: true }).waitFor();
  const update = f.calls.find(call => call.method === 'agent_profiles.update')!;
  assert.equal(update.params.id, 'qoder-local');
  assert.equal(update.params.profile.provider, 'qoder');
  // The connection edit must not strip the new-conversation defaults chosen on the profile.
  assert.equal(update.params.profile.model, 'qoder-auto');
  assert.equal(update.params.profile.reasoning_effort, 'tier-2');
  assert.equal('native_config' in update.params.profile, false);
  assert.equal('subagent_policy' in update.params.profile, false);
  assert.deepEqual(f.errors, []);
});
