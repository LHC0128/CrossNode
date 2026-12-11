import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { readQoderModelCatalog } from '../packages/agent-host/src/qoder-model-catalog.ts';
import {
  modelCatalogSchema,
  readLocalModelCatalog,
  type CatalogProfile,
} from '../packages/agent-host/src/model-catalog.ts';

/**
 * A stand-in ACP server that speaks the exact frames qoderclicn 1.1.110 emits
 * for a cold read: `initialize`, `session/new` and the per-model
 * `session/set_config_option` that reveals each model's own effort dimension.
 */
const fake = `import fs from 'node:fs';import{createInterface}from'node:readline';
const scenario=process.env.ACP_SCENARIO,sessionId='qoder-catalog-probe';
const send=f=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...f})+'\\n');
const option=(id,category,currentValue,values)=>({type:'select',id,name:id,category,currentValue,options:values.map(([value,name])=>({value,name}))});
const MODELS=[['auto','Auto'],['qmodel','Qwen4-Max'],['fast','Fast']];
const EFFORTS={auto:[],qmodel:[['xhigh','Extra High'],['high','High'],['low','Low'],['none','None']],fast:[['low','Low'],['none','None']]};
// The real CLI persists the selected model, so a second session starts where the first left off.
const statePath=process.cwd()+'/.qoder-model-state';
let current=fs.existsSync(statePath)?fs.readFileSync(statePath,'utf8').trim():'qmodel';
const initial='qmodel';
const options=()=>{const rows=[option('mode','mode','default',[['default','Default']]),option('model','model',current,MODELS)];const efforts=EFFORTS[current];if(efforts.length)rows.push(option('reasoning_effort','thought_level',efforts[0][0],efforts));return rows;};
const modes={availableModes:[{id:'default'},{id:'acceptEdits'}],currentModeId:'default'};
const rl=createInterface({input:process.stdin});
fs.appendFileSync(process.env.ACP_LOG,JSON.stringify({launch:true,argv:process.argv.slice(2),cwd:process.cwd()})+'\\n');
rl.on('line',line=>{const f=JSON.parse(line);fs.appendFileSync(process.env.ACP_LOG,JSON.stringify(f)+'\\n');
if(f.method==='initialize'){send({id:f.id,result:{protocolVersion:1,agentInfo:{name:'qoder-cli-cn',version:scenario==='old-version'?'1.1.106':'1.1.110'},agentCapabilities:{loadSession:true,sessionCapabilities:{fork:{}},promptCapabilities:{image:true},_meta:{qoder:{promptQueueing:true}}}}});return;}
if(f.method==='session/new'){if(scenario==='hang')return;
if(scenario==='auth'){send({id:f.id,error:{code:-32000,message:'Authentication required'}});return;}
send({id:f.id,result:{sessionId,modes,models:{availableModels:MODELS.map(([modelId,name])=>({modelId,name})),currentModelId:current},configOptions:options()}});return;}
if(f.method==='session/set_mode'){send({id:f.id,result:{}});return;}
if(f.method==='session/set_config_option'){
const value=f.params&&f.params.value;
if(f.params.configId!=='model'||!MODELS.some(([id])=>id===value)){send({id:f.id,error:{code:-32602,message:'invalid'}});return;}
if(scenario==='restore-fails'&&value===initial){send({id:f.id,error:{code:-32000,message:'cannot restore'}});return;}
if(scenario==='probe-fails'&&value==='fast'){send({id:f.id,error:{code:-32602,message:'rejected'}});return;}
current=value;fs.writeFileSync(statePath,current);send({id:f.id,result:{configOptions:options()}});return;}
if(f.method==='session/cancel')return;
send({id:f.id,error:{code:-32601,message:'unexpected '+f.method}});});`;

const ENV_KEYS = ['ACP_SCENARIO', 'ACP_LOG', 'QODER_CONFIG_DIR'] as const;

async function fixture(t: TestContext, scenario: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-qoder-catalog-'));
  const script = path.join(directory, 'cli.mjs');
  const log = path.join(directory, 'wire.jsonl');
  await fs.writeFile(script, fake);
  const previous = new Map(ENV_KEYS.map(key => [key, process.env[key]] as const));
  process.env.ACP_SCENARIO = scenario;
  process.env.ACP_LOG = log;
  // The runtime reads Qoder's own transcript store; keep it inside this fixture.
  process.env.QODER_CONFIG_DIR = path.join(directory, 'qoder-home');
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  const profile: CatalogProfile = {
    provider: 'qoder',
    node_id: 'local',
    executable: process.execPath,
    executable_args: [script],
    web_search: 'disabled',
    environment_keys: [...ENV_KEYS],
  };
  const wire = async (): Promise<Record<string, any>[]> =>
    (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row));
  return { profile, wire, directory };
}

test('a cold Qoder read projects each model with its own effort list and never prompts', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readLocalModelCatalog(f.profile, 10000);
  assert.equal(catalog.reason, null);
  assert.equal(catalog.source, 'agent');
  assert.equal(catalog.model_called, false);
  assert.equal(modelCatalogSchema.safeParse(catalog).success, true);
  assert.deepEqual(catalog.models.map(model => model.id), ['auto', 'qmodel', 'fast']);
  assert.deepEqual(catalog.models.map(model => model.name), ['Auto', 'Qwen4-Max', 'Fast']);
  // The session's current model is the only default the picker may mark.
  assert.deepEqual(catalog.models.map(model => model.is_default), [false, true, false]);
  assert.equal(catalog.current_model, 'qmodel');
  // The effort dimension is per model: `auto` advertises none, `fast` only two.
  // Each list is ordered low to high, whatever order the CLI advertised.
  assert.deepEqual(catalog.models.map(model => model.reasoning_efforts.map(effort => effort.id)),
    [[], ['none', 'low', 'high', 'xhigh'], ['none', 'low']]);
  assert.deepEqual(catalog.models.map(model => model.default_reasoning_effort), [null, 'xhigh', 'low']);
  assert.equal(catalog.current_reasoning_effort, 'xhigh');
  const wire = await f.wire();
  // The runtime is the only launcher, so the CLI never opens an interactive TUI.
  assert.deepEqual(wire[0].argv, ['--acp', '--tools', '']);
  // Every non-current model is switched to once, then the CLI's own preference is put back.
  assert.deepEqual(wire.filter(row => row.method === 'session/set_config_option').map(row => row.params.value),
    ['auto', 'fast', 'qmodel']);
  assert.ok(!wire.some(row => row.method === 'session/prompt'));
  // The owned temporary session directory is removed before the read resolves.
  assert.equal(await fs.stat(wire[0].cwd).then(() => true, () => false), false);
});

test('a model whose switch is rejected keeps the session-wide effort list', async t => {
  const f = await fixture(t, 'probe-fails');
  const catalog = await readQoderModelCatalog(f.profile, 10000);
  assert.equal(catalog.reason, null);
  assert.deepEqual(catalog.models.map(model => model.reasoning_efforts.map(effort => effort.id)),
    [[], ['none', 'low', 'high', 'xhigh'], ['none', 'low', 'high', 'xhigh']]);
  const wire = await f.wire();
  // The preference is still restored after the failed probe.
  assert.deepEqual(wire.filter(row => row.method === 'session/set_config_option').map(row => row.params.value),
    ['auto', 'fast', 'qmodel']);
});

test('an exhausted probe budget switches no model at all', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readQoderModelCatalog(f.profile, 10000, undefined, { effortProbeBudgetMs: 0 });
  assert.equal(catalog.reason, null);
  const wire = await f.wire();
  assert.ok(!wire.some(row => row.method === 'session/set_config_option'));
  assert.deepEqual(catalog.models.map(model => model.reasoning_efforts.map(effort => effort.id)),
    [['none', 'low', 'high', 'xhigh'], ['none', 'low', 'high', 'xhigh'], ['none', 'low', 'high', 'xhigh']]);
});

test('a read that cannot restore the CLI model preference reports it instead of moving the default', async t => {
  const f = await fixture(t, 'restore-fails');
  const catalog = await readQoderModelCatalog(f.profile, 10000);
  assert.equal(catalog.reason, 'MODEL_CATALOG_STATE_CHANGED');
  assert.equal(catalog.source, 'unavailable');
  assert.deepEqual(catalog.models, []);
  const wire = await f.wire();
  // The probe session and a fresh fallback session both tried to put it back.
  assert.ok(wire.filter(row => row.method === 'session/set_config_option' && row.params.value === 'qmodel').length >= 2);
});

test('an unverified Qoder CLI build is refused', async t => {
  const f = await fixture(t, 'old-version');
  const catalog = await readQoderModelCatalog(f.profile, 10000);
  assert.equal(catalog.reason, 'QODER_VERSION_UNVERIFIED');
  assert.equal(catalog.source, 'unavailable');
  assert.deepEqual(catalog.models, []);
});

test('a profile without an executable fails closed before launching anything', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readQoderModelCatalog({ ...f.profile, executable: undefined });
  assert.equal(catalog.reason, 'EXECUTABLE_REQUIRED');
  assert.equal(catalog.source, 'unavailable');
  assert.deepEqual(catalog.models, []);
  assert.deepEqual(await f.wire(), []);
});

test('a native configuration reference is refused before launching anything', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readQoderModelCatalog({
    ...f.profile,
    native_config: { kind: 'claude', config_dir: path.join(f.directory, 'claude') },
  });
  assert.equal(catalog.reason, 'NATIVE_CONFIG_INVALID');
  assert.deepEqual(await f.wire(), []);
});

test('a Qoder CLI that cannot be spawned reports EXECUTABLE_UNAVAILABLE', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readQoderModelCatalog({
    ...f.profile,
    executable: path.join(f.directory, 'missing-qoderclicn.exe'),
  }, 10000);
  assert.equal(catalog.reason, 'EXECUTABLE_UNAVAILABLE');
  assert.deepEqual(catalog.models, []);
});

test('an auth-shaped ACP error is reported without leaking the native message', async t => {
  const f = await fixture(t, 'auth');
  const catalog = await readQoderModelCatalog(f.profile, 10000);
  assert.equal(catalog.reason, 'AUTHENTICATION_REQUIRED');
  assert.deepEqual(catalog.models, []);
  assert.equal(JSON.stringify(catalog).includes('Authentication required'), false);
});

test('a session that never answers is bounded by the read timeout', async t => {
  const f = await fixture(t, 'hang');
  const started = Date.now();
  const catalog = await readQoderModelCatalog(f.profile, 400);
  assert.equal(catalog.reason, 'MODEL_CATALOG_TIMEOUT');
  assert.deepEqual(catalog.models, []);
  assert.ok(Date.now() - started < 5000, 'the read ends on its own deadline');
});

test('a cancelled read reports CANCELLED', async t => {
  const f = await fixture(t, 'hang');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const catalog = await readQoderModelCatalog(f.profile, 10000, controller.signal);
  assert.equal(catalog.reason, 'CANCELLED');
  assert.deepEqual(catalog.models, []);
});

test('an already cancelled read never launches the CLI', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readQoderModelCatalog(f.profile, 10000, AbortSignal.abort());
  assert.equal(catalog.reason, 'CANCELLED');
  assert.deepEqual(await f.wire(), []);
});
