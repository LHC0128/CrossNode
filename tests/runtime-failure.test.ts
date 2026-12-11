import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {runtimeFailure, runtimeFailurePhase} from '../packages/agent-host/src/runtime-failure.ts';
import type {RuntimeFailurePhase, RuntimeFailureProvider} from '../packages/agent-host/src/runtime-failure.ts';

test('runtime failures preserve provider and precise lifecycle while never exposing arbitrary exception content', () => {
  const secret = 'private-prompt API_KEY=secret-example https://secret@private-host';
  const phases: RuntimeFailurePhase[] = ['preparing_bridge', 'forking_session', 'checking_configuration', 'preparing_agent',
    'starting_cli', 'initializing_agent', 'restoring_session', 'validating_message', 'configuring_permissions', 'submitting_message', 'waiting_model', 'running'];
  for (const provider of ['dsh', 'codex', 'claude'] as const) for (const phase of phases) {
    const event = runtimeFailure(Object.assign(new Error(secret), {code:secret, stack:secret}), {
      code:'PERSISTENT_RUNTIME_FAILED', provider, phase,
    });
    assert.equal(event.provider, provider);
    assert.equal(event.phase, phase);
    assert.equal(event.diagnostic_version, 1);
    assert.equal('underlying_code' in event, false);
    assert.equal(JSON.stringify(event).includes(secret), false);
    assert.equal(typeof event.message, 'string');
    assert.ok(event.reason.length > 0);
  }
});

test('runtime failures explain known busy, filesystem and native-configuration causes with safe fixed messages', () => {
  for (const code of ['BUSY', 'DSH_HOME_BUSY', 'ENOENT', 'EACCES', 'NATIVE_CONFIG_UNAVAILABLE',
    'ENVIRONMENT_UNAVAILABLE', 'NATIVE_PROVIDER_UNAVAILABLE', 'MODEL_REQUIRED',
    'NATIVE_PERMISSION_REJECTED', 'NATIVE_PERMISSION_ACK_TIMEOUT', 'NATIVE_IMAGE_INVALID',
    'NATIVE_INPUT_UNAVAILABLE', 'NATIVE_INPUT_IO_FAILED', 'NATIVE_INITIALIZATION_REJECTED',
    'NATIVE_INITIALIZATION_TIMEOUT', 'NATIVE_RUNTIME_EXITED', 'NATIVE_RUNTIME_CLOSED',
    'NATIVE_INPUT_UNACKNOWLEDGED', 'NATIVE_SESSION_MISMATCH', 'NATIVE_SESSION_UNCONFIRMED', 'NATIVE_PROTOCOL_INVALID',
    'ACP_FRAME_LIMIT', 'ACP_REQUEST_TIMEOUT', 'RUNTIME_TRANSPORT_LOST']) {
    const event = runtimeFailure({code,message:'credential must never leave the adapter'}, {
      code:'DSH_SESSION_FAILED',provider:'dsh',phase:'preparing_agent',
    });
    assert.equal(event.code, 'DSH_SESSION_FAILED');
    assert.equal(event.underlying_code, code);
    assert.equal(JSON.stringify(event).includes('credential'), false);
  }
  for (const name of ['DSH', 'Codex', 'Claude']) {
    assert.equal(runtimeFailure(new Error(name + ' executable unavailable.'), {
      code:'PERSISTENT_RUNTIME_FAILED', provider:'claude', phase:'starting_cli',
    }).underlying_code, 'AGENT_UNAVAILABLE');
  }
  for (const reason of ['lease_in_use', 'owner_unverified', 'recovery_in_progress']) {
    const event=runtimeFailure({code:'BUSY',reason,message:'private native content'}, {
      code:'PERSISTENT_RUNTIME_FAILED',provider:'dsh',phase:'preparing_agent',
    });
    assert.equal(event.reason,reason);
    assert.equal(JSON.stringify(event).includes('private native content'),false);
  }
  assert.equal(runtimeFailure({code:'BUSY',reason:'private reason'}, {
    code:'PERSISTENT_RUNTIME_FAILED',provider:'dsh',phase:'preparing_agent',
  }).reason,'runtime_in_use');
  assert.equal(runtimeFailurePhase('preparing_agent', {method:'crossnode/runtimeProgress',params:{phase:'restoring_session'}}), 'restoring_session');
  assert.equal(runtimeFailurePhase('starting_cli', {method:'untrusted/message',params:{phase:'restoring_session'}}), 'starting_cli');
  assert.equal(runtimeFailurePhase('starting_cli', {method:'crossnode/runtimeProgress',params:{phase:'private-key'}}), 'starting_cli');
});

test('Qoder runtime failures explain each Qoder cause with its own fixed diagnostic and never reflect adapter text', () => {
  const expected: Record<string, string> = {
    AUTHENTICATION_REQUIRED: 'native_authentication_required',
    QODER_VERSION_UNVERIFIED: 'qoder_version_unverified',
    QODER_MODE_DRIFT: 'qoder_mode_drift',
    QODER_SLASH_COMMAND_UNSUPPORTED: 'qoder_slash_command_unsupported',
    NATIVE_RESUME_UNAVAILABLE: 'native_resume_unavailable',
    AGENT_START_FAILED: 'agent_start_failed',
    NATIVE_CANCEL_UNCONFIRMED: 'native_cancel_unconfirmed',
    RUNTIME_TERMINATION_UNCONFIRMED: 'runtime_termination_unconfirmed',
    IMAGE_INPUT_UNSUPPORTED: 'image_input_unsupported',
    SUBAGENT_UNAVAILABLE: 'subagent_unavailable',
    CONVERSATION_BUSY: 'conversation_busy',
    RUNTIME_CLOSED: 'runtime_closed',
  };
  const context = {code:'PERSISTENT_RUNTIME_FAILED', provider:'qoder', phase:'running'} as const;
  const messages = new Set<string>();
  for (const [code, reason] of Object.entries(expected)) {
    const event = runtimeFailure({code, message:'raw cli output /private-command API_KEY=secret-example', stack:'private stack'}, context);
    assert.equal(event.provider, 'qoder');
    assert.equal(event.phase, 'running');
    assert.equal(event.diagnostic_version, 1);
    assert.equal(event.underlying_code, code);
    assert.equal(event.reason, reason);
    assert.equal(typeof event.message, 'string');
    assert.ok(event.message.length > 0, code + ' needs a user-facing message');
    messages.add(event.message);
    for (const leak of ['raw cli output', 'private-command', 'API_KEY', 'secret-example', 'private stack', 'Antigravity']) {
      assert.equal(JSON.stringify(event).includes(leak), false, code + ' must not reflect ' + leak);
    }
    // The coordinator rebuilds a saved diagnostic from its own public fields alone.
    const rebuilt = runtimeFailure({code: event.underlying_code, reason: event.reason}, context);
    assert.equal(rebuilt.underlying_code, code);
    assert.equal(rebuilt.reason, reason);
    assert.equal(rebuilt.message, event.message);
  }
  assert.equal(messages.size, Object.keys(expected).length, 'every Qoder cause keeps its own diagnostic');
  const auth = runtimeFailure({code:'AUTHENTICATION_REQUIRED', message:'Authentication required token must never leak'}, {...context, phase:'initializing_agent'});
  assert.equal(auth.reason, 'native_authentication_required');
  assert.match(auth.message, /Qoder CLI/);
  assert.match(auth.message, /登录/);
  assert.doesNotMatch(auth.message, /Antigravity/);
  assert.equal(JSON.stringify(auth).includes('token must never leak'), false);
});

test('an unmapped Qoder cause still falls back safely, and Qoder mappings leave every other provider untouched', () => {
  const qoder = {code:'PERSISTENT_RUNTIME_FAILED', provider:'qoder', phase:'submitting_message'} as const;
  const unmapped = runtimeFailure({code:'QODER_FUTURE_CODE', message:'private native content'}, qoder);
  assert.equal('underlying_code' in unmapped, false);
  assert.equal(unmapped.reason, 'message_submission_failed');
  assert.equal(JSON.stringify(unmapped).includes('private native content'), false);
  // Shared causes and fork reasons keep their existing diagnostics for Qoder.
  const shared = runtimeFailure({code:'ACP_REQUEST_TIMEOUT', message:'private'}, {...qoder, phase:'running'});
  assert.equal(shared.underlying_code, 'ACP_REQUEST_TIMEOUT');
  assert.equal(shared.reason, 'acp_request_timeout');
  const fork = runtimeFailure({code:'NATIVE_FORK_UNAVAILABLE', reason:'anchor_not_found', stage:'locating_anchor', message:'PRIVATE'}, {...qoder, phase:'forking_session'});
  assert.equal(fork.underlying_code, 'NATIVE_FORK_UNAVAILABLE');
  assert.equal(fork.reason, 'anchor_not_found');
  assert.equal(fork.fork_stage, 'locating_anchor');
  assert.equal(JSON.stringify(fork).includes('PRIVATE'), false);
  // No other provider adopts a Qoder-only cause.
  for (const provider of ['dsh', 'codex', 'claude', 'antigravity', 'minimax', 'zcode', 'grok'] as const) {
    for (const code of ['QODER_VERSION_UNVERIFIED', 'QODER_MODE_DRIFT', 'QODER_SLASH_COMMAND_UNSUPPORTED', 'NATIVE_RESUME_UNAVAILABLE',
      'AGENT_START_FAILED', 'NATIVE_CANCEL_UNCONFIRMED', 'RUNTIME_TERMINATION_UNCONFIRMED', 'IMAGE_INPUT_UNSUPPORTED',
      'SUBAGENT_UNAVAILABLE', 'RUNTIME_CLOSED']) {
      const event = runtimeFailure({code, message:'private'}, {code:'PERSISTENT_RUNTIME_FAILED', provider, phase:'running'});
      assert.equal('underlying_code' in event, false, provider + ' must not adopt ' + code);
      assert.equal(event.reason, 'agent_execution_failed');
      assert.equal(JSON.stringify(event).includes('private'), false);
    }
  }
  // Antigravity authentication and ZCode busy text stay exactly as they were.
  assert.match(runtimeFailure({code:'AUTHENTICATION_REQUIRED'}, {
    code:'PERSISTENT_RUNTIME_FAILED', provider:'antigravity', phase:'starting_cli',
  }).message, /Antigravity CLI/);
  const zcode = runtimeFailure({code:'CONVERSATION_BUSY'}, {code:'PERSISTENT_RUNTIME_FAILED', provider:'zcode', phase:'submitting_message'});
  assert.equal(zcode.underlying_code, 'CONVERSATION_BUSY');
  assert.equal(zcode.reason, 'conversation_busy');
  assert.match(zcode.message, /ZCode/);
});

for (const provider of ['dsh', 'codex', 'claude'] as const) test(
  provider + ' persistent worker returns a safe startup diagnostic without submitting or replaying a prompt',
  {timeout:15000}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-runtime-failure-'));
    const runner = path.resolve('packages/agent-host/src/persistent-runner.ts');
    const token = path.join(root, 'source.token'), bridge = path.join(root, 'source.bridge.json'), mcp = path.join(root, 'source.mcp.json');
    const command = path.join(root,'command.json'), bootstrap = path.join(root,'bootstrap.json');
    await fs.writeFile(token,'synthetic-token'.repeat(5));
    await fs.writeFile(bridge,JSON.stringify({endpoint:'http://127.0.0.1:1',token_file:token}));
    await fs.writeFile(mcp,JSON.stringify({mcpServers:{crossnode:{command:process.execPath,args:['unused-mcp.mjs'],env:{CROSSNODE_BRIDGE_CONFIG:bridge}}}}));
    await fs.writeFile(bootstrap,JSON.stringify({command_file:command,runtime_directory:root,parent_stdin:true}));
    const child = spawn(process.execPath,[runner,bootstrap],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let closed = false, buffer = '', stderr = '';
    const frames: Record<string, any>[] = [];
    const end = new Promise<void>(resolve=>child.once('close',()=>{closed=true;resolve();}));
    child.stdout.on('data',(bytes:Buffer)=>{
      buffer += bytes.toString('utf8'); let newline;
      while((newline=buffer.indexOf('\n'))>=0){frames.push(JSON.parse(buffer.slice(0,newline)));buffer=buffer.slice(newline+1);}
    });
    child.stderr.on('data',(bytes:Buffer)=>{stderr+=bytes.toString('utf8');});
    t.after(async()=>{
      child.stdin.end();const timer=setTimeout(()=>child.kill(),2000);
      try {await end;} finally {clearTimeout(timer);}
      assert.equal(path.dirname(await fs.realpath(root)),await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('crossnode-runtime-failure-'));
      await fs.rm(root,{recursive:true});
    });
    const until = async (predicate:()=>boolean)=>{
      for(let i=0;i<700;i++){if(predicate())return;if(closed)throw new Error('Fixture worker stopped: '+stderr);await delay(10);}
      throw new Error('Fixture worker did not settle: '+stderr);
    };
    await until(()=>frames.some(x=>x.type==='crossnode.runtime.ready'));
    const payload={id:'never-submitted',input:{provider,executable:path.join(root,'missing-program'),mcp_config:mcp,
      prompt:'private synthetic prompt',model:'fixture',...(provider==='dsh'?{runtime:{web_search:'disabled',dsh:{home:path.join(root,'dsh-home'),profile:'crossnode',provider:'deepseek-official',patches:[]}}}:{})}};
    const send = async()=>{await fs.writeFile(command+'.tmp',JSON.stringify(payload));await fs.rename(command+'.tmp',command);};
    await send();
    await until(()=>frames.some(x=>x.type==='crossnode.runtime.done'));
    const done = frames.find(x=>x.type==='crossnode.runtime.done')!;
    const diagnostic = frames.find(x=>x.type==='crossnode.runtime.event'&&x.event.type==='crossnode.error')!.event;
    assert.equal(done.status,'failed');assert.equal(done.model_started,false);assert.equal(done.reusable,false);
    assert.equal(diagnostic.provider,provider);assert.equal(diagnostic.diagnostic_version,1);
    assert.equal(diagnostic.underlying_code,'AGENT_UNAVAILABLE');
    assert.equal(diagnostic.reason,'executable_unavailable');
    assert.equal(JSON.stringify(frames).includes('private synthetic prompt'),false);
    await send();await delay(100);
    assert.equal(frames.filter(x=>x.type==='crossnode.runtime.done').length,1,'the worker never retries an accepted input ID');
  },
);

for (const provider of ['dsh','codex'] as const) test(
  provider + ' one-shot runner exposes the same safe diagnostic for a missing executable',
  {timeout:15000}, async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-runtime-failure-'));
    const token=path.join(root,'source.token'),bridge=path.join(root,'source.bridge.json'),mcp=path.join(root,'source.mcp.json');
    await fs.writeFile(token,'synthetic-token'.repeat(5));
    await fs.writeFile(bridge,JSON.stringify({endpoint:'http://127.0.0.1:1',token_file:token}));
    await fs.writeFile(mcp,JSON.stringify({mcpServers:{crossnode:{command:process.execPath,args:['unused-mcp.mjs'],env:{CROSSNODE_BRIDGE_CONFIG:bridge}}}}));
    const input=path.join(root,'input.json');
    await fs.writeFile(input,JSON.stringify({provider,executable:path.join(root,'missing-program'),executable_args:[],
      mcp_config:mcp,prompt:'private synthetic prompt',model:'fixture',monitor_stdin:false,timeout_ms:10000,
      runtime:{web_search:'disabled',...(provider==='dsh'?{dsh:{home:path.join(root,'dsh-home'),profile:'crossnode',provider:'deepseek-official',patches:[]}}:{})}}));
    const child=spawn(process.execPath,[path.resolve('packages/agent-host/src/'+provider+'-runner.ts'),input],{
      cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe'],
    });
    let stdout='',stderr='',closed=false;
    child.stdout.on('data',(bytes:Buffer)=>{stdout+=bytes.toString('utf8');});
    child.stderr.on('data',(bytes:Buffer)=>{stderr+=bytes.toString('utf8');});
    const end=new Promise<number|null>(resolve=>child.once('close',code=>{closed=true;resolve(code);}));
    t.after(async()=>{
      if(!closed)child.kill();await end;
      assert.equal(path.dirname(await fs.realpath(root)),await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('crossnode-runtime-failure-'));
      await fs.rm(root,{recursive:true});
    });
    assert.equal(await end,1,stderr);
    const frames=stdout.trim().split('\n').map(line=>JSON.parse(line));
    const diagnostic=frames.find(frame=>frame.type==='crossnode.error');
    assert.equal(diagnostic.code,provider==='dsh'?'DSH_SESSION_FAILED':'CODEX_SESSION_FAILED');
    assert.equal(diagnostic.provider,provider);assert.equal(diagnostic.diagnostic_version,1);
    assert.equal(diagnostic.underlying_code,'AGENT_UNAVAILABLE');
    assert.equal(diagnostic.reason,'executable_unavailable');
    assert.equal(stdout.includes('private synthetic prompt'),false);
  },
);
