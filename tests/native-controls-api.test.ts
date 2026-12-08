import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createFixture} from '../scripts/fixture.ts';
import {Host} from '../packages/p0-host/src/host.ts';
import {Backend} from '../packages/coordinator/src/backend.ts';
import {defaultNativeControls,resolveNativeControls,agentControlCapabilities,nativeBridgePermission,nativeRequiresFullAccess} from '../packages/agent-host/src/native-controls.ts';
import {nativePermissionPatch,restrictNativeControlCapabilities,selectedNativePermission,type NativeControlCapabilities} from '../packages/workbench/src/lib-native-controls.ts';
import {PROTOCOL_VERSION} from '../packages/contracts/src/index.ts';

async function setup(t:any) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-native-api-'));
  const fixture=await createFixture(path.join(root,'fixture'));
  const host=await Host.open(fixture.config);await host.listen();
  const backend=new Backend(host,{connectionServiceDirectory:path.join(root,'service')});
  backend.teamService.scheduler.ports.availableSlots=()=>0;
  backend.teamService.scheduler.tick=async()=>{};
  t.after(async()=>{await backend.close();await host.close();const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert.ok(path.basename(resolved).startsWith('crossnode-native-api-'));await fs.rm(resolved,{recursive:true});});
  const call=async(method:string,params:Record<string,unknown>)=>(await backend.invoke({api_version:'1',request_id:randomUUID(),method,params}) as any).data;
  const entry=path.join(root,'never-launch.mjs');await fs.writeFile(entry,'throw new Error("No model should launch");');
  await call('agent_profiles.create',{id:'agent',name:'Test Agent',provider:'claude',node_id:'local',executable:process.execPath,executable_args:[entry],web_search:'disabled'});
  return {fixture,host,backend,call};
}

test('native catalog preserves agent dimensions and rejects foreign or invalid controls',()=>{
  assert.deepEqual(agentControlCapabilities('claude').permissions.map(p=>p.controls.permission_mode),['auto','default','acceptEdits','plan','bypassPermissions','dontAsk']);
  assert.throws(()=>resolveNativeControls('claude',{permission_mode:'crossnode_read_only'}),{code:'NATIVE_PERMISSION_SELECTION_REQUIRED'});
  assert.equal(agentControlCapabilities('claude').functions.goal.implementation,'native');
  assert.equal(agentControlCapabilities('dsh').functions.plan.implementation,'crossnode');
  const options=agentControlCapabilities('dsh').permissions;
  assert.equal(new Set(options.map(o=>JSON.stringify(o.controls))).size,options.length);
  assert.throws(()=>resolveNativeControls('claude',defaultNativeControls('codex')),{code:'INVALID_CONFIG'});
  assert.throws(()=>resolveNativeControls('dsh',{sandbox_mode:'workspace-write',approval_policy:'auto'}),{code:'INVALID_CONFIG'});
});

test('Qoder keeps one Crossnode-managed native mode and offers the Crossnode grant scopes',()=>{
  // The backend capability payload must satisfy the workbench presentation contract.
  const caps:NativeControlCapabilities=agentControlCapabilities('qoder');
  assert.equal(caps.provider,'qoder');
  assert.deepEqual(caps.permissions.map(option=>option.id),['read_only','default','full_access']);
  assert.deepEqual(caps.permissions.map(option=>option.controls),[
    {provider:'qoder',permission_mode:'default'},
    {provider:'qoder',permission_mode:'default'},
    {provider:'qoder',permission_mode:'default'},
  ]);
  assert.deepEqual(caps.permissions.map(option=>option.legacy_mode),['read_only','ask','full_access']);
  assert.deepEqual(caps.default_controls,{provider:'qoder',permission_mode:'default'});
  assert.equal(caps.default_permission_id,null);
  assert.equal(caps.functions.plan.supported,false);
  assert.equal(caps.functions.compact.supported,false);
  assert.equal(caps.claude_modes,undefined);
  assert.equal(caps.codex_modes,undefined);
  assert.equal(caps.slash_commands,undefined);
  assert.equal('native_axes' in caps,false);
  assert.equal(agentControlCapabilities('qoder',undefined,undefined,'full_access').default_permission_id,'full_access');
  assert.equal(agentControlCapabilities('qoder',undefined,undefined,'danger-full-access').default_permission_id,null);

  assert.deepEqual(defaultNativeControls('qoder'),{provider:'qoder',permission_mode:'default'});
  assert.deepEqual(defaultNativeControls('qoder','full_access'),{provider:'qoder',permission_mode:'default'},'A legacy scope never widens a Qoder native mode');
  assert.deepEqual(resolveNativeControls('qoder',{provider:'qoder',permission_mode:'default'}),{provider:'qoder',permission_mode:'default'});
  assert.deepEqual(resolveNativeControls('qoder',undefined),{provider:'qoder',permission_mode:'default'});
  for(const permission_mode of ['yolo','acceptEdits','auto','dontAsk','plan','read-only','danger-full-access'])
    assert.throws(()=>resolveNativeControls('qoder',{provider:'qoder',permission_mode}),{code:'NATIVE_PERMISSION_UNAVAILABLE'});
  assert.throws(()=>resolveNativeControls('qoder',{provider:'qoder',permission_mode:'default',sandbox_mode:'workspace-write'}),{code:'NATIVE_PERMISSION_UNAVAILABLE'});
  assert.throws(()=>resolveNativeControls('qoder',{provider:'qoder',permission_mode:'default',approval_policy:'never'}),{code:'NATIVE_PERMISSION_UNAVAILABLE'});
  assert.throws(()=>resolveNativeControls('qoder',{provider:'qoder',permission_mode:'default',fast_mode:true}),'Fast mode belongs to Claude Code or Codex.');

  assert.equal(nativeBridgePermission({provider:'qoder',permission_mode:'default'}),'ask');
  assert.equal(nativeBridgePermission({provider:'qoder',permission_mode:'default'},'read_only'),'read_only');
  assert.equal(nativeBridgePermission({provider:'qoder',permission_mode:'default'},'full_access'),'full_access');
  assert.equal(nativeRequiresFullAccess({provider:'qoder',permission_mode:'default'}),false);

  // The backend payload and the frontend clamp agree, so no stale mode can reappear.
  const clamped=restrictNativeControlCapabilities(caps)!;
  assert.deepEqual(clamped.permissions.map(option=>option.id),['read_only','default','full_access']);
  assert.deepEqual(clamped.permissions.map(option=>option.controls),[
    {provider:'qoder',permission_mode:'default'},
    {provider:'qoder',permission_mode:'default'},
    {provider:'qoder',permission_mode:'default'},
  ]);
  assert.equal(clamped.functions.plan.supported,false);
  assert.equal(clamped.functions.compact.supported,false);
  assert.equal(selectedNativePermission(clamped,{provider:'qoder',permission_mode:'default'})?.id,'default');
  assert.equal(selectedNativePermission(clamped,{provider:'qoder',permission_mode:'default'},undefined,'full_access')?.id,'full_access');
  assert.equal(selectedNativePermission(clamped,{provider:'qoder',permission_mode:'yolo'}),undefined);
  // An option the backend never advertised still degrades to the Crossnode default grant.
  assert.deepEqual(nativePermissionPatch({id:'yolo',label:'Yolo',description:'',available:true,legacy_mode:'full_access',controls:{provider:'qoder',permission_mode:'yolo'}}).authorization,
    {permission_mode:'ask',full_access_confirmed:false});
  assert.deepEqual(nativePermissionPatch(clamped.permissions[2]).authorization,{permission_mode:'full_access',full_access_confirmed:true});
});

test('native Plan restores selected base permissions and never loses full access confirmation',async t=>{
  const s=await setup(t),project_id=s.fixture.config.workspace.id;
  const caps=await s.call('agent_profiles.controls',{agent_profile_id:'agent'});
  assert.equal(caps.provider,'claude');
  let chat=await s.call('conversations.create',{id:'chat',project_id,agent_profile_id:'agent',expected_profile_revision:1,
    settings:{native_controls:{provider:'claude',permission_mode:'bypassPermissions'},authorization:{full_access_confirmed:true}}});
  assert.equal(chat.settings.authorization.permission_mode,'full_access');
  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,
    settings:{...chat.settings,native_controls:{provider:'claude',permission_mode:'plan'}}});
  assert.equal(chat.settings.work_mode,'plan');
  assert.equal(chat.settings.native_controls.permission_mode,'bypassPermissions');
  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,settings:{...chat.settings,work_mode:'default'}});
  assert.equal(chat.settings.authorization.permission_mode,'full_access');
  const selected=await s.call('conversations.create',{id:'selected',project_id,agent_profile_id:'agent',expected_profile_revision:1,
    settings:{native_controls:{provider:'claude',permission_mode:'bypassPermissions'}}});
  assert.equal(selected.settings.authorization.permission_mode,'full_access');
  assert.equal(s.backend.db.prepare('SELECT COUNT(*) n FROM agent_sessions').get()!.n,0);
  const legacy=await s.call('conversations.create',{id:'legacy-read',project_id,agent_profile_id:'agent',expected_profile_revision:1,settings:{authorization:{permission_mode:'read_only'}}});
  await assert.rejects(s.call('conversations.send',{conversation_id:legacy.id,expected_revision:legacy.revision,id:'no-auto-upgrade',text:'No silent upgrade',idempotency_key:'no-auto-upgrade'}),{code:'NATIVE_PERMISSION_SELECTION_REQUIRED'});
  assert.equal(s.backend.db.prepare('SELECT COUNT(*) n FROM agent_sessions').get()!.n,0);
});

test('native authorization returns immediately and records permission only, never execution',async t=>{
  const s=await setup(t),project_id=s.fixture.config.workspace.id;
  const grant=await s.call('grants.issue',{project_id,session_id:'native-turn',permission_mode:'full_access',full_access_confirmed:true,modes:['read','edit','execute']});
  const authority=s.host.config.grants.find(g=>g.id===grant.id)!;
  // Internal host entry with the same authenticated grant; no process or model runs.
  const request={protocol_version:PROTOCOL_VERSION,tool:'agent_native_approval',arguments:{idempotency_key:'native-request',provider:'claude',execution_node:'remote-test',native_tool:'Bash',input:{command:'do-not-run'}}};
  const result=await (s.host as any).execute(authority,request);
  assert.equal(result.data.status,'succeeded');
  const receipt=result;
  assert.equal((receipt as any).data.result.decision,'allow');
  assert.equal((receipt as any).data.result.native_execution,'not_observed');
  assert.equal(s.host.commands.running.size,0);
  await s.host.revokeGrant(authority.id,'session_cancelled');
  await assert.rejects((s.host as any).execute(authority,{...request,arguments:{...request.arguments,idempotency_key:'other-request'}}),{code:'GRANT_REVOKED'});
});

test('Antigravity supports Host permission scopes, Plan restoration, and workbench picker helpers',async t=>{
  const s=await setup(t),project_id=s.fixture.config.workspace.id;
  const agyEntry=path.join(path.dirname(s.fixture.config.workspace.root),'never-launch-agy.mjs');
  await fs.writeFile(agyEntry,'throw new Error("No model should launch");');
  await s.call('agent_profiles.create',{id:'agy-agent',name:'Antigravity Agent',provider:'antigravity',node_id:'local',executable:process.execPath,executable_args:[agyEntry],web_search:'disabled'});
  const caps=await s.call('agent_profiles.controls',{agent_profile_id:'agy-agent'});
  assert.equal(caps.provider,'antigravity');
  assert.deepEqual(caps.permissions.map((p:any)=>p.id),['read_only','default','plan','full_access']);
  assert.deepEqual(caps.functions.plan,{supported:true,implementation:'native'});

  let chat=await s.call('conversations.create',{id:'agy-chat',project_id,agent_profile_id:'agy-agent',expected_profile_revision:1,
    settings:{native_controls:{provider:'antigravity',permission_mode:'full_access'},authorization:{full_access_confirmed:true}}});
  assert.equal(chat.settings.authorization.permission_mode,'full_access');
  assert.equal(chat.settings.authorization.full_access_confirmed,true);

  const planOption=caps.permissions.find((p:any)=>p.id==='plan')!;
  const patchToPlan=nativePermissionPatch(planOption,chat.settings);
  assert.equal(patchToPlan.work_mode,'plan');
  assert.equal(patchToPlan.native_controls.permission_mode,'full_access');
  assert.equal(selectedNativePermission(caps,patchToPlan.native_controls,patchToPlan.work_mode)?.id,'plan');

  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,
    settings:{...chat.settings,native_controls:{provider:'antigravity',permission_mode:'plan'}}});
  assert.equal(chat.settings.work_mode,'plan');
  assert.equal(chat.settings.native_controls.permission_mode,'full_access');
  assert.equal(chat.settings.authorization.permission_mode,'full_access');
  assert.equal(selectedNativePermission(caps,chat.settings.native_controls,chat.settings.work_mode)?.id,'plan');

  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,settings:{...chat.settings,work_mode:'default'}});
  assert.equal(chat.settings.work_mode,'default');
  assert.equal(chat.settings.authorization.permission_mode,'full_access');
  assert.equal(selectedNativePermission(caps,chat.settings.native_controls,chat.settings.work_mode)?.id,'full_access');

  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,
    settings:{...chat.settings,native_controls:{provider:'antigravity',permission_mode:'read_only'}}});
  assert.equal(chat.settings.authorization.permission_mode,'read_only');
  assert.deepEqual(chat.settings.authorization.modes,['read']);

  chat=await s.call('conversations.update',{conversation_id:chat.id,expected_revision:chat.revision,
    settings:{...chat.settings,native_controls:{provider:'antigravity',permission_mode:'default'}}});
  assert.equal(chat.settings.authorization.permission_mode,'ask');
  assert.deepEqual(chat.settings.authorization.modes,['read','edit','execute']);
});

test('profile permission preset drives new-conversation defaults without changing the runtime binding',async t=>{
  const s=await setup(t);
  const before=await s.call('agent_profiles.preview',{id:'agent'});
  let caps=await s.call('agent_profiles.controls',{agent_profile_id:'agent'});
  assert.equal(caps.default_permission_id,null);
  assert.deepEqual(caps.default_controls,defaultNativeControls('claude'));

  await assert.rejects(s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:'plan'}),{code:'INVALID_REQUEST'});
  await assert.rejects(s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:'danger-full-access'}),{code:'INVALID_REQUEST'});
  await assert.rejects(s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:'bypassPermissions'}),{code:'INVALID_REQUEST'});
  assert.equal((await s.call('agent_profiles.controls',{agent_profile_id:'agent'})).default_permission_id,null);

  const saved=await s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:'bypassPermissions',full_access_confirmed:true});
  assert.deepEqual(saved,{agent_profile_id:'agent',permission_id:'bypassPermissions'});
  caps=await s.call('agent_profiles.controls',{agent_profile_id:'agent'});
  assert.equal(caps.default_permission_id,'bypassPermissions');
  assert.deepEqual(caps.default_controls,{provider:'claude',permission_mode:'bypassPermissions'});
  assert.equal(selectedNativePermission(caps,caps.default_controls)?.legacy_mode,'full_access');
  const profile=await s.call('agent_profiles.get',{id:'agent'});
  assert.equal(profile.revision,1);
  assert.equal((await s.call('agent_profiles.preview',{id:'agent'})).runtime_hash,before.runtime_hash);

  await s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:'acceptEdits'});
  assert.equal((await s.call('agent_profiles.controls',{agent_profile_id:'agent'})).default_permission_id,'acceptEdits');
  await s.call('agent_profiles.permission_default.set',{agent_profile_id:'agent',permission_id:null});
  caps=await s.call('agent_profiles.controls',{agent_profile_id:'agent'});
  assert.equal(caps.default_permission_id,null);
  assert.deepEqual(caps.default_controls,defaultNativeControls('claude'));
});
