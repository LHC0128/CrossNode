import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { agentProviderOptions } from '../packages/workbench/src/lib-agent-providers.ts';

async function fixture() {
  const src = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const built = await build({
    stdin: {
      contents: `import React,{useState}from'react';import{createRoot}from'react-dom/client';
      import ${JSON.stringify(src + '/styles.css')};import ${JSON.stringify(src + '/styles-theme.css')};import ${JSON.stringify(src + '/styles-extra.css')};import ${JSON.stringify(src + '/styles-feedback.css')};
      import{ProviderSelect}from ${JSON.stringify(src + '/ui-agent-provider-select.tsx')};
      import{agentProviderOptions}from ${JSON.stringify(src + '/lib-agent-providers.ts')};
      import{Dialog,Field,Button}from ${JSON.stringify(src + '/ui-kit.tsx')};
      import{AgentLoaderEditor}from ${JSON.stringify(src + '/form-agent-load.tsx')};
      const stress=[...agentProviderOptions,...Array.from({length:45},(_,i)=>({id:'future-'+i,label:'Agent '+String(i+1).padStart(2,'0'),vendor:'Example provider',aliases:['find-'+i],badge:'A'}))];
      function Fixture(){const[value,setValue]=useState('claude');const[open,setOpen]=useState(true);const[disabled,setDisabled]=useState(false);const[submitted,setSubmitted]=useState(0);const many=new URLSearchParams(location.search).has('many');const tall=new URLSearchParams(location.search).has('tall');return <><div className='test-background'>Crossnode</div><Dialog open={open} wide title='添加 Agent' onClose={()=>setOpen(false)} onSubmit={()=>setSubmitted(n=>n+1)} footer={<><output data-testid='value'>{value}</output><span data-testid='submitted'>{submitted}</span><Button onClick={()=>setOpen(false)}>取消</Button><Button type='submit'>添加 Agent</Button></>}>
        <div className='row' style={{gap:12}}><b>1 选择</b><span>→</span><span>2 加载</span><span>→</span><span>3 测试</span></div>
        {tall&&<div style={{height:200,flexShrink:0}}>更多登记信息</div>}
        <div className='form-grid'><Field label='运行位置'><select className='select'><option>这台电脑</option><option>服务器</option></select></Field><Field label='Agent 类型' group><ProviderSelect value={value} onChange={setValue} disabled={disabled} options={many?stress:undefined}/></Field></div>
        <Field label='名称'><input className='input' placeholder='给成员起个名字' aria-label='名称'/></Field>
        <section style={{padding:18,border:'1px solid var(--line)',borderRadius:10}}>本机 Agent · 正在查找…</section>
        <Field label='Agent 位置'><input className='input' placeholder='选择程序，或粘贴安装文件夹路径'/></Field>
        <label><input type='checkbox' checked={disabled} onChange={e=>setDisabled(e.target.checked)}/>暂时禁用选择器</label>
        {tall&&<div style={{height:540,flexShrink:0}}>其他配置</div>}
      </Dialog><output data-testid='open'>{String(open)}</output></>};createRoot(document.getElementById('root')).render(<React.StrictMode>{new URLSearchParams(location.search).has('real')?<AgentLoaderEditor profile={null} onClose={()=>{}} onDone={()=>{}} renderAdvanced={()=>null}/>:<Fixture/>}</React.StrictMode>);`,
      resolveDir: process.cwd(), loader: 'tsx',
    }, bundle: true, write: false, outdir: 'in-memory', format: 'esm', platform: 'browser', jsx: 'automatic',
    loader: { '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  });
  const script = built.outputFiles.find(file => file.path.endsWith('.js'))!.contents;
  const css = built.outputFiles.find(file => file.path.endsWith('.css'))!.contents;
  const server = createServer((request, response) => {
    if (request.url === '/app.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); }
    else if (request.url === '/app.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); }
    else { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><html data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const close = async () => {
    await browser.close();
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  };
  return { page, url, close, errors };
}

test('Agent provider picker searches aliases, supports keyboard and IME, and does not close or submit its parent dialog', { timeout: 30000 }, async t => {
  const { page, url, close, errors } = await fixture(); t.after(close);
  await page.goto(url);
  const trigger = page.getByRole('button', { name: 'Agent 类型', exact: true });
  await trigger.click();
  const search = page.getByRole('combobox', { name: '搜索 Agent' });
  await search.waitFor();
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await search.fill('openai');
  assert.equal(await page.getByRole('listbox').getByRole('option').count(), 1);
  assert.match(await page.getByRole('listbox').getByRole('option').innerText(), /Codex/);
  await search.press('ArrowDown'); await search.press('Enter');
  assert.equal(await page.getByTestId('value').innerText(), 'codex');
  assert.equal(await page.getByTestId('submitted').innerText(), '0');
  assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
  await trigger.press('ArrowDown');
  await search.fill('dsh');
  await search.dispatchEvent('compositionstart');
  await search.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
  assert.equal(await page.getByTestId('value').innerText(), 'codex');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  await search.dispatchEvent('compositionend');
  await search.press('Escape');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByRole('dialog').count(), 1);
  assert.equal(await page.getByTestId('open').innerText(), 'true');
  await trigger.click(); await search.fill('deepseek'); await search.press('Enter');
  assert.equal(await page.getByTestId('value').innerText(), 'dsh');
  await trigger.click(); await search.fill('no-such-provider');
  assert.equal(await page.getByRole('listbox').getByRole('option').count(), 0);
  await search.press('Enter');
  assert.equal(await page.getByTestId('submitted').innerText(), '0');
  await search.press('Tab');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByLabel('名称', { exact: true }).evaluate(el => el === document.activeElement), true);
  await page.getByRole('checkbox').check();
  assert.equal(await trigger.isDisabled(), true);
  await page.getByRole('checkbox').uncheck();
  assert.equal(await trigger.isEnabled(), true);
  // Qoder CLI is reachable through its executable name and its Chinese alias.
  await trigger.click(); await search.fill('qoderclicn'); await search.press('Enter');
  assert.equal(await page.getByTestId('value').innerText(), 'qoder');
  await trigger.click(); await search.fill('通义'); await search.press('Enter');
  assert.equal(await page.getByTestId('value').innerText(), 'qoder');
  assert.deepEqual(errors, []);
});

test('Many Agent providers stay inside a scrollable menu in light, dark, narrow and scrolled dialogs', { timeout: 30000 }, async t => {
  const { page, url, close, errors } = await fixture(); t.after(close);
  const evidence = path.resolve('.scratch/agent-provider-layout-20261030');
  await fs.mkdir(evidence, { recursive: true });
  await page.goto(url + '?many');
  const trigger = page.getByRole('button', { name: 'Agent 类型', exact: true });
  const dialog = page.getByRole('dialog');
  const before = await dialog.boundingBox();
  await trigger.click();
  const search = page.getByRole('combobox', { name: '搜索 Agent' });
  const list = page.getByRole('listbox');
  assert.equal(await page.getByRole('listbox').getByRole('option').count(), agentProviderOptions.length + 45);
  const after = await dialog.boundingBox();
  assert.ok(before && after && Math.abs(before.height - after.height) < 1, 'menu must not expand the dialog');
  assert.equal(await list.evaluate(el => el.scrollHeight > el.clientHeight), true);
  for (let i = 0; i < 48; i++) await search.press('ArrowDown');
  await search.press('ArrowUp');
  const activeId = await search.getAttribute('aria-activedescendant');
  assert.ok(activeId);
  const activeVisible = await page.evaluate(id => {
    const row = document.getElementById(id)!;
    const list = row.closest('[role=listbox]')!;
    const r = row.getBoundingClientRect(), l = list.getBoundingClientRect();
    return r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
  }, activeId);
  assert.equal(activeVisible, true, 'keyboard active option remains visible inside list');
  await search.fill('find-44'); await search.press('Enter');
  assert.equal(await page.getByTestId('value').innerText(), 'future-44');
  await trigger.click();
  const selectedVisible = await page.getByRole('listbox').getByRole('option', { selected: true }).evaluate(row => {
    const list = row.closest('[role=listbox]')!;
    const r = row.getBoundingClientRect(), l = list.getBoundingClientRect();
    return r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
  });
  assert.equal(selectedVisible, true, 'reopening scrolls the selected last item into view');
  await page.screenshot({ path: path.join(evidence, 'picker-light.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(evidence, 'picker-dark.png') });
  await search.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  const pop = await page.locator('.aps-pop').boundingBox();
  assert.ok(pop && pop.x >= 0 && pop.x + pop.width <= 391 && pop.y >= 0 && pop.y + pop.height <= 845, 'menu fits narrow viewport');
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await page.screenshot({ path: path.join(evidence, 'picker-narrow.png') });
  await page.goto(url + '?many&tall');
  await page.setViewportSize({ width: 1360, height: 700 });
  await trigger.click();
  await page.locator('.dlg-body').evaluate(el => { el.scrollTop += 70; });
  await page.waitForTimeout(50);
  const triggerBox = await trigger.boundingBox();
  const menuBox = await page.locator('.aps-pop').boundingBox();
  assert.ok(triggerBox && menuBox);
  const below = Math.abs(menuBox.y - (triggerBox.y + triggerBox.height + 6));
  const above = Math.abs(menuBox.y + menuBox.height - (triggerBox.y - 6));
  assert.ok(below < 4 || above < 4, 'scrolling keeps popup anchored to its trigger');
  await page.screenshot({ path: path.join(evidence, 'picker-scrolled.png') });
  assert.deepEqual(errors, []);
});

test('Actual Agent registration keeps the name and device scan while switching product in its searchable selector', { timeout: 30000 }, async t => {
  const { page, url, close, errors } = await fixture(); t.after(close);
  const evidence = path.resolve('.scratch/agent-provider-layout-20261030');
  await fs.mkdir(evidence, { recursive: true });
  const calls: string[] = [];
  let next = 0;
  await page.route('**/api/v1/rpc', async route => {
    const request = route.request().postDataJSON(); calls.push(request.method);
    let data: unknown;
    if (request.method === 'nodes.list') data = [];
    else if (request.method === 'character_animations.catalogue') data = { packs: [], pack_versions: [], media: [], bindings: [] };
    else if (request.method === 'system.capabilities') data = { features: { agent_discovery_jobs: true, local_agent_discovery: true } };
    else if (request.method === 'agent_profiles.discovery.start') data = {
      scan_id: 'fixture-' + ++next, node_id: 'local', state: 'completed', cached: false, error: null,
      updated_at: new Date().toISOString(), report: { node_id: 'local', candidates: [],
        scan: { complete: true, phase: 'complete', truncated: false }, providers: [] },
    };
    else throw new Error('No model, test, load or mutation expected: ' + request.method);
    await route.fulfill({ json: { api_version: '1', request_id: request.request_id, ok: true, data } });
  });
  await page.goto(url + '?real');
  const trigger = page.getByRole('button', { name: 'Agent 类型', exact: true });
  await trigger.waitFor();
  await page.getByLabel('名称', { exact: true }).fill('工作搭档');
  await page.waitForTimeout(100);
  const count = calls.filter(method => method === 'agent_profiles.discovery.start').length;
  await trigger.click();
  await page.screenshot({ path: path.join(evidence, 'registration-open.png') });
  const search = page.getByRole('combobox', { name: '搜索 Agent' });
  await search.fill('ds'); await search.press('Enter');
  assert.match(await trigger.innerText(), /DeepSeek|Deepseek/);
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '工作搭档');
  await page.waitForTimeout(100);
  assert.equal(calls.filter(method => method === 'agent_profiles.discovery.start').length, count);
  await page.screenshot({ path: path.join(evidence, 'registration-selected.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(180);
  await trigger.click();
  await page.screenshot({ path: path.join(evidence, 'registration-dark.png') });
  await search.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  await page.screenshot({ path: path.join(evidence, 'registration-narrow.png') });
  assert.equal(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  assert.deepEqual(errors, []);
});
