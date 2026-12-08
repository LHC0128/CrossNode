import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';
import type { ModelCatalog } from '../packages/agent-host/src/model-catalog.ts';
import { testBrowser } from './helpers/browser.ts';
import { readFile } from 'node:fs/promises';
import { claudeModels } from '../packages/agent-host/src/model-catalog.ts';

const identity = (letter: string) => letter.repeat(64);
function directory(names = ['Alpha', 'Beta'], account = 'a', hour = '01'): ModelCatalog {
  const checked_at = `2026-11-10T${hour}:00:00.000Z`;
  return { provider: 'claude', source: 'agent', reason: null, model_called: false, checked_at,
    current_model: 'alpha', current_reasoning_effort: null,
    models: names.map(name => ({ id: name.toLowerCase(), name, is_default: name === 'Alpha',
      reasoning_efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], default_reasoning_effort: 'high' })),
    cache: { status: 'hit', age_ms: 0, refreshing: false, identity: identity(account),
      content_version: identity(account), last_checked_at: checked_at, changed_at: checked_at } };
}
function pending(account = 'a'): ModelCatalog {
  return { ...directory([], account), source: 'unavailable', reason: 'MODEL_CATALOG_PENDING' };
}

/**
 * A Qoder catalog as the resident ACP reader reports it. The level ids are deliberately not
 * a built-in ladder: the UI must render whatever the payload carries, and nothing else.
 */
const QODER_LEVELS = [
  { id: 'tier-1', name: 'Tier One' },
  { id: 'tier-2', name: 'Tier Two' },
  { id: 'tier-3', name: 'Tier Three' },
  { id: 'tier-4', name: 'Tier Four' },
];
function qoderDirectory(levels = QODER_LEVELS): ModelCatalog {
  const catalog = directory(['Auto', 'Pro']);
  catalog.provider = 'qoder';
  catalog.current_model = 'auto';
  catalog.models = catalog.models.map(model => ({
    ...model, is_default: model.id === 'auto', reasoning_efforts: levels,
    default_reasoning_effort: levels.at(-1)?.id ?? null,
  }));
  return catalog;
}

async function fixture(t: TestContext, initial = directory(), { provider = 'claude', styled = false, fastMode = false, slash = false, subagent = false } = {}) {
  const menu = path.resolve('packages/workbench/src/ui-composer-controls.tsx').replaceAll('\\', '/');
  const hook = path.resolve('packages/workbench/src/ui-model-options.tsx').replaceAll('\\', '/');
  const quick = path.resolve('packages/workbench/src/sessions/quick-settings.ts').replaceAll('\\', '/');
  const controls = path.resolve('packages/workbench/src/ui-session-controls.tsx').replaceAll('\\', '/');
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React,{useEffect,useState} from 'react';import{createRoot}from'react-dom/client';
    import{ModelMenu}from${JSON.stringify(menu)};
    import{useModelCatalog,handleModelCatalogEvent}from${JSON.stringify(hook)};
    import{buildConversationUpdateParams}from${JSON.stringify(quick)};
    ${slash ? `import {ConversationControls} from ${JSON.stringify(controls)};` : ''}
    window.catalogEvent=handleModelCatalogEvent;window.modelReplacements=0;
    function Probe({profile}){const state=useModelCatalog(profile,{enabled:false});
      useEffect(()=>{const models=state.catalog?.models;if(models?.length){
        if(window.previousModels&&window.previousModels!==models)window.modelReplacements++;
        window.previousModels=models;
      }},[state.catalog]);
      return <p data-testid="snapshot">{state.catalog?.cache?.last_checked_at??''}|{state.catalog?.models.map(m=>m.name).join(',')??''}</p>;
    }
    function App(){const[profile,setProfile]=useState({id:'agent-a',name:'Claude',provider:${JSON.stringify(provider)},node_id:'node-a',
      executable:'/fixture/claude',executable_args:[],environment_keys:[],web_search:'disabled',
      native_config:{kind:${JSON.stringify(provider)},config_dir:'/fixture/account-a'}});
      const[fast,setFast]=useState(undefined);
      const[modeCapability,setModeCapability]=useState(${fastMode});
      window.setModeCapability=setModeCapability;
      const saveFast=({fast_mode})=>{(window.fastChanges??=[]).push(fast_mode);setFast(fast_mode)};
      const[selected,setSelected]=useState({model:null,effort:null,provider:null});
      const chat={id:'fixture',revision:1,agent_profile:profile,runtime_options:{model:selected.model,model_provider:selected.provider},
        settings:{authorization:{permission_mode:'ask'},native_controls:{provider:profile.provider,fast_mode:fast}}};
      const[running,setRunning]=useState(false);
      window.setRunning=setRunning;
      ${slash ? `return <ConversationControls conversation={chat} active={false} blocked={false} onChanged={()=>{}}
        onAccepted={c=>saveFast(c.settings.native_controls)} onContext={()=>{}}
        nativeCapabilities={{provider:'codex',codex_modes:{fast_mode:{supported:true}},
          functions:{goal:{supported:false},plan:{supported:false},compact:{supported:false}}}}>
        {({slashCommands})=>{
          window.runFast=argument=>slashCommands.find(command=>command.name==='fast').run(argument);
          window.setSlashModel=model=>setSelected(s=>({...s,model}));
          return <output data-testid="slash-model">{selected.model??'default'}</output>
        }}
      </ConversationControls>;` : ''}
      return <><Probe profile={profile}/><p data-testid="selection">{JSON.stringify(selected)}</p>
        <button onClick={()=>setProfile(p=>({...p,name:p.name+' renamed',model:'profile-only',reasoning_effort:'low'}))}>rename profile</button>
        <div style={{position:'fixed',right:30,bottom:30}}><ModelMenu profile={profile}
          model={selected.model} effort={selected.effort} modelProvider={selected.provider}
          ${subagent ? `subagentPolicy={null} onChangeSubagentPolicy={policy=>{(window.policyChanges??=[]).push(policy)}}` : ''}
          disabled={running} running={running}
          claudeNativeControls={{provider:profile.provider,fast_mode:fast}}
          {...(modeCapability ? (profile.provider==='codex'
            ? {codexModes:{fast_mode:{supported:true}},onChangeCodexModes:codexModes=>{
                saveFast(buildConversationUpdateParams(chat,{codexModes}).settings.native_controls)}}
            : {claudeModes:{output_styles:['default'],advisor_models:[]},onChangeClaudeModes:saveFast}) : {})}
          onChange={(model,effort,provider)=>{(window.changes??=[]).push(effort);
            const modes=buildConversationUpdateParams(chat,{runtime:{model,effort,provider}}).settings?.native_controls;
            if(modes){(window.modelFastChanges??=[]).push({model,fast_mode:modes.fast_mode});saveFast(modes)}
            setSelected({model,effort,provider})}}/></div></>;
    }createRoot(document.getElementById('root')).render(<React.StrictMode><App/></React.StrictMode>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'esm', platform: 'browser', jsx: 'automatic',
    loader: { '.css': styled ? 'css' : 'empty', '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' } });
  const script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!;
  const sheet = bundle.outputFiles.find(file => file.path.endsWith('.css'));
  let saved = initial;
  let held: { promise: Promise<ModelCatalog>; resolve: (value: ModelCatalog) => void } | null = null;
  const requests: Array<{ method: string; params: { cached_only?: boolean; refresh?: boolean; profile: { node_id: string } } }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(script.contents); return; }
    if (req.url === '/app.css' && sheet) { res.setHeader('Content-Type', 'text/css'); res.end(sheet.contents); return; }
    if (req.url === '/api/v1/rpc') {
      let body = ''; for await (const part of req) body += part;
      const request = JSON.parse(body); requests.push(request);
      const next = request.params.refresh && held ? held : null;
      if (next) held = null;
      const value = request.method === 'conversations.update' ? { settings: request.params.settings }
        : request.method === 'system.capabilities' ? { features: {} }
          : next ? await next.promise : structuredClone(saved);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ api_version: '1', request_id: request.request_id, ok: true, data: value })); return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<html data-locale="en"><head>' + (sheet ? '<link rel="stylesheet" href="/app.css">' : '') + '<style>body{min-height:850px}.popover-menu{background:white;width:260px;overflow:auto}.menu-item{display:block;min-height:28px}.menu-group-items{max-height:200px;overflow:auto}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const browser = await testBrowser(t); if (!browser) return;
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { page, requests, url,
    setDirectory(value: ModelCatalog) { saved = value; },
    holdRefresh() {
      let resolve!: (value: ModelCatalog) => void;
      const promise = new Promise<ModelCatalog>(r => { resolve = r; });
      held = { promise, resolve };
      return resolve;
    },
    event: (kind: string, payload: Record<string, unknown>) => page.evaluate(({ kind, payload }) => {
      (window as any).catalogEvent({ kind, payload });
    }, { kind, payload }),
    // The trigger's accessible name is its summary title, e.g. "Model: Alpha · Effort: High".
    open: () => page.getByRole('button', { name: /^Model: / }).click(),
  };
}

test('restart loads only a local directory; unchanged events preserve options and ignore unrelated changes', { timeout: 30000 }, async t => {
  const f = await fixture(t); if (!f) return;
  await f.page.goto(f.url);
  await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  assert.equal(f.requests.length, 1, 'StrictMode and two views share one local read');
  assert(f.requests.every(r => r.params.cached_only === true));
  await f.open();
  const beta = f.page.getByRole('menuitemradio', { name: /^Beta/ });
  await beta.focus();
  const element = await beta.elementHandle();
  f.setDirectory(directory(['Alpha', 'Beta'], 'a', '02'));
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'claude' });
  await f.page.getByTestId('snapshot').filter({ hasText: 'T02:00:00' }).waitFor();
  assert.equal(await element!.evaluate(node => node.isConnected && node === document.activeElement), true);
  assert.equal(await f.page.evaluate(() => (window as any).modelReplacements), 0);
  const reads = f.requests.length;
  await f.event('model_catalog.updated', { node_id: 'node-b', provider: 'claude' });
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'codex' });
  await f.event('nodes.update', { node_id: 'node-a', connection_changed: false });
  await f.event('agent_profiles.update', { node_id: 'node-a' });
  await f.page.keyboard.press('Escape');
  await f.page.getByRole('button', { name: 'rename profile', exact: true }).click();
  await f.open(); await beta.waitFor();
  assert.equal(f.requests.length, reads);
  await f.page.reload();
  await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  assert.equal(f.requests.length, reads + 1);
  assert(f.requests.every(r => r.params.cached_only === true));
});

test('slow and failed manual refresh keeps saved models and reasoning levels selectable', { timeout: 30000 }, async t => {
  const f = await fixture(t); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  await f.open();
  // The conversation model menu lists concrete models only; there is no "Agent default" entry.
  await f.page.getByRole('menuitemradio', { name: /^Alpha/ }).waitFor();
  assert.equal(await f.page.getByRole('menuitemradio', { name: /Agent default|跟随 Agent/ }).count(), 0);
  // With no explicit pick, the model actually in effect (the Agent's current model) is ticked.
  assert.equal(await f.page.getByRole('menuitemradio', { name: /^Alpha/ }).getAttribute('aria-checked'), 'true');
  assert.equal(await f.page.getByRole('menuitemradio', { name: /^Beta/ }).getAttribute('aria-checked'), 'false');
  const release = f.holdRefresh();
  const sent = f.page.waitForRequest(r => r.url().endsWith('/api/v1/rpc') && r.postDataJSON()?.params?.refresh === true);
  await f.page.getByRole('menuitem', { name: /^Reload models/ }).click(); await sent;
  await f.page.getByRole('menuitemradio', { name: /^Beta/ }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"model":"beta"' }).waitFor();
  // Reasoning levels live on the effort slider next to the model trigger, not in the model menu.
  await f.open();
  assert.equal(await f.page.getByRole('menuitem', { name: /^Effort/ }).count(), 0);
  await f.page.keyboard.press('Escape');
  await f.page.getByRole('button', { name: /^Effort: / }).click();
  await f.page.getByRole('dialog').getByRole('button', { name: 'High', exact: true }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"high"' }).waitFor();
  await f.page.keyboard.press('Escape');
  release({ ...directory([], 'a', '02'), source: 'unavailable', reason: 'MODEL_CATALOG_TIMEOUT' });
  await f.open();
  await f.page.getByText('Loading models timed out. Try again.', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('menuitemradio', { name: /^Beta/ }).getAttribute('aria-disabled'), null);
  f.setDirectory(directory(['Alpha', 'Gamma'], 'a', '03'));
  await f.page.getByRole('menuitem', { name: /^Reload models/ }).click();
  await f.page.getByRole('menuitemradio', { name: /^Gamma/ }).waitFor();
  assert.match(await f.page.getByTestId('selection').innerText(), /"model":"beta"/);
  assert.match(await f.page.getByTestId('selection').innerText(), /"effort":"high"/);
});

test('effort slider (other agents): keyboard sweeps send one change, the chip keeps its width and Escape returns focus', { timeout: 30000 }, async t => {
  const f = await fixture(t, directory(), { provider: 'codex' }); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  // Nothing picked: the chip shows what Default resolves to (Alpha's own default, High).
  assert.match(await chip.getAttribute('aria-label') ?? '', /^Effort: High \(default\)/);
  const width = (await chip.boundingBox())!.width;
  await chip.click();
  const slider = f.page.getByRole('slider', { name: 'Effort' });
  await slider.waitFor();
  assert.equal(await slider.evaluate(el => el === document.activeElement), true, 'focus moves to the slider');
  // Only real levels are stops: following the default, the slider sits on the level in effect.
  assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
  const sent = f.requests.length;
  await f.page.keyboard.press('ArrowLeft');
  await f.page.keyboard.press('ArrowRight');
  assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"high"' }).waitFor();
  await f.page.keyboard.press('ArrowLeft');
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"low"' }).waitFor();
  assert.equal(f.requests.length, sent, 'choosing a level reads no catalog');
  assert.equal((await chip.boundingBox())!.width, width, 'the chip does not change width between levels');
  await f.page.keyboard.press('Escape');
  assert.equal(await f.page.getByRole('dialog').count(), 0);
  assert.equal(await chip.evaluate(el => el === document.activeElement), true, 'Escape returns focus to the chip');
  assert.match(await chip.getAttribute('aria-label') ?? '', /^Effort: Low$/);
  // No Claude mode controls were given, so there is no fast mode switch.
  await chip.click();
  assert.equal(await f.page.getByRole('switch').count(), 0);
});

test('Claude effort module: a sweep sends one change, Reset follows the default, and neither levels nor fast mode resize the chip', { timeout: 30000 }, async t => {
  const f = await fixture(t, directory(), { styled: true, fastMode: true }); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  const label = async () => await chip.getAttribute('aria-label') ?? '';
  const width = async () => (await chip.boundingBox())!.width;
  assert.match(await label(), /^Effort: Deep \(High\) · following default$/);
  const initial = await width();
  await chip.click();
  const slider = f.page.getByRole('slider', { name: 'Thinking effort' });
  await slider.waitFor();
  assert.equal(await slider.evaluate(el => el === document.activeElement), true, 'focus moves to the slider');
  await f.page.keyboard.press('ArrowLeft');
  await f.page.keyboard.press('ArrowRight');
  await f.page.keyboard.press('ArrowLeft');
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"low"' }).waitFor();
  assert.deepEqual(await f.page.evaluate(() => (window as any).changes), ['low'], 'a keyboard sweep sends one change');
  assert.match(await label(), /^Effort: Quick \(Low\)$/);
  assert.equal(await width(), initial, 'levels do not resize the chip');
  await f.page.getByRole('switch', { name: /Fast mode/ }).click();
  await f.page.locator('.ce-chip-bolt').waitFor();
  assert.match(await label(), /Fast mode$/);
  assert.equal(await width(), initial, 'fast mode does not resize the chip');
  await f.page.getByRole('button', { name: /^Reset to / }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"effort":null' }).waitFor();
  assert.match(await label(), /following default/);
  await f.page.keyboard.press('Escape');
  assert.equal(await f.page.getByRole('dialog').count(), 0);
  assert.equal(await chip.evaluate(el => el === document.activeElement), true, 'Escape returns focus to the chip');
});

test('Codex effort panel honors inherited Fast, clears it explicitly, and disables it when switching to an unsupported model', { timeout: 30000 }, async t => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(id => ({ id, name: id }));
  const catalog = directory(['GPT-6.2-Astra', 'Standard']);
  catalog.provider = 'codex';
  catalog.current_model = 'gpt-6.2-astra';
  catalog.current_fast_mode = true;
  catalog.models = catalog.models.map((m, i) => ({
    ...m, reasoning_efforts: levels, default_reasoning_effort: 'max', supports_fast_mode: i === 0,
  }));
  const f = await fixture(t, catalog, { provider: 'codex', styled: true }); if (!f) return;
  await f.page.goto(f.url);
  const modelButton = f.page.getByRole('button', { name: 'Model: GPT-6.2-Astra' });
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  const fast = f.page.getByRole('switch', { name: /Fast mode/ });
  await modelButton.waitFor();
  const toolbar = async () => [(await chip.boundingBox())!.width, (await modelButton.boundingBox())!.x];
  const layout = await toolbar();
  await chip.click();
  assert.equal(await fast.count(), 0, 'an older Host cannot apply the setting');
  await f.page.evaluate(() => (window as any).setModeCapability(true));
  await fast.waitFor();
  assert.equal(await fast.getAttribute('aria-checked'), 'true', 'a fresh conversation follows its native configuration');
  assert.deepEqual(await toolbar(), layout);
  await fast.click();
  assert.equal(await fast.getAttribute('aria-checked'), 'false');
  assert.deepEqual(await f.page.evaluate(() => (window as any).fastChanges), [false]);
  await f.page.getByRole('button', { name: 'xhigh', exact: true }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"xhigh"' }).waitFor();
  await fast.click();
  assert.equal(await fast.getAttribute('aria-checked'), 'true');
  assert.deepEqual(await toolbar(), layout, 'the effort chip and neighboring model trigger stay in place');
  t.diagnostic(`Codex effort chip ${layout[0]}px; adjacent model trigger x=${layout[1]}px in all four states`);
  await f.page.keyboard.press('Escape');
  await modelButton.click();
  await f.page.getByRole('menuitemradio', { name: /^Standard/ }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"model":"standard"' }).waitFor();
  assert.deepEqual(await f.page.evaluate(() => (window as any).modelFastChanges), [{ model: 'standard', fast_mode: false }]);
  await chip.click();
  assert.equal(await fast.getAttribute('aria-checked'), 'false');
  assert.equal(await fast.isDisabled(), true);
  assert.match(await fast.textContent() ?? '', /does not support fast mode/);
});

test('Codex keeps an unverified model off the fast tier and lets an old Fast setting be cleared', { timeout: 30000 }, async t => {
  const catalog = directory();
  catalog.provider = 'codex';
  catalog.current_fast_mode = true;
  catalog.models[0]!.supports_fast_mode = true;
  const f = await fixture(t, catalog, { provider: 'codex', styled: true, fastMode: true }); if (!f) return;
  await f.page.goto(f.url);
  await f.page.getByRole('button', { name: 'Model: Alpha' }).waitFor();
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  const fast = f.page.getByRole('switch', { name: /Fast mode/ });
  await chip.click();
  await fast.click();
  await fast.click();
  assert.equal(await fast.getAttribute('aria-checked'), 'true');
  delete catalog.models[0]!.supports_fast_mode;
  f.setDirectory(catalog);
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'codex' });
  await f.page.getByText('Fast mode support is unknown for this model').waitFor();
  assert.doesNotMatch(await chip.getAttribute('aria-label') ?? '', /Fast mode/, 'unverified Fast is not advertised as active');
  await fast.click();
  assert.equal(await fast.getAttribute('aria-checked'), 'false');
  assert.equal(await fast.isDisabled(), true);
  await f.page.keyboard.press('Escape');
  // A profile set to a model outside its catalog cannot use the default entry's capabilities.
  catalog.models[0]!.supports_fast_mode = true;
  f.setDirectory(catalog);
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'codex' });
  await f.page.getByRole('button', { name: 'rename profile', exact: true }).click();
  await f.page.getByRole('button', { name: 'Model: profile-only' }).waitFor();
  await chip.click();
  assert.equal(await fast.isDisabled(), true);
  assert.match(await fast.textContent() ?? '', /support is unknown/);
});

test('Codex /fast collects a missing catalog once and honors on, off and default without a model picker', { timeout: 30000 }, async t => {
  const catalog = directory();
  catalog.provider = 'codex';
  catalog.current_fast_mode = true;
  catalog.models.forEach((model, i) => { model.supports_fast_mode = i === 0; });
  const f = await fixture(t, catalog, { provider: 'codex', slash: true }); if (!f) return;
  await f.page.goto(f.url);
  await f.page.getByTestId('slash-model').waitFor();
  const reads = () => f.requests.filter(request => request.method === 'agent_profiles.models');
  const writes = () => f.requests.filter(request => request.method === 'conversations.update');
  const run = (argument: string) => f.page.evaluate(arg => (window as any).runFast(arg), argument);
  assert.equal(reads().length, 0);
  assert.equal(await run(''), true);
  assert.equal(reads().length, 1);
  assert.equal(reads()[0]!.params.refresh, false);
  assert.deepEqual(await f.page.evaluate(() => (window as any).fastChanges), [false], 'toggle read the inherited Fast value before writing');
  assert.equal(await run('on'), true);
  assert.equal(await run('off'), true);
  assert.equal(await run('default'), true);
  assert.deepEqual(await f.page.evaluate(() => (window as any).fastChanges), [false, true, false, undefined]);
  await f.page.evaluate(() => (window as any).setSlashModel('beta'));
  await f.page.getByTestId('slash-model').filter({ hasText: 'beta' }).waitFor();
  assert.equal(await run('on'), false);
  assert.equal(writes().length, 4, 'unsupported Fast produced no mutation');
  assert.equal(reads().length, 1, 'the existing catalog also serves subsequent slash commands');
});

test('node identity changes use only a local check and cannot restore a late old-account directory', { timeout: 30000 }, async t => {
  const f = await fixture(t); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  await f.open();
  const release = f.holdRefresh();
  const sent = f.page.waitForRequest(r => r.url().endsWith('/api/v1/rpc') && r.postDataJSON()?.params?.refresh === true);
  await f.page.getByRole('menuitem', { name: /^Reload models/ }).click(); await sent;
  f.setDirectory(pending('b'));
  const readCount = f.requests.length;
  await f.event('nodes.update', { node_id: 'node-a', connection_changed: true });
  await f.page.getByText('No saved model list yet', { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('menuitemradio', { name: /^Alpha/ }).count(), 0);
  release(directory(['Old account'], 'a', '04'));
  await f.page.waitForResponse(r => r.url().endsWith('/api/v1/rpc') && r.request().postDataJSON()?.params?.refresh === true);
  f.setDirectory(directory(['New account'], 'b', '05'));
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'claude' });
  await f.page.getByRole('menuitemradio', { name: /^New account/ }).waitFor();
  assert.equal(await f.page.getByRole('menuitemradio', { name: /^Old account/ }).count(), 0);
  assert(f.requests.slice(readCount).every(r => r.params.cached_only === true));
});

test('an empty local directory is collected only after opening and content events never start another collection', { timeout: 30000 }, async t => {
  const f = await fixture(t, pending()); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'T01:00:00' }).waitFor();
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].params.cached_only, true);
  const first = f.page.waitForResponse(r => r.url().endsWith('/api/v1/rpc') && r.request().postDataJSON()?.params?.refresh === false);
  await f.open(); await first;
  assert.equal(f.requests.filter(r => !r.params.cached_only).length, 1);
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'claude' });
  await f.page.getByText('No saved model list yet', { exact: true }).waitFor();
  assert.equal(f.requests.filter(r => !r.params.cached_only).length, 1);
  f.setDirectory(directory());
  await f.event('model_catalog.updated', { node_id: 'node-a', provider: 'claude' });
  await f.page.getByRole('menuitemradio', { name: /^Alpha/ }).waitFor();
  assert.equal(f.requests.filter(r => !r.params.cached_only).length, 1);
});

test('native Claude models display canonical IDs and descriptions while selecting the exact 1m value', { timeout: 30000 }, async t => {
  const raw = JSON.parse(await readFile(new URL('./fixtures/claude-models-2.1.322.json', import.meta.url), 'utf8'));
  const catalog = claudeModels(raw);
  assert.equal(catalog.models.length, 5);
  const f = await fixture(t, catalog); if (!f) return;
  await f.page.goto(f.url); await f.open();
  const opus = f.page.getByRole('menuitemradio', { name: /^Opus/ });
  // Rows are one line; the canonical ID and description are in the row tooltip.
  assert.match(await opus.getAttribute('title') ?? '', /claude-opus-5-5/);
  assert.match(await opus.getAttribute('title') ?? '', /Best for everyday, complex tasks/);
  const fable = f.page.getByRole('menuitemradio', { name: /^Fable/ });
  assert.match(await fable.getAttribute('title') ?? '', /claude-fable-5-1\[1m\]/);
  assert.match(await fable.getAttribute('title') ?? '', /Most capable for your hardest and longest-running tasks/);
  await fable.focus(); await f.page.keyboard.press('Enter');
  await f.page.waitForFunction(() => JSON.parse(document.querySelector('[data-testid="selection"]')!.textContent!).model === 'claude-fable-5-1[1m]');
  await f.open();
  const finish = f.holdRefresh();
  await f.page.getByRole('menuitem', { name: /重新读取模型列表|Reload models/ }).click();
  await f.page.getByRole('menuitemradio', { name: /^Opus/ }).click();
  assert.equal(JSON.parse(await f.page.getByTestId('selection').innerText()).model, 'opus');
  finish(catalog);
  await f.open();
  await f.page.getByRole('menuitem', { name: /手动指定|Enter manually/ }).click();
  const input = f.page.getByRole('dialog').locator('input');
  await input.fill('opus[1m]');
  assert.equal(await input.getAttribute('aria-invalid'), 'false');
  await f.page.getByRole('button', { name: /使用这个模型|Use model/ }).click();
  assert.equal(JSON.parse(await f.page.getByTestId('selection').innerText()).model, 'opus[1m]');
});

test('model settings show resolved details and preserve a native extended-context selection', { timeout: 30000 }, async t => {
  const raw = JSON.parse(await readFile(new URL('./fixtures/claude-models-2.1.322.json', import.meta.url), 'utf8'));
  const catalog = claudeModels(raw);
  const bundle = await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {useState} from 'react';import {createRoot} from 'react-dom/client';
    import {ModelOptions} from './packages/workbench/src/ui-model-options.tsx';
    const catalog=${JSON.stringify(catalog)};
    window.fetch=async(url,init)=>{const q=JSON.parse(init.body);return new Response(JSON.stringify({api_version:'1',ok:true,request_id:q.request_id,data:catalog}),{headers:{'Content-Type':'application/json'}})};
    function App(){const[model,setModel]=useState('opus');return <><output>{model}</output><ModelOptions
      profile={{provider:'claude',node_id:'fixture',executable:'/fixture/claude',executable_args:[],environment_keys:[],web_search:'disabled'}}
      initialCatalog={catalog} model={model} effort='' onChange={setModel}/></>}
    createRoot(document.getElementById('root')).render(<App/>);
  `},bundle:true,write:false,outdir:'memory',format:'esm',jsx:'automatic',loader:{'.css':'empty','.png':'empty','.jpg':'empty','.webp':'empty','.mp4':'empty','.svg':'empty','.woff':'empty','.woff2':'empty'}});
  const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('Content-Type','text/javascript');res.end(bundle.outputFiles[0].contents)}else res.end('<html><div id="root"></div><script type="module" src="/app.js"></script></html>')});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());}));
  const browser=await testBrowser(t);if(!browser)return;const page=await browser.newPage();
  await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port);
  const select=page.locator('select').first();
  await select.locator('option').filter({hasText:'Fable · claude-fable-5-1'}).waitFor({state:'attached'});
  await select.selectOption(JSON.stringify(['','claude-fable-5-1[1m]']));
  assert.equal(await page.locator('output').innerText(),'claude-fable-5-1[1m]');
  assert.match(await page.locator('p.hint').innerText(),/claude-fable-5-1\[1m\].*Most capable/);
});

test('Claude effort module: a running reply keeps the chip open for viewing but locks every change', { timeout: 30000 }, async t => {
  const f = await fixture(t, directory(), { styled: true, fastMode: true }); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  const dialog = f.page.getByRole('dialog');
  await chip.click();
  const slider = f.page.getByRole('slider', { name: 'Thinking effort' });
  await slider.waitFor();
  await f.page.keyboard.press('ArrowLeft');
  // The reply starts before the debounce fires: the pending pick is dropped, the panel stays to watch.
  await f.page.evaluate(() => (window as any).setRunning(true));
  await dialog.getByRole('status').filter({ hasText: 'Claude is replying' }).waitFor();
  await f.page.waitForTimeout(350);
  assert.equal(JSON.parse(await f.page.getByTestId('selection').innerText()).effort, null, 'pending pick dropped');
  assert.equal(await f.page.locator('.ce-walker').count(), 1, 'the spark walks the path');
  assert.equal(await slider.getAttribute('aria-disabled'), 'true');
  assert.equal(await f.page.getByRole('switch', { name: /Fast mode/ }).isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: /^Reset/ }).count(), 0);
  await slider.focus();
  await f.page.keyboard.press('ArrowLeft');
  await f.page.keyboard.press('1');
  await f.page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await chip.isDisabled(), false, 'the chip still opens while the reply runs');
  assert.match(await chip.getAttribute('title') ?? '', /Reply in progress; view only until it finishes/);
  assert.equal(await f.page.getByRole('button', { name: /^Model: / }).isDisabled(), true, 'the model menu stays locked');
  await chip.click();
  await dialog.waitFor();
  const track = (await slider.boundingBox())!;
  await f.page.mouse.click(track.x + 6, track.y + track.height / 2);
  await f.page.waitForTimeout(350);
  assert.deepEqual(await f.page.evaluate(() => (window as any).changes ?? []), [], 'nothing is saved while running');
  await f.page.evaluate(() => (window as any).setRunning(false));
  await f.page.waitForFunction(() => !document.querySelector('[role="slider"][aria-disabled]'));
  assert.equal(await f.page.getByRole('switch', { name: /Fast mode/ }).isDisabled(), false, 'changes unlock when the reply ends');
});

test('running turn disables model and effort controls (other agents), closes open popovers, and drops pending debounced effort', { timeout: 30000 }, async t => {
  const f = await fixture(t, directory(), { provider: 'codex' }); if (!f) return;
  await f.page.goto(f.url); await f.page.getByTestId('snapshot').filter({ hasText: 'Alpha,Beta' }).waitFor();
  const modelBtn = f.page.getByRole('button', { name: /^Model: / });
  const effortBtn = f.page.getByRole('button', { name: /^Effort: / });
  await f.open();
  await f.page.getByRole('menu').waitFor();
  await f.page.evaluate(() => (window as any).setRunning(true));
  await f.page.getByRole('menu').waitFor({ state: 'hidden' });
  assert.equal(await modelBtn.isDisabled(), true);
  assert.equal(await effortBtn.isDisabled(), true);
  assert.match(await modelBtn.getAttribute('title') ?? '', /Reply in progress; wait to finish before changing/);
  assert.match(await effortBtn.getAttribute('title') ?? '', /Reply in progress; wait to finish before changing/);
  await f.page.evaluate(() => (window as any).setRunning(false));
  assert.equal(await effortBtn.isDisabled(), false);
  await effortBtn.click();
  await f.page.getByRole('slider', { name: 'Effort' }).waitFor();
  await f.page.keyboard.press('ArrowLeft');
  // Turn starts before the 220ms effort debounce fires: popover closes and pending edit is cancelled.
  await f.page.evaluate(() => (window as any).setRunning(true));
  await f.page.getByRole('dialog').waitFor({ state: 'hidden' });
  await f.page.waitForTimeout(350);
  assert.equal(JSON.parse(await f.page.getByTestId('selection').innerText()).effort, null);
});

test('Qoder keeps the reasoning levels its catalog reports and still hides the subagent strategy', { timeout: 30000 }, async t => {
  const f = await fixture(t, qoderDirectory(), { provider: 'qoder', subagent: true }); if (!f) return;
  await f.page.goto(f.url);
  await f.page.getByTestId('snapshot').filter({ hasText: 'Auto,Pro' }).waitFor();
  await f.open();
  await f.page.getByRole('menuitemradio', { name: /^Auto/ }).waitFor();
  // No subagent observation over ACP: the strategy menu stays hidden for Qoder.
  assert.equal(await f.page.getByRole('menuitem', { name: /^(Subagents|子任务策略)/ }).count(), 0);
  await f.page.keyboard.press('Escape');
  // The chip offers exactly the payload's levels; ids and names are the catalog's own.
  const chip = f.page.getByRole('button', { name: /^Effort: / });
  await chip.waitFor();
  assert.match(await chip.getAttribute('aria-label') ?? '', /^Effort: Tier Four \(default\)/);
  await chip.click();
  const stops = f.page.getByRole('dialog').getByRole('button');
  assert.deepEqual(await stops.allTextContents(), ['Tier One', 'Tier Two', 'Tier Three', 'Tier Four']);
  await f.page.getByRole('dialog').getByRole('button', { name: 'Tier Two', exact: true }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"effort":"tier-2"' }).waitFor();
  assert.match(await chip.getAttribute('aria-label') ?? '', /^Effort: Tier Two$/);
  assert.deepEqual(await f.page.evaluate(() => (window as any).policyChanges ?? []), []);
});

test('a Qoder catalog without reasoning levels degrades cleanly instead of inventing levels', { timeout: 30000 }, async t => {
  const f = await fixture(t, qoderDirectory([]), { provider: 'qoder', subagent: true }); if (!f) return;
  await f.page.goto(f.url);
  await f.page.getByTestId('snapshot').filter({ hasText: 'Auto,Pro' }).waitFor();
  // Nothing to slide: no chip at all, and the model menu keeps working.
  assert.equal(await f.page.getByRole('button', { name: /^Effort: / }).count(), 0);
  await f.open();
  await f.page.getByRole('menuitemradio', { name: /^Pro/ }).click();
  await f.page.getByTestId('selection').filter({ hasText: '"model":"pro"' }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: /^Effort: / }).count(), 0);
  assert.equal(await f.page.getByRole('menuitem', { name: /^(Subagents|子任务策略)/ }).count(), 0);
});

test('the Qoder model picker lists catalog levels and disables the select when the payload has none', { timeout: 30000 }, async t => {
  const catalogs = { 'node-with': qoderDirectory(), 'node-without': qoderDirectory([]) };
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import {useState} from 'react';import {createRoot} from 'react-dom/client';
    import {ModelOptions} from './packages/workbench/src/ui-model-options.tsx';
    const catalogs=${JSON.stringify(catalogs)};
    window.fetch=async(url,init)=>{const q=JSON.parse(init.body);return new Response(JSON.stringify({api_version:'1',ok:true,request_id:q.request_id,data:catalogs[q.params.profile.node_id]}),{headers:{'Content-Type':'application/json'}})};
    function Picker({nodeId}){const catalog=catalogs[nodeId];const[effort,setEffort]=useState('');
      return <section data-testid={nodeId}><output>{effort}</output><ModelOptions
        profile={{provider:'qoder',node_id:nodeId,executable:'/fixture/qoder',executable_args:[],environment_keys:[],web_search:'disabled'}}
        initialCatalog={catalog} model={catalog.models[0].id} effort={effort} onChange={(model,next)=>setEffort(next)}/></section>}
    createRoot(document.getElementById('root')).render(<><Picker nodeId="node-with"/><Picker nodeId="node-without"/></>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'esm', jsx: 'automatic', loader: { '.css': 'empty', '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' } });
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].contents); return; }
    res.end('<html data-locale="en"><div id="root"></div><script type="module" src="/app.js"></script></html>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const browser = await testBrowser(t); if (!browser) return;
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port);
  const withLevels = page.getByTestId('node-with').locator('select').nth(1);
  const withoutLevels = page.getByTestId('node-without').locator('select').nth(1);
  await withLevels.locator('option[value="tier-4"]').waitFor({ state: 'attached' });
  assert.deepEqual(await withLevels.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['', 'tier-1', 'tier-2', 'tier-3', 'tier-4']);
  assert.equal(await withLevels.isDisabled(), false);
  await withLevels.selectOption('tier-3');
  assert.equal(await page.getByTestId('node-with').locator('output').innerText(), 'tier-3');
  // The graceful state when the Agent reports no levels: disabled, with the reason in its only entry.
  assert.equal(await withoutLevels.isDisabled(), true);
  assert.deepEqual(await withoutLevels.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['']);
  assert.match(await withoutLevels.locator('option').first().textContent() ?? '', /Agent provides no reasoning levels|Agent 未提供强度选项/);
});
