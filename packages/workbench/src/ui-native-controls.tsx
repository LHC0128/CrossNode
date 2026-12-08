import {useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent} from 'react';
import {createPortal} from 'react-dom';
import {read} from './lib-api.ts';
import {useResource} from './lib-hooks.ts';
import {useEventCallback} from './lib-store.ts';
import {useCachedList} from './lib-list-cache.ts';
import {modelCatalogEventRevision, subscribeModelCatalogEvents} from './lib-model-catalog-cache.ts';
import {t as tr, useLocale} from './lib-i18n.ts';
import {Button, Dialog, ErrorNote, Loading} from './ui-kit.tsx';
import {Icon} from './ui-icons.tsx';
import {codexPermissionOption, restrictNativeControlCapabilities, sameNativeControls, selectedNativePermission, type NativeControls, type NativeControlCapabilities, type NativePermissionOption} from './lib-native-controls.ts';
import type {CodexPermissionReceipt, CodexPermissionState} from '../../contracts/src/codex-permission-state.ts';
import './styles-native-permissions.css';

/** Sandbox and approval policy Codex reported when it confirmed the selection, in plain words. */
export function codexReceiptDetails(receipt:Pick<CodexPermissionReceipt,'sandbox_mode'|'approval_policy'>|undefined):{kind:'sandbox'|'approval';text:string}[] {
  if(!receipt)return [];
  const details:{kind:'sandbox'|'approval';text:string}[]=[];
  const sandbox=receipt.sandbox_mode;
  if(typeof sandbox==='string'&&sandbox){
    const label=({'read-only':tr('只读沙箱','Read-only sandbox'),'workspace-write':tr('工作区可写沙箱','Workspace-write sandbox'),'danger-full-access':tr('完全访问（无沙箱）','Full access (no sandbox)')} as Record<string,string>)[sandbox];
    details.push({kind:'sandbox',text:label??tr('沙箱：','Sandbox: ')+sandbox});
  }
  const policy=receipt.approval_policy;
  if(typeof policy==='string'&&policy){
    const label=({untrusted:tr('不受信命令需审批','Approve untrusted commands'),'on-request':tr('按需审批','Approve on request'),'on-failure':tr('失败时审批','Approve on failure'),never:tr('从不询问','Never ask')} as Record<string,string>)[policy];
    details.push({kind:'approval',text:label??tr('审批：','Approvals: ')+policy});
  } else if(policy&&typeof policy==='object'&&'granular' in policy){
    details.push({kind:'approval',text:tr('细粒度审批','Granular approvals')});
  }
  return details;
}

export function nativePermissionDescription(text:string) {
  return description(text);
}

function description(text:string) {
  switch(text){
    case 'Native default policy; Crossnode handles execution requests automatically':return tr('使用原生默认策略，执行请求由 Crossnode 自动处理。',text);
    case 'Native edit policy; other execution requests are handled automatically':return tr('使用原生文件编辑策略，其他执行请求自动处理。',text);
    case 'Native classifier; requires a supported model and runtime':return tr('由 Claude 自动审查操作。','Claude reviews actions automatically.');
    case 'Explore and prepare a plan before implementation':return tr('先分析并制定方案，再进入实施。',text);
    case 'Skip ordinary permission prompts':return tr('使用所选访问范围，保留 Agent 的明确拒绝规则。','Use the selected access scope and retain explicit Agent deny rules.');
    case 'Deny actions that need approval':return tr('执行原生策略允许的操作。','Run actions allowed by the native policy.');
    case 'Read-only sandbox; escalation requests are denied':return tr('只读沙箱，拒绝越出沙箱的请求。',text);
    case 'Workspace-write sandbox; execution requests are handled automatically':return tr('可写入工作区，执行请求自动处理。',text);
    case 'Project tools execute through Crossnode; native file and command tools are disabled':return tr('项目工具通过 Crossnode 执行，原生文件和命令工具不启用。',text);
    case 'Read-only project tools through Crossnode; edits and commands are disabled':return tr('仅通过 Crossnode 只读查看项目，修改文件与执行命令不启用。',text);
    case 'Node-wide Crossnode tool access; native file and command tools remain disabled':return tr('允许 Crossnode 工具访问本机节点范围，原生文件和命令工具仍不启用。',text);
    case 'No native file sandbox; no ordinary approval prompts':return tr('不设原生文件沙箱。','No native file sandbox.');
    case 'Workspace-write sandbox; ask before sandbox escalation':return tr('可写入工作区，沙箱扩展请求自动处理。',text);
    case 'No native file sandbox; escalation prompts are disabled':return tr('不设原生文件沙箱。','No native file sandbox.');
    default:return text;
  }
}

export function useNativeControls(profile: {id:string;revision:number;provider?:string} | null | undefined) {
  const resource = useCachedList<NativeControlCapabilities>(profile ? `native-controls:${profile.id}:${profile.revision}` : null,
    signal => read('agent_profiles.controls', {agent_profile_id:profile!.id}, signal));
  const catalogRevision = useSyncExternalStore(
    subscribeModelCatalogEvents,
    modelCatalogEventRevision,
    modelCatalogEventRevision,
  );
  const seenCatalogRevision = useRef(catalogRevision);
  const reloadRef = useRef(resource.reload);
  reloadRef.current = resource.reload;
  useEffect(() => {
    if (catalogRevision === seenCatalogRevision.current) return;
    seenCatalogRevision.current = catalogRevision;
    if (profile?.provider === 'antigravity') reloadRef.current();
  }, [catalogRevision, profile?.provider]);
  // A stale or loose backend payload must never surface a Qoder mode beyond `default`,
  // nor plan or compact. Reasoning levels are a model-catalog axis and stay data-driven.
  return {...resource, data: restrictNativeControlCapabilities(resource.data)};
}

export function NativePermissionPicker({capabilities: rawCapabilities, value, workMode, onChange, disabled, compact, loading,
  error, onRetry, pending, running, executionNode, conversationId, bridgePermission='ask', codexState}: {
  capabilities?: NativeControlCapabilities;
  value?: NativeControls;
  workMode?: string;
  onChange:(option:NativePermissionOption)=>void;
  disabled?:boolean;
  compact?:boolean;
  loading?:boolean;
  error?:Parameters<typeof ErrorNote>[0]['error'];
  onRetry?:()=>void;
  pending?:boolean;
  running?:boolean;
  executionNode?:string;
  conversationId?:string;
  bridgePermission?:NativePermissionOption['legacy_mode'];
  codexState?:CodexPermissionState;
}) {
  const locale=useLocale();
  // Same clamp as useNativeControls: this component can be handed a raw backend payload.
  const capabilities=restrictNativeControlCapabilities(rawCapabilities);
  const [open,setOpen]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const [manual,setManual]=useState(false);
  const [manualId,setManualId]=useState('');
  const [position,setPosition]=useState<CSSProperties>({left:-10000,top:0});
  const trigger=useRef<HTMLButtonElement>(null);
  const panel=useRef<HTMLDivElement>(null);
  const list=useRef<HTMLDivElement>(null);
  const initialFocus=useRef<'selected'|'first'|'last'>('selected');
  const menuId=useId();
  useEffect(()=>{setManual(false);setOpen(false);},[conversationId,capabilities?.provider]);
  useEffect(()=>{if(disabled){setManual(false);setOpen(false);}},[disabled]);
  const codex=capabilities?.provider==='codex';
  const catalog=useResource(codex&&conversationId&&(open||manual||!compact)?'permission-profiles:'+conversationId:null,
    async signal=>(await read('conversations.mcp.status',{conversation_id:conversationId!},signal)).permission_profiles);
  const policy=value?.codex_permissions?value.approval_policy:undefined;
  const profileOptions=(catalog.data?.profiles??[]).map(profile=>codexPermissionOption({mode:'profile',id:profile.id},bridgePermission,profile,policy));
  const nativeDefault={...codexPermissionOption({mode:'default'},bridgePermission),
    label:tr('跟随原生配置','Follow native configuration'),description:tr('使用 Codex 配置的权限规则。','Use the permission rules in Codex configuration.')};
  // Native Codex / DSH read-only remains available. Claude's historical compatibility
  // sentinel must not become a selectable mode when an older backend supplies it.
  const nativeOptions=capabilities?.permissions.filter(option=>option.implementation!=='crossnode' && option.controls.permission_mode!=='crossnode_read_only') ?? [];
  const selected=selectedNativePermission(capabilities?{...capabilities,permissions:nativeOptions}:undefined,value,workMode,bridgePermission);
  const primaryOrder=['auto','default','acceptEdits','plan','bypassPermissions'];
  const primary=capabilities?.provider==='claude'
    ? primaryOrder.flatMap(mode=>nativeOptions.filter(option=>option.controls.permission_mode===mode))
    : nativeOptions;
  const extra=capabilities?.provider==='claude'?nativeOptions.filter(option=>!primaryOrder.includes(option.controls.permission_mode ?? '')):[];
  const selectedExtra=extra.find(option=>option.id===selected?.id);
  const close=(restore=false)=>{
    setOpen(false);
    if(restore)trigger.current?.focus({preventScroll:true});
  };
  const show=(edge:'selected'|'first'|'last'='selected')=>{
    if(disabled)return;
    initialFocus.current=edge;
    setExpanded(!!selectedExtra);setOpen(true);
  };
  const focusable=()=>Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  const focusSelection=useEventCallback(()=>{
    const items=focusable();
    const target=initialFocus.current==='last'?items.at(-1):initialFocus.current==='first'?items[0]
      :items.find(item=>item.getAttribute('aria-checked')==='true') ?? items[0];
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest'});
  });

  useLayoutEffect(()=>{
    if(!compact || !open)return;
    const place=()=>{
      const anchor=trigger.current?.getBoundingClientRect(), menu=panel.current;
      if(!anchor || !menu)return;
      const viewport=window.visualViewport;
      const x=viewport?.offsetLeft ?? 0,y=viewport?.offsetTop ?? 0;
      const width=viewport?.width ?? window.innerWidth,height=viewport?.height ?? window.innerHeight;
      const availableAbove=Math.max(0,anchor.top-y-14),availableBelow=Math.max(0,y+height-anchor.bottom-14);
      const desired=menu.scrollHeight;
      const above=availableAbove>=desired || availableAbove>=availableBelow;
      const maxHeight=Math.max(1,above?availableAbove:availableBelow);
      const menuWidth=Math.min(320,Math.max(1,width-16));
      const left=Math.max(x+8,Math.min(anchor.left,x+width-menuWidth-8));
      const top=above?Math.max(y+8,anchor.top-6-Math.min(desired,maxHeight)):anchor.bottom+6;
      const next:CSSProperties={left,top,width:menuWidth,maxHeight};
      setPosition(previous=>previous.left===left && previous.top===top && previous.width===menuWidth && previous.maxHeight===maxHeight?previous:next);
    };
    place();
    const observer=new ResizeObserver(place);
    if(panel.current)observer.observe(panel.current);
    window.addEventListener('resize',place);
    window.visualViewport?.addEventListener('resize',place);
    window.visualViewport?.addEventListener('scroll',place);
    return()=>{observer.disconnect();window.removeEventListener('resize',place);window.visualViewport?.removeEventListener('resize',place);window.visualViewport?.removeEventListener('scroll',place);};
  },[compact,open,expanded,loading,nativeOptions.length,locale]);

  useEffect(()=>{
    if(!compact || !open)return;
    focusSelection();
    const outside=(event:PointerEvent)=>{
      const target=event.target as Node;
      if(!trigger.current?.contains(target) && !panel.current?.contains(target))close();
    };
    const scroll=(event:Event)=>{
      if(panel.current?.contains(event.target as Node))return;
      close();
    };
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('scroll',scroll,true);
    return()=>{document.removeEventListener('pointerdown',outside,true);document.removeEventListener('scroll',scroll,true);};
  },[compact,open,focusSelection]);
  useEffect(()=>{
    if(disabled)setOpen(false);
  },[disabled]);
  useEffect(()=>{
    if(!compact || !open)return;
    // Refreshes can replace a placeholder or remove a selected row.
    if(document.activeElement===document.body)focusSelection();
  });

  const keyDown=(event:KeyboardEvent<HTMLDivElement>)=>{
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();
      if(compact)close(true);
      return;
    }
    if(event.key==='Tab' && compact){close(true);return;}
    const keys=['ArrowDown','ArrowUp','Home','End'];
    if(!keys.includes(event.key))return;
    event.preventDefault();event.stopPropagation();
    const items=focusable(),at=items.indexOf(document.activeElement as HTMLButtonElement);
    const index=event.key==='Home'?0:event.key==='End'?items.length-1:event.key==='ArrowDown'?(at+1)%items.length:(at-1+items.length)%items.length;
    items[index]?.focus({preventScroll:true});items[index]?.scrollIntoView({block:'nearest'});
  };
  const choose=(option:NativePermissionOption)=>{
    if(disabled || !option.available)return;
    // Qoder options share one native mode, so their identity is the option id.
    const unchanged=capabilities?.provider==='qoder'
      ?selected?.id===option.id
      :!!selected&&sameNativeControls(option.controls,selected.controls)&&(workMode!=='plan'||option.controls.permission_mode==='plan'||!!option.controls.codex_permissions);
    if(unchanged){if(compact)close(true);return;}
    onChange(option);if(compact)close(true);
  };
  const row=(option:NativePermissionOption)=><button key={option.id} type="button" className="native-permission-row"
    role="menuitemradio" aria-checked={selected?.id===option.id} tabIndex={compact?-1:0}
    disabled={disabled || !option.available} onClick={()=>choose(option)} title={!option.available?option.reason:undefined}>
    <span className="native-permission-text"><span className="native-permission-name">{option.label}</span>
      <span className="native-permission-description">{option.available?description(option.description):option.controls.codex_permissions?tr('原生策略不允许选择此配置。','Native policy does not allow this profile.'):option.reason ?? tr('当前 Agent 不支持','Not supported by this agent')}</span>
    </span><span className="native-permission-check" aria-hidden="true">{selected?.id===option.id?<Icon name="check" size={15}/>:null}</span>
  </button>;
  const content=<div ref={list} id={compact?menuId:undefined} role="menu" aria-label={tr('权限 · 当前会话','Permissions · this session')} className="native-permission-list" onKeyDown={keyDown}>
    <div className="native-permission-heading">{tr('权限 · 当前会话','Permissions · this session')}</div>
    <ErrorNote error={error} onRetry={onRetry}/>
    {loading && !capabilities ? <Loading label={tr('读取 Agent 权限','Loading agent permissions')}/> : null}
    <>
      {codex?<>
        <div className="native-permission-heading">{tr('Codex 原生权限配置','Codex native permission profiles')}</div>
        {row(nativeDefault)}
        {catalog.data?.status==='available'?profileOptions.map(row):null}
        {catalog.loading&&!catalog.data?<p className="native-permission-footnote">{tr('正在读取原生配置目录；仍可手动指定。','Reading native profiles; manual selection remains available.')}</p>:null}
        {catalog.error||catalog.data?.status==='unavailable'?<p className="native-permission-footnote">{tr('暂未读到原生配置目录，可手动指定配置 ID。','Native profiles are unavailable. Enter a profile ID manually.')}</p>:null}
        <button type="button" role="menuitem" className="native-permission-row" tabIndex={compact?-1:0} disabled={disabled}
          onClick={()=>{setManualId(value?.codex_permissions?.mode==='profile'?value.codex_permissions.id:'');close();setManual(true);}}>
          {tr('手动指定原生配置…','Enter a native profile…')}
        </button>
        {conversationId?<button type="button" role="menuitem" className="native-permission-row" tabIndex={compact?-1:0} disabled={disabled||catalog.loading} onClick={()=>catalog.reload()}>{tr('刷新原生配置目录','Refresh native profiles')}</button>:null}
        <div className="native-permission-footnote">{tr('作用于 Codex 所在节点。Crossnode 项目工具访问范围：','Applies on the Codex node. Crossnode project tool access: ')}{({read_only:tr('只读','Read only'),ask:tr('项目访问','Project access'),auto:tr('自动模式','Automatic mode'),full_access:tr('完全访问','Full access')})[bridgePermission]}</div>
        {value?.codex_permissions?<div className="native-permission-application" role="status">
          {codexState?.status==='confirmed'&&codexState.receipt&&sameNativeControls(codexState.receipt.selection,value)&&codexState.receipt.mode===(workMode??'default')
            ? <>{tr('上次原生确认：','Last native confirmation: ')}{codexState.receipt?.active_permission_profile?.id??tr('原生配置的权限规则','Permission rules from native configuration')}
              {codexReceiptDetails(codexState.receipt).map(detail=><span key={detail.kind} className="native-permission-receipt" data-kind={detail.kind}>{' · '}{detail.text}</span>)}</>
            : tr('已选择，下轮由 Codex 确认生效。','Selected; Codex will confirm it on the next turn.')}
        </div>:null}
        <div className="native-permission-heading native-permission-divider">{tr('固定沙箱模式','Fixed sandbox modes')}</div>
      </>:null}
      {primary.map(row)}
      {!!extra.length && <><button type="button" role="menuitem" tabIndex={compact?-1:0} className="native-permission-more" aria-expanded={expanded} aria-controls={menuId+'-more'} onClick={()=>setExpanded(current=>!current)}>
        <span>{tr('更多原生模式','More native modes')}{selectedExtra && !expanded?` · ${selectedExtra.label}`:''}</span><Icon name="chev" size={12} className={expanded?'is-expanded':undefined}/>
      </button><div role="group" id={menuId+'-more'} hidden={!expanded}>{expanded?extra.map(row):null}</div></>}
    </>
    {running && <div className="native-permission-footnote">{tr('回复进行中，停止后可更改','Reply in progress; stop to change')}</div>}
    {pending && <div className="native-permission-footnote" role="status">{tr('下轮应用','Applies next turn')}</div>}
  </div>;
  return <>
    {compact?<button ref={trigger} type="button" className="btn quiet sm native-permission-trigger" disabled={disabled}
      data-mode={selected?.controls.permission_mode==='plan'?'plan':undefined}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open?menuId:undefined}
      title={running?tr('权限 · 回复进行中，停止后可更改','Permissions · Reply in progress; stop to change'):tr('权限','Permissions')}
      onClick={()=>open?close():show()} onKeyDown={event=>{
        if(event.key==='ArrowDown' || event.key==='ArrowUp'){event.preventDefault();show(event.key==='ArrowUp'?'last':'first');}
        else if(event.key==='Escape' && open){event.preventDefault();event.stopPropagation();close(true);}
      }}>
      <span className="native-permission-label">{selected?.controls.codex_permissions?.mode==='default'?tr('跟随原生配置','Follow native configuration'):selected?.label ?? tr('选择权限','Select permissions')}{pending?tr(' · 下轮应用',' · Next turn'):''}</span><Icon name="chev" size={12}/>
    </button>:<div className="native-permission-inline">{content}</div>}
    {compact && open && createPortal(<div ref={panel} className="native-permission-popover" style={position}
      onSubmit={event=>event.stopPropagation()} onClick={event=>event.stopPropagation()}>{content}</div>,document.body)}
    <Dialog open={codex&&manual} lockMinHeight onClose={()=>setManual(false)} title={tr('选择 Codex 原生权限配置','Choose a Codex permission profile')}
      footer={<><Button onClick={()=>setManual(false)}>{tr('取消','Cancel')}</Button>
        <Button variant="primary" disabled={disabled||!manualId.trim()||catalog.data?.profiles.some(profile=>profile.id===manualId.trim()&&!profile.allowed)}
          onClick={()=>{onChange(codexPermissionOption({mode:'profile',id:manualId.trim()},bridgePermission,undefined,policy));setManual(false);}}>{tr('保存选择','Save selection')}</Button></>}>
      <label className="field"><span>{tr('配置 ID','Profile ID')}</span><input value={manualId} onChange={event=>setManualId(event.target.value)} autoFocus placeholder=":workspace"/></label>
      <p className="native-permission-footnote">{tr('保存的是权限配置选择，执行时由 Codex 确认；Crossnode 项目工具授权不变。','This saves a profile selection. Codex confirms it when applied; Crossnode project tool authorization is unchanged.')}</p>
      {catalog.data?.profiles.some(profile=>profile.id===manualId.trim()&&!profile.allowed)?<p role="alert">{tr('原生策略不允许选择此配置。','Native policy does not allow this profile.')}</p>:null}
    </Dialog>
  </>;
}
