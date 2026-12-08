import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {BridgeClient} from '../packages/mcp-bridge/src/client.ts';
import {nativeApprovalBroker} from '../packages/agent-host/src/native-approval.ts';
import {agentControlCapabilities,defaultNativeControls,nativeRequiresFullAccess,resolveNativeControls} from '../packages/agent-host/src/native-controls.ts';

test('native execution requests use one Host decision and retain exact input and subagent identity',async()=>{
 const calls:Array<{tool:string;args:Record<string,unknown>}>=[];
 const bridge={call:async(tool:string,args:Record<string,unknown>)=>{calls.push({tool,args});return{data:{status:'succeeded',result:{decision:'allow',native_execution:'not_observed'}}};}} as unknown as BridgeClient;
 const input={command:'synthetic fixture command',cwd:'/selected/node'},source={native_id:'child-session'};
 for(const provider of ['claude','codex','dsh'] as const){
  const decision=await nativeApprovalBroker(bridge,provider,'execution-node',new AbortController().signal)({request_id:provider+'-request',tool_name:'synthetic-execution',input,source});
  assert.deepEqual(decision,{behavior:'allow',updatedInput:input});
  assert.deepEqual(calls.at(-1),{tool:'agent_native_approval',args:{idempotency_key:calls.at(-1)!.args.idempotency_key,provider,native_tool:'synthetic-execution',input,execution_node:'execution-node',source}});
 }
 assert.equal(calls.length,3);assert.equal(new Set(calls.map(call=>call.args.idempotency_key)).size,3);
});

test('absent or unfinished Host permission receipts never fabricate approval or a human denial',async()=>{
 for(const result of [undefined,{data:{status:'accepted'}},{data:{status:'unknown'}},{data:{status:'succeeded',result:{decision:'deny'}}}]){
  const bridge={call:async()=>result} as unknown as BridgeClient;
  const decision=await nativeApprovalBroker(bridge,'claude','execution-node',new AbortController().signal)({request_id:'request',tool_name:'Bash',input:{command:'test'}});
  assert.equal(decision.behavior,'deny');if(decision.behavior==='deny'){
   assert.match(decision.message,/current execution grant/);assert.doesNotMatch(decision.message,/user did not approve/i);
  }
 }
});

test('information requests and explicit plan mode transitions are not answered as execution approval',async()=>{
 const bridge={call:async()=>{assert.fail('Interaction must use its own channel');}} as unknown as BridgeClient;
 const decide=nativeApprovalBroker(bridge,'claude','execution-node',new AbortController().signal);
 for(const request of [
  {request_id:'question',tool_name:'AskUserQuestion',input:{questions:[{question:'Which file?'}]}},
  {request_id:'interactive-tool',tool_name:'McpInteractive',requires_user_interaction:true,input:{}},
  {request_id:'plan',tool_name:'ExitPlanMode',input:{}},
 ])assert.equal((await decide(request)).behavior,'deny');
});

test('the agent checklist is allowed without an execution-grant round trip',async()=>{
 const bridge={call:async()=>{assert.fail('TodoWrite has no execution effect to authorize');}} as unknown as BridgeClient;
 const input={todos:[{content:'Read the timeline',status:'in_progress',activeForm:'Reading the timeline'}]};
 assert.deepEqual(await nativeApprovalBroker(bridge,'claude','execution-node',new AbortController().signal)({request_id:'todo',tool_name:'TodoWrite',input}),
  {behavior:'allow',updatedInput:input});
});

test('native control choices need no second confirmation and preserve selected sandbox and work-mode semantics',()=>{
 for(const provider of ['claude','codex','dsh','antigravity','qoder'] as const){
  const caps=agentControlCapabilities(provider);
  assert.ok(caps.permissions.every(option=>option.requires_confirmation===false));
  assert.deepEqual(caps.default_controls,defaultNativeControls(provider));
 }
 assert.deepEqual(resolveNativeControls('codex',{provider:'codex',codex_permissions:{mode:'profile',id:'selected'},approval_policy:'on-request'}),
  {provider:'codex',codex_permissions:{mode:'profile',id:'selected'},approval_policy:'on-request'});
 const readonly=resolveNativeControls('codex',{provider:'codex',permission_mode:'read-only',approval_policy:'never'});
 assert.equal(readonly.sandbox_mode,'read-only');assert.equal(nativeRequiresFullAccess(readonly),false);
 assert.equal(resolveNativeControls('claude',{provider:'claude',permission_mode:'plan'}).permission_mode,'plan');
 assert.equal(nativeRequiresFullAccess(defaultNativeControls('claude','full_access')),true);
});
