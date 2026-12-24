import {state,t,el,icon,btn,iconBtn,api,toast} from './ui.js';
import {dashboard, totals, stopAll} from './dashboard.js';
import {allocationFields,openCreate,openSpecDetail,settings,applyTheme} from './forms.js';
import {renderWorkbench,selectSession,openTraining,flushWorkbenchMount} from './workbench.js';

const header = document.getElementById('header'), view = document.getElementById('view');
const isPanelVisible = () => typeof document !== 'undefined' ? !document.hidden : false;
const VERBOSE_WAIT_TYPES = new Set(['sniper_log', 'sniper_retry']);
const SILENT_EVENT_TYPES = new Set(['sniper_tier_limit', 'sniper_log', 'sniper_retry', 'job_cancelled', 'sniper_slot_waiting', 'sniper_dismissed']);

let lastTitle, requestId=0, nextRemote=0, waiting=false, timer, waitController=null;
let lastVerboseRefreshAt = 0, verboseRefreshTimer = null;
let brandEl = null, statusPillEl = null, lastPillSig = '';

function abortActiveWait() {
  if (waitController) {
    waitController.abort();
    waitController = null;
  }
}

function hasActiveViewSelection() {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  return Boolean(view?.contains?.(sel.anchorNode) || (sel.focusNode && view?.contains?.(sel.focusNode)));
}

function navigate(tab,sessionId,initialDir) {
  if (sessionId) selectSession(sessionId,initialDir);
  state.tab=tab;
  render();
  window.scrollTo(0,0);
}
function language() {
  state.lang=t('en','zh');
  localStorage.setItem('language',state.lang);
  render();
}
function top() {
  const d=state.data, {busy,ready,burn,online,activeJobs}=totals();
  const rate=burn.toFixed(2)+' CU/hr';
  const count=busy+t(' 在用',' busy')+' · '+ready+t(' 待用',' ready');
  const title=online ? 'Colab · '+online+' GPU ('+burn.toFixed(2)+' CU/h)' : null;
  if (lastTitle!==title) {
    window.sidecar?.ui?.setTabTitle?.(title);
    lastTitle=title;
    document.title=title || 'Colab Supervisor';
  }
  const initialWarming=Boolean(d.warming && !d.dormant && !d.lastSync && !d.accounts?.length && !d.sessions?.length && !d.jobs?.length);
  const status=d.offline?t('离线','Offline'):d.dormant?t('待命','Standby'):initialWarming?t('同步中','Syncing'):online?t('运行中','Online'):t('空闲','Idle');
  const workflowBadge = activeJobs > 0
    ? String(activeJobs)
    : (d.sessions.length > 0 ? String(d.sessions.length) : (d.jobs.length ? String(d.jobs.length) : null));
  const tabs=[
    ['pool','monitor',t('账号与卡池','Accounts & GPUs'),online>0?String(online):null],
    ['jobs','list-checks',t('训练任务','Training'),workflowBadge],
    ['console','square-terminal',t('终端与文件','Console & files'),null],
    ['vault','key-round',t('密钥与模型','Vault & models'),d.vault.length>0?String(d.vault.length):null]
  ];
  const clock=d.lastSync?new Date(d.lastSync).toTimeString().slice(0,8):'--:--:--';
  brandEl ??= el('div',{class:'brand row'},
    el('img',{src:globalThis.__CB_ASSETS__?.logo||'/logo.svg',width:28,height:28,alt:''}),
    el('h1',{},'Colab Supervisor'));
  const pillClass = 'status pill ' + (d.offline ? 'red' : online ? 'green' : '');
  const dotClass = 'dot ' + (d.offline ? 'off' : online ? '' : 'idle');
  const detailText = online > 0 ? ' · ' + count : '';
  const rateText = (online > 0 || burn > 0) ? ' · ' + rate : '';
  const pillSig = `${pillClass}\0${dotClass}\0${status}\0${detailText}\0${rateText}`;
  if (!statusPillEl || pillSig !== lastPillSig) {
    statusPillEl ??= el('div',{class:pillClass});
    statusPillEl.className = pillClass;
    statusPillEl.replaceChildren(
      el('span',{class:dotClass}),status,
      detailText && el('span',{class:'status-detail'},detailText),
      rateText && el('span',{class:'status-rate'},rateText));
    lastPillSig = pillSig;
  }
  header.replaceChildren(
    el('div',{class:'topbar wrap'},
      el('div',{class:'brand-group row'},
        brandEl,
        statusPillEl),
      el('div',{class:'network row',title:t('上次同步 ','Last sync ')+clock},
        icon('wifi',13),d.proxyActive?t('代理','Proxy'):t('直连','Direct'),el('span',{class:'sync-clock'},clock)),
      el('div',{class:'top-actions actions'},
        iconBtn(t('刷新','Refresh'),'refresh-cw',async()=>{await refresh(true); if (!state.data.offline) toast(t('已同步','Synced'),'',{dedupKey:'sync'});}),
        btn(t('抢卡 / 新建','Allocate'),'zap',()=>openCreate(),'primary'),
        (online>0 || d.sniper.status==='running') && btn(t('全停','Stop all'),'square',()=>stopAll(),'danger'),
        iconBtn(t('设置','Settings'),'settings',settings),
        btn(t('EN','中'),null,language,'ghost lang'))),
    el('nav',{class:'wrap', 'aria-label':t('工作区','Workspace')},tabs.map(([id,name,label,badge])=>
      el('button',{type:'button',class:'tab'+(state.tab===id?' selected':''),onclick:()=>navigate(id),
        'aria-current':state.tab===id?'page':'false',title:badge?label+' ('+badge+')':label},
        icon(name,15),el('span',{class:'tab-label'},label),badge && el('span',{class:'counter'},badge)))));
}
function render() {
  document.documentElement.lang=t('zh-CN','en');
  top();
  const keyedOpen = new Map();
  const unkeyedOpen = [];
  let unkeyedIdx = 0;
  for (const e of view.querySelectorAll('details')) {
    const k = e.dataset?.detailKey;
    if (k) keyedOpen.set(k, Boolean(e.open));
    else unkeyedOpen.push(Boolean(e.open));
  }
  const same=view.dataset.tab===state.tab;
  view.dataset.tab=state.tab;
  view.replaceChildren(state.tab==='pool'? dashboard(): renderWorkbench(state.tab));
  flushWorkbenchMount();
  if(same && state.tab==='pool') {
    for (const e of view.querySelectorAll('details')) {
      const k = e.dataset?.detailKey;
      if (k) {
        if (keyedOpen.has(k)) e.open = keyedOpen.get(k);
      } else {
        if (unkeyedOpen[unkeyedIdx] !== undefined) e.open = unkeyedOpen[unkeyedIdx];
        unkeyedIdx++;
      }
    }
  }
}

async function refresh(force=false,auto=false) {
  const id=++requestId;
  clearTimeout(timer);
  const before=state.data;
  const interval=Number(localStorage.getItem('interval') ?? 30);
  const idleIntervalMs=interval>0?Math.max(15000,interval*1000):60000;
  const remote=force || (Date.now()>=nextRemote && (interval>0 || !before.lastSync));
  try {
    const snapshot=await api('overview',{force:!!force,localOnly:!remote,panelVisible:isPanelVisible()});
    if(id!==requestId) return;
    state.data={...before,...snapshot};
    if(remote && !snapshot.warming) {
      nextRemote=Date.now()+Math.max(Number(snapshot.syncBackoffMs)||0,idleIntervalMs);
    }
    if(!snapshot.dormant && snapshot.cursor && !waiting) void listen();
    const sessionsUnchanged=JSON.stringify(before.sessions)===JSON.stringify(state.data.sessions);
    if(auto && ((state.tab==='console' && sessionsUnchanged) ||
       view.querySelector?.('input:focus,textarea:focus,select:focus') ||
       Boolean(view.querySelector?.('.run-selector-wrap.open')) ||
       hasActiveViewSelection() ||
       JSON.stringify(before)===JSON.stringify(state.data))) top();
    else render();
  } catch(e) {
    if(id!==requestId) return;
    state.data.offline=true;
    if(remote) nextRemote=Date.now()+15000;
    top();
    if(!auto) toast(e.message,'red');
  } finally {
    if(id===requestId) {
      const d=state.data;
      const live=!d.dormant && (d.sniper.status==='running' || totals().activeJobs>0 || d.sessions.length>0);
      const ms=d.dormant?30000:live?3000:d.offline?15000:idleIntervalMs;
      timer=setTimeout(()=>refresh(false,true),document.hidden?Math.max(ms,30000):ms);
    }
  }
}

let audio;
// Unlock during a gesture, including the click that opts in before settings are saved.
document.addEventListener('click',({target})=>{
  if(!state.data.settings.notifySound && !(target.name==='notifySound' && target.checked)) return;
  try {
    audio ??= new AudioContext();
    if(audio.state==='suspended') audio.resume().catch(()=>{});
  } catch { /* Some sidecar hosts disable WebAudio. */ }
});
function chime(reply) {
  // A reset contains the daemon's retained history, not just new events.
  if(!state.data.settings.notifySound || reply.status==='reset' ||
    !reply.events?.some(e=>(e.type==='sniper_won' && !e.data?.forJob) || e.type==='job_completed')) return;
  try {
    audio ??= new AudioContext();
    if(audio.state==='suspended') return;
    for(const [frequency,delay] of [[523.25,0],[659.25,0.13]]) {
      const tone=audio.createOscillator(), gain=audio.createGain(), start=audio.currentTime+delay;
      tone.frequency.value=frequency;
      gain.gain.setValueAtTime(0,start);
      gain.gain.linearRampToValueAtTime(0.045,start+0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001,start+0.32);
      tone.connect(gain).connect(audio.destination);
      tone.start(start);
      tone.stop(start+0.33);
    }
  } catch { /* Some sidecar hosts disable WebAudio. */ }
}

function scheduleVerboseRefresh() {
  const now = Date.now();
  const elapsed = now - lastVerboseRefreshAt;
  if (elapsed >= 1500) {
    lastVerboseRefreshAt = now;
    return refresh(false, true);
  }
  if (!verboseRefreshTimer) {
    verboseRefreshTimer = setTimeout(() => {
      verboseRefreshTimer = null;
      lastVerboseRefreshAt = Date.now();
      void refresh(false, true);
    }, Math.max(250, 1500 - elapsed));
  }
  return Promise.resolve();
}

// A single blocking local wait also catches jobs started by the CLI or Agent.
async function listen() {
  if(waiting || document.hidden || state.data.dormant || !state.data.cursor) return;
  waiting=true;
  let fastWindowStart=0, fastLoopCount=0;
  try {
    let cursor=state.data.cursor;
    while(cursor && !document.hidden && !state.data.dormant) {
      const startedAt=Date.now();
      const currentWait = new AbortController();
      waitController = currentWait;
      let reply;
      try {
        reply=await api('wait',{cursor,timeoutSec:25,panelVisible:isPanelVisible()},{signal:currentWait.signal});
      } finally {
        if (waitController === currentWait) waitController = null;
      }
      if (currentWait.signal.aborted || document.hidden || !reply || reply.status === 'aborted') break;
      if (reply.status === 'dormant') {
        if (!state.data.dormant) await refresh(false, true);
        break;
      }
      cursor=reply.cursor;
      const events = reply.events || [];
      if(events.length || reply.status==='reset') {
        const onlyVerbose = reply.status !== 'reset' && events.length > 0 &&
          events.every(ev => VERBOSE_WAIT_TYPES.has(ev.type));
        if (onlyVerbose) {
          await scheduleVerboseRefresh();
          await new Promise(r => setTimeout(r, 250));
          continue;
        }
        if (verboseRefreshTimer) {
          clearTimeout(verboseRefreshTimer);
          verboseRefreshTimer = null;
        }
        lastVerboseRefreshAt = Date.now();
        chime(reply);
        await refresh(false,true);
        if(reply.status!=='reset') {
          for(const ev of events) {
            if (!ev || SILENT_EVENT_TYPES.has(ev.type)) continue;
            if (ev.type === 'job_failed') {
              const sid = ev.data?.sessionId;
              const online = Boolean((sid && state.data.sessions?.some(s => s.id === sid)) || ev.data?.retainedForDebug);
              if (online) {
                if (state.tab !== 'jobs') {
                  const name = ev.data?.name ||
                    state.data.jobs?.find(j => j.id === ev.data?.jobId)?.name ||
                    t('任务', 'Job');
                  toast(`${name} ${t('已退出 · 实例在线', 'exited · GPU online')}`, 'amber', {
                    dedupKey: 'job:' + (sid || ev.data?.jobId || 'default'),
                  });
                }
              }
            }
          }
        }
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed < 200) {
        if (startedAt - fastWindowStart > 1000) {
          fastWindowStart = startedAt;
          fastLoopCount = 1;
        } else if (++fastLoopCount > 3) {
          await new Promise(r => setTimeout(r, 200));
        }
      } else {
        fastLoopCount = 0;
      }
    }
  } catch (err) {
    if (!document.hidden && !state.data.dormant && err?.name !== 'AbortError') setTimeout(listen,10000);
  }
  finally { waiting=false; }
}

Object.assign(state,{render,refresh,navigate,allocationFields,openCreate,openSpecDetail,openTraining});
window.sidecar?.onWorkspaceChange?.(uris=>{
  const first=uris?.find(uri=>uri.startsWith('file://'));
  state.workspace=first?decodeURIComponent(new URL(first).pathname):'';
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) refresh(false,true).then(listen);
  else {
    abortActiveWait();
    api('overview',{localOnly:true,panelVisible:false}).catch(()=>{});
  }
});
window.addEventListener?.('pagehide',()=>{
  abortActiveWait();
  api('overview',{localOnly:true,panelVisible:false}).catch(()=>{});
});
applyTheme();
render();
refresh().then(listen);
