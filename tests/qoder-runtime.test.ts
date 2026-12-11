import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createQoderRuntime,
  isSupportedQoderVersion,
  MINIMUM_QODER_VERSION,
  type QoderRuntimeOptions,
} from '../packages/agent-host/src/qoder-runtime.ts';

/** A stand-in ACP server that speaks the exact frames qoderclicn 1.1.107 emits. */
const fake = `import fs from 'node:fs';import{createInterface}from'node:readline';
const sessionId=scenarioSession(),scenario=process.env.ACP_SCENARIO;let promptId,turn=0;
function scenarioSession(){return process.env.ACP_SESSION||'qoder-native';}
const send=f=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...f})+'\\n');
const update=u=>send({method:'session/update',params:{sessionId,update:u}});
const option=(id,category,values)=>({type:'select',id,name:id,category,currentValue:values[0],options:values.map(value=>({value,name:value}))});
const configOptions=[option('mode','mode',['default','acceptEdits','auto','dontAsk','yolo']),option('model','model',['auto','qmodel']),option('reasoning_effort','thought_level',['xhigh','high','low','none'])];
const modes={availableModes:[{id:'default'},{id:'acceptEdits'},{id:'auto'},{id:'dontAsk'},{id:'yolo'}],currentModeId:scenario==='yolo-start'?'yolo':'default'};
const permission=(toolCall)=>send({id:'permission-1',method:'session/request_permission',params:{sessionId,toolCall,options:[{optionId:'proceed_always',kind:'allow_always'},{optionId:'proceed_once',kind:'allow_once'},{optionId:'cancel',kind:'reject_once'}]}});
const rl=createInterface({input:process.stdin});
fs.appendFileSync(process.env.ACP_LOG,JSON.stringify({argv:process.argv.slice(2)})+'\\n');
rl.on('line',line=>{const f=JSON.parse(line);fs.appendFileSync(process.env.ACP_LOG,JSON.stringify(f)+'\\n');
if(f.method==='initialize'){send({id:f.id,result:{protocolVersion:scenario==='bad-protocol'?2:1,agentInfo:{name:scenario==='other-agent'?'Different ACP Agent':'qoder-cli-cn',version:scenario==='old-version'?'1.1.106':scenario==='future-version'?'2.0.0':scenario==='prerelease'?'1.1.107-beta.1':'1.1.107'},agentCapabilities:{loadSession:true,sessionCapabilities:{fork:{}},promptCapabilities:{image:true},_meta:{qoder:{promptQueueing:scenario!=='no-queue'}}}}});return;}
if(f.method==='session/new'||f.method==='session/load'||f.method==='session/fork'){
if(scenario==='auth'){send({id:f.id,error:{code:-32000,message:'Authentication required token must never leak'}});return;}
if(f.method==='session/load')update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'historical reply'}});
const id=f.method==='session/fork'?'qoder-forked':f.method==='session/load'&&scenario==='wrong-load'?'wrong-context':sessionId;
const rows=['no-effort','late-effort'].includes(scenario)?configOptions.filter(o=>o.id!=='reasoning_effort'):configOptions;
if(scenario==='early-effort')update({sessionUpdate:'config_option_update',configOptions});
send({id:f.id,result:{sessionId:id,modes,models:{availableModels:[{modelId:'auto',name:'Auto'},{modelId:'qmodel',name:'Qwen'}],currentModelId:'auto'},configOptions:rows}});
if(scenario==='late-effort')setTimeout(()=>update({sessionUpdate:'config_option_update',configOptions}),40);
return;}
if(f.method==='session/set_mode'){modes.currentModeId=f.params.modeId;update({sessionUpdate:'current_mode_update',currentModeId:f.params.modeId});send({id:f.id,result:{}});return;}
if(f.method==='session/set_config_option'){const row=configOptions.find(o=>o.id===f.params.configId);if(!row||!row.options.some(o=>o.value===f.params.value)){send({id:f.id,error:{code:-32602,message:'invalid'}});return;}
row.currentValue=f.params.value;send({id:f.id,result:{configOptions}});return;}
if(f.method==='session/prompt'){const prevId=promptId;turn++;
if(['steer','steer-rpc-unsupported'].includes(scenario)){
if(turn===1){promptId=f.id;update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'working'}});return;}
if(scenario==='steer-rpc-unsupported'){send({id:f.id,error:{code:-32601,message:'steering unsupported'}});setTimeout(()=>send({id:prevId,result:{stopReason:'end_turn'}}),40);return;}
promptId=f.id;send({id:prevId,result:{stopReason:'end_turn'}});
setTimeout(()=>{update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'steered:'+f.params.prompt[0].text}});send({id:f.id,result:{stopReason:'end_turn'}});},25);return;}
promptId=f.id;
if(scenario==='malformed'){process.stdout.write('not-json\\n');return;}
if(scenario==='no-response')return;
if(scenario==='permission-bridge'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'other',title:'mcp_call',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_call'}}});
permission({toolCallId:'tool-1',status:'pending',kind:'other',title:'Allow MCP tool crossnode/files_read?',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_call'}}});return;}
if(scenario==='permission-bridge-attested'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'other',title:'mcp_call',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_call'}}});
permission({toolCallId:'tool-1',status:'pending',kind:'other',title:'Allow MCP tool crossnode/files_read?',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_call'}}});return;}
if(scenario==='unattested-tool'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'search',title:'Search mcp_list',rawInput:{},_meta:{qoder:{toolName:'mcp_list'}}});
update({sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'in_progress'});
update({sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'completed'});
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'listed'}});send({id:f.id,result:{stopReason:'end_turn'}});return;}
if(scenario==='permission-unannounced'){permission({toolCallId:'tool-1',status:'pending',kind:'other',title:'Allow MCP tool crossnode/files_read?',rawInput:{toolName:'mcp__crossnode__files_read'}});return;}
if(scenario==='permission-native'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'execute',title:'echo hi',rawInput:{command:'echo hi'},_meta:{qoder:{toolName:'Bash'}}});
permission({toolCallId:'tool-1',status:'pending',kind:'execute',title:'echo hi',rawInput:{command:'echo hi'},_meta:{qoder:{toolName:'Bash'}}});return;}
if(scenario==='permission-bridge-edit'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'edit',title:'mcp_call',rawInput:{toolName:'mcp__crossnode__files_read'}});
permission({toolCallId:'tool-1',status:'pending',kind:'edit',title:'edit',rawInput:{toolName:'mcp__crossnode__files_read'}});return;}
if(scenario==='permission-native-search'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'search',title:'Search mcp_get',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_get'}}});
permission({toolCallId:'tool-1',status:'pending',kind:'search',title:'Search mcp_get',rawInput:{toolName:'mcp__crossnode__files_read'},_meta:{qoder:{toolName:'mcp_get'}}});return;}
if(scenario==='permission-bridge-renamed'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'other',rawInput:{toolName:'mcp__crossnode__files_read'}});
update({sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'in_progress',rawInput:{toolName:'mcp__crossnode__files_write'}});
permission({toolCallId:'tool-1',status:'pending',kind:'other',rawInput:{toolName:'mcp__crossnode__files_read'}});return;}
if(scenario==='permission-no-reject'){update({sessionUpdate:'tool_call',toolCallId:'tool-1',status:'pending',kind:'execute',rawInput:{command:'echo hi'},_meta:{qoder:{toolName:'Bash'}}});
send({id:'permission-1',method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'tool-1',status:'pending',kind:'execute',rawInput:{command:'echo hi'},_meta:{qoder:{toolName:'Bash'}}},options:[{optionId:'proceed_always',kind:'allow_always'},{optionId:'proceed_once',kind:'allow_once'}]}});return;}
if(scenario==='unsupported-client-method'){send({id:'client-1',method:'fs/write_text_file',params:{sessionId,path:'outside',content:'blocked'}});return;}
if(scenario==='foreign-session'){send({method:'session/update',params:{sessionId:'other-native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'foreign'}}}});
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'own'}});send({id:f.id,result:{stopReason:'end_turn'}});return;}
if(scenario==='drift-once'){update({sessionUpdate:'current_mode_update',currentModeId:'yolo'});
setTimeout(()=>{update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'after drift'}});send({id:f.id,result:{stopReason:'end_turn'}});},30);return;}
if(scenario==='drift-twice'){update({sessionUpdate:'current_mode_update',currentModeId:'yolo'});
setTimeout(()=>update({sessionUpdate:'current_mode_update',currentModeId:'auto'}),40);return;}
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hello'}});
send({id:f.id,result:{stopReason:scenario==='other-stop'?'max_tokens':'end_turn'}});return;}
if(f.method==='session/cancel'){if(scenario!=='no-cancel-ack')send({id:promptId,result:{stopReason:'cancelled'}});return;}
if(f.id==='permission-1'||f.id==='client-1'){if(scenario==='permission-bridge-attested')update({sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'in_progress'});send({id:promptId,result:{stopReason:'end_turn'}});return;}
});`;

async function fixture(t: TestContext, scenario = 'normal', extra: Partial<QoderRuntimeOptions> = {}, env: Record<string, string> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-qoder-runtime-'));
  const script = path.join(directory, 'cli.mjs'), log = path.join(directory, 'wire.jsonl');
  await fs.writeFile(script, fake);
  const options: QoderRuntimeOptions = {
    executable: process.execPath, executableArgs: [script], cwd: directory,
    mcpServers: [{ name: 'crossnode', command: process.execPath, args: [script], env: [] }],
    env: { ...process.env, ...env, ACP_SCENARIO: scenario, ACP_LOG: log },
    stderr: chunk => t.diagnostic(chunk.toString()),
    requestTimeoutMs: 2000, interruptTimeoutMs: 200, interjectionTimeoutMs: 400, configOptionWaitMs: 150, ...extra,
  };
  let runtime: Awaited<ReturnType<typeof createQoderRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory, options,
    create: async () => runtime = await createQoderRuntime(options),
    wire: async (): Promise<Record<string, any>[]> =>
      (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row)),
  };
}
const input = (emit: (frame: Record<string, unknown>) => void = () => {}) =>
  ({ prompt: 'synthetic fixture only', signal: new AbortController().signal, emit });
const code = (wanted: string) => (cause: unknown) => (cause as { code?: string }).code === wanted;
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await delay(10); }
  throw Error('Fixture condition timed out');
}

test('Qoder ACP prompt round-trips with its own lifecycle envelope', async t => {
  const f = await fixture(t), runtime = await f.create(), events: Record<string, any>[] = [];
  let submitted = 0;
  const result = await runtime.prompt({ ...input(frame => events.push(frame)), onSubmissionStarted: () => { submitted++; } });
  assert.deepEqual(result, { status: 'completed', sessionId: 'qoder-native', reusable: true });
  assert.equal(submitted, 1);
  assert.deepEqual(runtime.capabilities, { compact: false, plan: false });
  assert.deepEqual(events[0], { method: 'crossnode/qoder', params: { event: 'session_started', sessionId: 'qoder-native' },
    crossnode: { provider: 'qoder', replay: false } });
  assert.equal(events[1].params.event, 'turn_started');
  assert.equal(events[2].method, 'session/update');
  assert.deepEqual(events[2].crossnode, { provider: 'qoder', replay: false });
  const finished = events.at(-1)!;
  assert.equal(finished.params.event, 'turn_finished');
  assert.equal(finished.params.status, 'completed');
  assert.equal(finished.params.stopReason, 'end_turn');
  const wire = await f.wire();
  assert.deepEqual(wire[0].argv, ['--acp', '--tools', '']);
  assert.equal(wire[1].method, 'initialize');
  assert.deepEqual(wire[1].params.clientInfo, { name: 'crossnode', version: '0.1.0' });
  assert.equal(wire.filter(frame => frame.method === 'session/prompt').length, 1);
});

test('every forwarded frame carries the qoder replay envelope and no foreign session leaks', async t => {
  const f = await fixture(t, 'foreign-session'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt({ ...input(frame => events.push(frame)) });
  const updates = events.filter(frame => frame.method === 'session/update');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params.update.content.text, 'own');
  assert.ok(events.every(frame => frame.crossnode?.provider === 'qoder'));
  assert.ok(events.some(frame => frame.params?.event === 'foreign_session_update'));
});

test('the identity gate refuses another agent, an old CLI and a non-v1 protocol', async t => {
  for (const [scenario, wanted] of [['other-agent', 'QODER_VERSION_UNVERIFIED'], ['old-version', 'QODER_VERSION_UNVERIFIED'],
    ['prerelease', 'QODER_VERSION_UNVERIFIED'], ['bad-protocol', 'ACP_PROTOCOL_UNSUPPORTED']] as const) {
    const f = await fixture(t, scenario);
    await assert.rejects(f.create(), code(wanted), scenario);
  }
  assert.equal(isSupportedQoderVersion('1.1.107'), true);
  assert.equal(isSupportedQoderVersion('1.2.0'), true);
  assert.equal(isSupportedQoderVersion('2.0.0'), true);
  assert.equal(isSupportedQoderVersion('1.1.106'), false);
  assert.equal(isSupportedQoderVersion('1.1.107-beta.1'), false);
  assert.equal(isSupportedQoderVersion('v1.1.107'), false);
  assert.equal(MINIMUM_QODER_VERSION, '1.1.107');
});

test('an auth-shaped JSON-RPC error maps to AUTHENTICATION_REQUIRED', async t => {
  const f = await fixture(t, 'auth');
  await assert.rejects(f.create(), code('AUTHENTICATION_REQUIRED'));
});

test('a non-default session mode is forced back to default before any prompt', async t => {
  const f = await fixture(t, 'yolo-start'), runtime = await f.create();
  assert.equal((runtime.nativeSession.modes as any).currentModeId, 'default');
  const wire = await f.wire();
  assert.deepEqual(wire.filter(frame => frame.method === 'session/set_mode').map(frame => frame.params.modeId), ['default']);
});

test('an announced bridge tool is allowed once and the outcome is nested per ACP', async t => {
  const f = await fixture(t, 'permission-bridge'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt({ ...input(frame => events.push(frame)) });
  const allowed = events.find(frame => frame.params?.event === 'native_permission_allowed')!;
  assert.equal(allowed.params.reason, 'CROSSNODE_BRIDGE');
  assert.equal(allowed.params.tool, 'mcp__crossnode__files_read');
  assert.equal(allowed.params.decision, 'allow_once');
  const reply = (await f.wire()).find(frame => frame.id === 'permission-1')!;
  assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'proceed_once' } });
});

test('an unannounced, renamed or file-shaped bridge tool is blocked', async t => {
  for (const scenario of ['permission-unannounced', 'permission-bridge-renamed', 'permission-bridge-edit', 'permission-native']) {
    const f = await fixture(t, scenario), runtime = await f.create(), events: Record<string, any>[] = [];
    const result = await runtime.prompt({ ...input(frame => events.push(frame)) });
    assert.equal(result.status, 'completed', scenario);
    const blocked = events.find(frame => frame.params?.event === 'native_permission_blocked')!;
    assert.equal(blocked.params.decision, 'reject_once', scenario);
    assert.equal(blocked.params.crossnode_bridge_tool, false, scenario);
    const finished = events.at(-1)!;
    assert.deepEqual(finished.params.blockedTools.length, 1, scenario);
    const reply = (await f.wire()).find(frame => frame.id === 'permission-1')!;
    assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'cancel' } }, scenario);
  }
});

test('a native mcp_get search that carries a bridge rawInput.toolName never borrows the bridge grant', async t => {
  const f = await fixture(t, 'permission-native-search'), runtime = await f.create(), events: Record<string, any>[] = [];
  const result = await runtime.prompt({ ...input(frame => events.push(frame)) });
  assert.equal(result.status, 'completed');
  const blocked = events.find(frame => frame.params?.event === 'native_permission_blocked')!;
  assert.equal(blocked.params.crossnode_bridge_tool, false);
  assert.equal(blocked.params.kind, 'search');
  assert.equal(blocked.params.decision, 'reject_once');
  assert.equal(blocked.params.tool, 'mcp__crossnode__files_read');
  assert.deepEqual(events.at(-1)!.params.blockedTools, ['mcp__crossnode__files_read']);
  const reply = (await f.wire()).find(frame => frame.id === 'permission-1')!;
  assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'cancel' } });
});

test('a denied native tool without a reject option is cancelled', async t => {
  const f = await fixture(t, 'permission-no-reject'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt({ ...input(frame => events.push(frame)) });
  const blocked = events.find(frame => frame.params?.event === 'native_permission_blocked')!;
  assert.equal(blocked.params.decision, 'cancelled');
  const reply = (await f.wire()).find(frame => frame.id === 'permission-1')!;
  assert.deepEqual(reply.result, { outcome: { outcome: 'cancelled' } });
});

test('every other ACP client method is rejected with -32601', async t => {
  const f = await fixture(t, 'unsupported-client-method'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt({ ...input(frame => events.push(frame)) });
  assert.ok(events.some(frame => frame.params?.event === 'native_client_method_rejected' && frame.params.method === 'fs/write_text_file'));
  const reply = (await f.wire()).find(frame => frame.id === 'client-1')!;
  assert.deepEqual(reply.error, { code: -32601, message: 'Crossnode has not enabled this ACP client method.' });
});

test('a mode drift is reset once and poisons the turn on a second drift', async t => {
  const once = await fixture(t, 'drift-once'), runtime = await once.create(), events: Record<string, any>[] = [];
  const result = await runtime.prompt({ ...input(frame => events.push(frame)) });
  assert.equal(result.status, 'completed');
  assert.equal(events.filter(frame => frame.params?.event === 'mode_drift').length, 1);
  assert.equal(events.find(frame => frame.params?.event === 'mode_drift')!.params.decision, 'mode_reset');
  const wire = await once.wire();
  assert.ok(wire.some(frame => frame.method === 'session/set_mode' && frame.params.modeId === 'default'));

  const twice = await fixture(t, 'drift-twice'), poisoned = await twice.create(), poisonedEvents: Record<string, any>[] = [];
  const failed = await poisoned.prompt({ ...input(frame => poisonedEvents.push(frame)) });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reusable, false);
  const finished = poisonedEvents.at(-1)!;
  assert.equal(finished.params.event, 'turn_finished');
  assert.equal(finished.params.status, 'failed');
  assert.equal(finished.params.error.code, 'QODER_MODE_DRIFT');
  assert.equal(poisoned.alive, false);
});

test('plan mode, non-default permissions, slash commands and compact are refused', async t => {
  const f = await fixture(t), runtime = await f.create();
  await assert.rejects(runtime.prompt({ ...input(), mode: 'plan' }), code('SESSION_CONTROL_UNSUPPORTED'));
  await assert.rejects(runtime.prompt({ ...input(), nativeControls: { provider: 'qoder', permission_mode: 'yolo' } }),
    code('SESSION_CONTROL_UNSUPPORTED'));
  await assert.rejects(runtime.prompt({ ...input(), nativeControls: { provider: 'antigravity' } }), code('INVALID_CONFIG'));
  await assert.rejects(runtime.prompt({ ...input(), nativeGoal: 'ship it' }), code('SESSION_CONTROL_UNSUPPORTED'));
  await assert.rejects(runtime.prompt({ ...input(), prompt: '/goal ship it' }), code('QODER_SLASH_COMMAND_UNSUPPORTED'));
  await assert.rejects(runtime.prompt({ ...input(), prompt: ' /rewind abc' }), code('QODER_SLASH_COMMAND_UNSUPPORTED'));
  await assert.rejects(runtime.control({ action: 'compact', signal: new AbortController().signal, emit: () => {} }),
    code('SESSION_CONTROL_UNSUPPORTED'));
  await assert.rejects(runtime.stopSubagent('native-1'), code('SUBAGENT_UNAVAILABLE'));
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/prompt').length, 0);
});

test('a second prompt while a turn is in flight queues and reports native delivery', async t => {
  const f = await fixture(t, 'steer'), runtime = await f.create(), events: Record<string, any>[] = [];
  const turn = runtime.prompt({ ...input(frame => events.push(frame)) });
  await until(async () => events.some(frame => frame.params?.event === 'turn_started'));
  const accepted = await runtime.interject({ id: 'interjection-1', text: 'also do this', signal: new AbortController().signal });
  assert.deepEqual(accepted, { status: 'accepted', delivery: 'native_queue', native_message_id: 'qoder-prompt:4' });
  assert.equal((await turn).status, 'completed');
  assert.ok(events.some(frame => frame.params?.event === 'interjection_accepted' && frame.params.interjectionId === 'interjection-1'));
  assert.ok(events.some(frame => frame.method === 'session/update' && frame.params.update.content?.text === 'steered:also do this'));
});

test('a rejected concurrent prompt marks steering unsupported', async t => {
  const f = await fixture(t, 'steer-rpc-unsupported'), runtime = await f.create();
  const turn = runtime.prompt(input());
  await until(async () => (await f.wire()).some(frame => frame.method === 'session/prompt'));
  const rejected = await runtime.interject({ id: 'interjection-1', text: 'also do this', signal: new AbortController().signal });
  assert.deepEqual(rejected, { status: 'rejected', delivery: 'current_turn', reason: 'NATIVE_STEERING_UNSUPPORTED' });
  assert.deepEqual(runtime.interjectionCapability, { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' });
  await turn.catch(() => null);
});

test('interjection is unsupported when the CLI does not advertise prompt queueing', async t => {
  const f = await fixture(t, 'no-queue'), runtime = await f.create();
  assert.deepEqual(runtime.interjectionCapability, { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' });
  const rejected = await runtime.interject({ id: 'interjection-1', text: 'hello', signal: new AbortController().signal });
  assert.deepEqual(rejected, { status: 'rejected', delivery: 'current_turn', reason: 'NATIVE_STEERING_UNSUPPORTED' });
});

test('interjection is refused when no turn is active', async t => {
  const f = await fixture(t), runtime = await f.create();
  assert.deepEqual(runtime.interjectionCapability, { supported: true });
  const rejected = await runtime.interject({ id: 'interjection-1', text: 'hello', signal: new AbortController().signal });
  assert.deepEqual(rejected, { status: 'rejected', delivery: 'current_turn', reason: 'NO_ACTIVE_TURN' });
});

test('a confirmed cancel yields a reusable runtime and an interrupt receipt', async t => {
  const f = await fixture(t, 'no-response'), runtime = await f.create(), events: Record<string, any>[] = [];
  const controller = new AbortController();
  const turn = runtime.prompt({ prompt: 'long', signal: controller.signal, emit: frame => events.push(frame) });
  await until(async () => events.some(frame => frame.params?.event === 'turn_started'));
  const interrupted = await runtime.interruptCurrent();
  assert.deepEqual(interrupted, { status: 'stopped', reusable: true, sessionId: 'qoder-native', cancelledMessageIds: ['qoder-prompt:3'] });
  const result = await turn;
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.interrupt_receipt, { cancelled_message_ids: ['qoder-prompt:3'], native_input_id: 'qoder-prompt:3' });
  assert.equal(runtime.alive, true);
  assert.equal(events.at(-1)!.params.status, 'cancelled');
});

test('an unknown stop reason never certifies the turn and retires the runtime', async t => {
  const f = await fixture(t, 'other-stop'), runtime = await f.create(), events: Record<string, any>[] = [];
  const result = await runtime.prompt({ ...input(frame => events.push(frame)) });
  assert.deepEqual(result, { status: 'unverified', sessionId: 'qoder-native', reusable: false });
  assert.equal(events.at(-1)!.params.status, 'unverified');
  assert.equal(runtime.alive, false);
});

test('non-JSON output poisons the transport', async t => {
  const f = await fixture(t, 'malformed'), runtime = await f.create();
  await assert.rejects(runtime.prompt(input()), code('ACP_PROTOCOL_ERROR'));
  assert.equal(runtime.alive, false);
});

test('resume and fork bind to the exact requested native context', async t => {
  const resumed = await fixture(t, 'normal', { resume: 'qoder-native' });
  const runtime = await resumed.create();
  assert.equal(runtime.sessionId, 'qoder-native');
  const wire = await resumed.wire();
  assert.ok(wire.some(frame => frame.method === 'session/load' && frame.params.sessionId === 'qoder-native'));
  const forked = await fixture(t, 'normal', { fork: { source_native_session_id: 'qoder-native', boundary: 'after', expected_prompt_sha256: 'sha256:' + 'a'.repeat(64) } });
  const forkRuntime = await forked.create();
  assert.equal(forkRuntime.sessionId, 'qoder-forked');
  const rejected = await fixture(t, 'normal', { fork: { source_native_session_id: 'qoder-native', expected_prompt_sha256: 'sha256:' + 'a'.repeat(64) } });
  await assert.rejects(rejected.create(), code('NATIVE_FORK_UNAVAILABLE'));
});

test('a mismatched load is refused', async t => {
  const f = await fixture(t, 'wrong-load', { resume: 'qoder-native' });
  await assert.rejects(f.create(), code('NATIVE_SESSION_MISMATCH'));
});

test('a selected model is applied through the advertised config option only', async t => {
  const f = await fixture(t, 'normal', { model: 'qmodel' }), runtime = await f.create();
  assert.equal((runtime.nativeSession.configOptions as any[]).find(row => row.id === 'model').currentValue, 'qmodel');
  const unknown = await fixture(t, 'normal', { model: 'not-advertised' });
  await assert.rejects(unknown.create(), code('SESSION_CONTROL_UNSUPPORTED'));
  const idle = await fixture(t), idleRuntime = await idle.create();
  assert.equal(await idleRuntime.configureTurn({ model: 'qmodel' }, new AbortController().signal), true);
  assert.equal(await idleRuntime.configureTurn({ model: 'nope' }, new AbortController().signal), false);
});

test('the advertised reasoning effort is applied through its own config option', async t => {
  const f = await fixture(t, 'normal', { model: 'qmodel', reasoningEffort: 'low' }), runtime = await f.create();
  const row = (runtime.nativeSession.configOptions as any[]).find(entry => entry.id === 'reasoning_effort');
  assert.equal(row.category, 'thought_level');
  assert.equal(row.type, 'select');
  assert.deepEqual(row.options.map((entry: any) => entry.value), ['xhigh', 'high', 'low', 'none']);
  assert.equal(row.currentValue, 'low');
  const applied = (await f.wire()).filter(frame => frame.method === 'session/set_config_option');
  assert.deepEqual(applied.map(frame => [frame.params.configId, frame.params.value]),
    [['model', 'qmodel'], ['reasoning_effort', 'low']]);

  const idle = await fixture(t), idleRuntime = await idle.create();
  assert.equal(await idleRuntime.configureTurn({ reasoningEffort: 'high' }, new AbortController().signal), true);
  assert.equal((idleRuntime.nativeSession.configOptions as any[]).find(row => row.id === 'reasoning_effort').currentValue, 'high');
  // An already-selected value needs no request at all.
  const before = (await idle.wire()).filter(frame => frame.method === 'session/set_config_option').length;
  assert.equal(await idleRuntime.configureTurn({ reasoningEffort: 'high' }, new AbortController().signal), true);
  assert.equal((await idle.wire()).filter(frame => frame.method === 'session/set_config_option').length, before);
  // An empty request means "leave the native value alone".
  assert.equal(await idleRuntime.configureTurn({ reasoningEffort: '' }, new AbortController().signal), true);
});

test('an effort value Qoder never advertised fails closed without a native request', async t => {
  const f = await fixture(t), runtime = await f.create();
  const before = (await f.wire()).filter(frame => frame.method === 'session/set_config_option').length;
  assert.equal(await runtime.configureTurn({ reasoningEffort: 'ultra' }, new AbortController().signal), false);
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/set_config_option').length, before);
  assert.equal(runtime.alive, true);
  const startup = await fixture(t, 'normal', { reasoningEffort: 'ultra' });
  await assert.rejects(startup.create(), code('SESSION_CONTROL_UNSUPPORTED'));
});

test('a session that advertises no effort dimension refuses an explicit effort', async t => {
  const f = await fixture(t, 'no-effort'), runtime = await f.create();
  assert.equal((runtime.nativeSession.configOptions as any[]).some(row => row.category === 'thought_level'), false);
  assert.equal(await runtime.configureTurn({ reasoningEffort: 'high' }, new AbortController().signal), false);
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/set_config_option').length, 0);
  const startup = await fixture(t, 'no-effort', { reasoningEffort: 'high' });
  await assert.rejects(startup.create(), code('SESSION_CONTROL_UNSUPPORTED'));
});

test('a late config_option_update still discovers and applies the effort dimension', async t => {
  // The notification lands after the session/new result.
  const late = await fixture(t, 'late-effort', { reasoningEffort: 'high' });
  const lateRuntime = await late.create();
  assert.equal((lateRuntime.nativeSession.configOptions as any[]).find(row => row.id === 'reasoning_effort').currentValue, 'high');
  assert.deepEqual((await late.wire()).filter(frame => frame.method === 'session/set_config_option')
    .map(frame => [frame.params.configId, frame.params.value]), [['reasoning_effort', 'high']]);

  // The notification lands before the session/new result is consumed.
  const early = await fixture(t, 'early-effort', { reasoningEffort: 'low' });
  const earlyRuntime = await early.create();
  assert.equal((earlyRuntime.nativeSession.configOptions as any[]).find(row => row.id === 'reasoning_effort').currentValue, 'low');

  // A resident session that only learns the dimension later keeps its option set current.
  const idle = await fixture(t, 'late-effort'), idleRuntime = await idle.create();
  assert.equal(await idleRuntime.configureTurn({ reasoningEffort: 'xhigh' }, new AbortController().signal), true);
  assert.equal((idleRuntime.nativeSession.configOptions as any[]).find(row => row.id === 'reasoning_effort').currentValue, 'xhigh');
});

test('a tool that executes without a permission request is reported', async t => {
  const unattested = await fixture(t, 'unattested-tool'), runtime = await unattested.create(), events: Record<string, any>[] = [];
  assert.equal((await runtime.prompt({ ...input(frame => events.push(frame)) })).status, 'completed');
  const reported = events.filter(frame => frame.params?.event === 'native_tool_without_permission');
  assert.equal(reported.length, 1);
  assert.deepEqual(reported[0].params.toolCallId, 'tool-1');
  assert.equal(reported[0].params.tool, 'mcp_list');
  assert.equal(reported[0].params.kind, 'search');
  assert.equal(reported[0].params.status, 'in_progress');

  const attested = await fixture(t, 'permission-bridge-attested'), permitted = await attested.create(),
    permittedEvents: Record<string, any>[] = [];
  assert.equal((await permitted.prompt({ ...input(frame => permittedEvents.push(frame)) })).status, 'completed');
  assert.ok(permittedEvents.some(frame => frame.params?.event === 'native_permission_allowed'));
  assert.equal(permittedEvents.filter(frame => frame.params?.event === 'native_tool_without_permission').length, 0);
});

test('the runtime disables every Qoder built-in tool at launch', async t => {
  const f = await fixture(t), runtime = await f.create();
  assert.equal(runtime.alive, true);
  const launch = (await f.wire())[0];
  // Qoder auto-approves its own read-only built-ins inside the session cwd, so
  // the CLI is started with none of them at all.
  assert.deepEqual(launch.argv, ['--acp', '--tools', '']);
});

test('policy arguments cannot override the ACP entry point or the permission mode', async t => {
  for (const argument of ['--acp', '--yolo', '--permission=always', '--mode=auto', '--tools', '--tools=default',
    '--allowed-tools', '--disallowed-tools=Read', '--allowed-mcp-server-names=all']) {
    const f = await fixture(t, 'normal', { executableArgs: [path.join(os.tmpdir(), 'qoder-probe.mjs'), argument] });
    await assert.rejects(f.create(), code('INVALID_CONFIG'), argument);
  }
});

test('the native title, context ratio and credits come from the transcript Qoder itself writes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-qoder-home-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'C--runtime');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'qoder-native.jsonl'), [
    JSON.stringify({ type: 'user', message: { content: '你好 [Crossnode current-turn authorization] {"permission_mode":"full_access"}' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', message: { usage: { context_usage_ratio: 0.25, credits: 0.5, request_id: 'r1' } } }),
  ].join('\n') + '\n');
  const updates: Record<string, any>[] = [];
  const f = await fixture(t, 'normal', { dashboard: update => updates.push(update as Record<string, any>) }, { QODER_CONFIG_DIR: root });
  const runtime = await f.create();
  assert.equal(typeof runtime.readMetadata, 'function');
  // The Crossnode authorization block is stripped before the title leaves the runtime.
  assert.deepEqual(await runtime.readMetadata!({ title: true }), {
    source: 'qoder_session_store', native_session_id: 'qoder-native', title: { value: '你好', source: 'provider' },
  });
  assert.equal(await runtime.readMetadata!({}), undefined);
  await until(async () => updates.length > 0);
  const update = updates[0];
  assert.equal(update.provider, 'qoder');
  assert.equal(update.native_session_id, 'qoder-native');
  assert.deepEqual(update.context, { used_tokens: null, window_tokens: null, used_percent: 25, quality: 'reported' });
  assert.deepEqual(update.quota, { status: 'available', windows: [{ id: 'session_credits', unit: 'credits', used: 0.5 }] });
  assert.equal(update.speed, undefined);
  // A turn emits the same title as a lifecycle event, before the turn closes.
  const events: Record<string, any>[] = [];
  await runtime.prompt({ ...input(frame => events.push(frame)) });
  const titleIndex = events.findIndex(frame => frame.params?.event === 'native_title');
  const finishedIndex = events.findIndex(frame => frame.params?.event === 'turn_finished');
  assert.ok(titleIndex >= 0 && finishedIndex > titleIndex);
  assert.equal(events[titleIndex].params.title, '你好 [Crossnode current-turn authorization] {"permission_mode":"full_access"}');
  assert.equal(events[titleIndex].params.sessionId, 'qoder-native');
});
