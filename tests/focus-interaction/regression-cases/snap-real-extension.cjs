'use strict';
// Frozen external acceptance: production Matrix/hooks/helper and unmodified unpacked extension.
// Claude transport alone is synthetic. No user profile or account.
const fs=require('fs'), path=require('path'), os=require('os');
const [root,out]=process.argv.slice(2);
const F=require(path.join(root,'tests/focus-placement/lib.cjs'));
const ui=require(path.join(root,'tests/browser-reuse/cases-ui.cjs'));
const assertions=[], diag={}; let rig,ctx;
const emit=(name,ok,detail='')=>assertions.push({id:`Snap::${name}`,status:ok?'passed':'failed',detail:String(detail)});
const rect=w=>({left:w.left,top:w.top,width:w.width,height:w.height});
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function cleanup(){if(ctx)await ctx.close().catch(()=>{}); await F.closeAll();await F.L.H.cleanupAll();}
for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.on(sig,()=>cleanup().finally(()=>process.exit(143)));
(async()=>{
 try{
  rig=await F.makeRig({tag:'new-window-snap'});
  await rig.addSession('A',{window:false});await rig.addSession('B',{window:false});
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'snap-browser-'));
  rig.cleanup.push(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const observer=path.join(tmp,'observer');fs.mkdirSync(observer);
  fs.writeFileSync(path.join(observer,'manifest.json'),JSON.stringify({manifest_version:3,name:'snap observer',version:'1',permissions:['tabs','tabGroups','storage'],background:{service_worker:'observer.js'}}));
  fs.writeFileSync(path.join(observer,'observer.js'),`
  globalThis.log=[];
  chrome.windows.onCreated.addListener(w=>log.push({kind:'window',id:w.id}));
  chrome.tabGroups.onCreated.addListener(g=>log.push({kind:'group',id:g.id}));
  chrome.tabs.onDetached.addListener(id=>log.push({kind:'detach',id}));
  chrome.tabs.onAttached.addListener(id=>log.push({kind:'attach',id}));
  chrome.tabGroups.onMoved.addListener(g=>log.push({kind:'moveGroup',id:g.id}));
  `);
  const ext=path.join(root,'browser/matrix-focus');
  ctx=await ui.loadPlaywright().chromium.launchPersistentContext(path.join(tmp,'profile'),{channel:'chromium',headless:true,args:['--enable-unsafe-extension-debugging',`--disable-extensions-except=${ext},${observer}`]});
  const cdp=await ctx.browser().newBrowserCDPSession();
  await cdp.send('Extensions.loadUnpacked',{path:observer});
  const loaded=await cdp.send('Extensions.loadUnpacked',{path:ext});
  const sw=await rig.until(()=>ctx.serviceWorkers().find(s=>s.url().endsWith('/background.js')),'shipped worker');
  const obs=await rig.until(()=>ctx.serviceWorkers().find(s=>s.url().endsWith('/observer.js')),'observer worker');
  diag.extensionPath=ext;diag.chromium=ctx.browser().version();
  const opts=await ctx.newPage();await opts.goto(`chrome-extension://${loaded.id}/options.html`);
  await opts.fill('#cfg',JSON.stringify(rig.cfg));await opts.click('#save');
  await opts.waitForFunction(()=>/Paired/.test(document.getElementById('msg').textContent));await opts.close();
  await rig.until(()=>{const b=rig.w.state().browsers[rig.cfg.browserId];return b&&b.lastSeenAt>Date.now()-5000;},'bridge live');
  const make=()=>obs.evaluate(async()=>{
    const w=await chrome.windows.create({url:'about:blank',left:180,top:160,width:640,height:480});
    const t=w.tabs[0];const gid=await chrome.tabs.group({tabIds:[t.id],createProperties:{windowId:w.id}});
    await chrome.tabGroups.update(gid,{title:'Claude (MCP)'});
    return {win:w.id,tab:t.id,gid};
  });
  const bounds=id=>obs.evaluate(async id=>{const w=await chrome.windows.get(id);return {left:w.left,top:w.top,width:w.width,height:w.height};},id);
  const report=async(name,f)=>{
    const s=rig.sessions[name];
    await rig.w.runHooks(s.pane,'PostToolUse',`${F.L.PREFIX}tabs_context_mcp`,{session_id:s.conv,tool_input:{createIfEmpty:false},tool_use_id:`snap_${name}_${Date.now()}`,tool_response:[{type:'text',text:JSON.stringify({availableTabs:[{tabId:f.tab,title:'page',url:'about:blank'}],selectedTabId:f.tab,tabGroupId:f.gid})}]});
    await rig.until(()=>Object.values(rig.w.state().bindings).some(b=>b.inventory&&b.inventory.groupId===f.gid),'authenticated group report stored');
  };
  const old=await make();await report('A',old);const oldBefore=await bounds(old.win);
  await rig.openUi({context:ctx});await rig.openShell();
  await rig.until(()=>rig.surface()&&rig.surface().browserId===rig.cfg.browserId,'surface claimed',40000);
  const focus=await obs.evaluate(async origin=>{const t=(await chrome.tabs.query({})).find(t=>(t.url||'').startsWith(origin));await chrome.windows.update(t.windowId,{left:40,top:30,width:760,height:520});return t.windowId;},rig.helper.shellOrigin);
  await F.sleep(1000);const target=await bounds(focus);
  emit('setup',!eq(oldBefore,target)&&target.width>0&&target.height>0,'distinct actual rectangles; live production surface and reported old group');
  emit('preexisting',eq(await bounds(old.win),oldBefore),'opening focus does not pull in old reported window');
  await obs.evaluate(()=>{globalThis.log=[];});
  const fresh=await make();const before=await bounds(fresh.win);
  await F.sleep(1800);
  emit('unreported',eq(await bounds(fresh.win),before),'Claude title alone must not authorize movement');
  const t0=Date.now();await report('B',fresh);
  let actual;
  while(Date.now()-t0<5000){actual=await bounds(fresh.win);if(eq(actual,target))break;await F.sleep(100);}
  emit('geometry',eq(actual,target),JSON.stringify({target,before,actual,elapsedMs:Date.now()-t0}));
  // Prove this was one-shot placement, not continuous enforcement of focus bounds.
  await obs.evaluate(id=>chrome.windows.update(id,{left:120,top:100,width:680,height:490}),fresh.win);
  const manual=await bounds(fresh.win);await report('B',fresh);await F.sleep(1800);
  emit('once',eq(await bounds(fresh.win),manual),'duplicate report must not undo later user movement');
  const events=await obs.evaluate(()=>globalThis.log);diag.events=events;
  const windows=events.filter(e=>e.kind==='window'),groups=events.filter(e=>e.kind==='group');
  const live=await obs.evaluate(async f=>{const t=await chrome.tabs.get(f.tab);return {windowId:t.windowId,groupId:t.groupId};},fresh);
  emit('topology',windows.length===1&&windows[0].id===fresh.win&&groups.length===1&&groups[0].id===fresh.gid&&!events.some(e=>['attach','detach','moveGroup'].includes(e.kind))&&live.windowId===fresh.win&&live.groupId===fresh.gid,JSON.stringify(events));
 }catch(e){emit('setup',false,e.stack);}
 finally{await cleanup();fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify({assertions}));fs.writeFileSync(out+'.diagnostics.json',JSON.stringify(diag,null,2));}
 process.exit(assertions.length===6&&assertions.every(a=>a.status==='passed')?0:1);
})().catch(e=>{console.error(e);process.exit(1)});
