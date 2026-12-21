import {state,t,el,icon,btn,iconBtn,api,toast} from './ui.js';
import {dashboard, totals, stopAll} from './dashboard.js';
import {allocationFields,openCreate,settings,applyTheme} from './forms.js';
import {renderWorkbench,selectSession} from './workbench.js';

const header = document.getElementById('header'), view = document.getElementById('view');
let lastTitle, requestId=0, nextRemote=0, waiting=false, timer;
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
  const status=d.offline?t('离线','Offline'):d.dormant?t('待命','Standby'):d.warming?t('同步中','Syncing'):online?t('运行中','Online'):t('空闲','Idle');
  const tabs=[
    ['pool','monitor',t('账号与卡池','Accounts & GPUs'),online>0?String(online):null],
    ['jobs','list-checks',t('训练任务','Training'),activeJobs>0?String(activeJobs):d.jobs.length?String(d.jobs.length):null],
    ['console','square-terminal',t('终端与文件','Console & files'),null],
    ['vault','key-round',t('密钥与模型','Vault & models'),d.vault.length>0?String(d.vault.length):null]
  ];
  const clock=d.lastSync?new Date(d.lastSync).toTimeString().slice(0,8):'--:--:--';
  header.replaceChildren(
    el('div',{class:'topbar wrap'},
      el('div',{class:'brand-group row'},
        el('div',{class:'brand row'},el('img',{src:globalThis.__CB_ASSETS__?.logo||'/logo.svg',width:28,height:28,alt:''}),el('h1',{},'Colab Supervisor')),
        el('div',{class:'status pill '+(d.offline?'red':online?'green':'')},
          el('span',{class:'dot '+(d.offline?'off':online?'':'idle')}),status,
          online>0 && el('span',{class:'status-detail'},' · '+count),
          (online>0 || burn>0) && ' · '+rate)),
      el('div',{class:'network row',title:t('上次同步 ','Last sync ')+clock},
        icon('wifi',13),d.proxyActive?t('代理','Proxy'):t('直连','Direct'),el('span',{class:'sync-clock'},clock)),
      el('div',{class:'top-actions actions'},
        iconBtn(t('刷新','Refresh'),'refresh-cw',async()=>{await refresh(true); if (!state.data.offline) toast(t('已同步','Synced'));}),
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
  const open=[...view.querySelectorAll('details')].map(e=>e.open);
  const same=view.dataset.tab===state.tab;
  view.dataset.tab=state.tab;
  view.replaceChildren(state.tab==='pool'? dashboard(): renderWorkbench(state.tab));
  if(same && state.tab==='pool') view.querySelectorAll('details').forEach((e,i)=>{ if(open[i]!==undefined)e.open=open[i]; });
}

async function refresh(force=false,auto=false) {
  const id=++requestId;
  clearTimeout(timer);
  const before=state.data;
  const interval=Number(localStorage.getItem('interval') ?? 30);
  const remote=force || (Date.now()>=nextRemote && (interval || !before.lastSync));
  try {
    const snapshot=await api('overview',{force:!!force,localOnly:!remote});
    if(id!==requestId) return;
    state.data={...before,...snapshot};
    if(snapshot.lastSync && !snapshot.warming && remote) nextRemote=Date.now()+interval*1000;
    if(snapshot.cursor && !waiting) void listen();
    const sessionsUnchanged=JSON.stringify(before.sessions)===JSON.stringify(state.data.sessions);
    if(auto && ((state.tab==='console' && sessionsUnchanged) || view.querySelector('input:focus,textarea:focus,select:focus') ||
       JSON.stringify(before)===JSON.stringify(state.data))) top();
    else render();
  } catch(e) {
    state.data.offline=true;
    top();
    if(!auto) toast(e.message,'red');
  } finally {
    if(id===requestId) {
      const d=state.data;
      const live=d.sniper.status==='running' || totals().activeJobs>0 || d.sessions.length;
      const ms=d.warming || (!d.dormant && d.accounts.length && !d.lastSync)?1000:d.offline?8000:live?3000:interval?interval*1000:60000;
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
    !reply.events?.some(e=>e.type==='sniper_won' || e.type==='job_completed')) return;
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

// A single blocking local wait also catches jobs started by the CLI or Agent.
async function listen() {
  if(waiting) return;
  waiting=true;
  try {
    let cursor=state.data.cursor;
    while(cursor && !document.hidden) {
      const reply=await api('wait',{cursor,timeoutSec:25});
      cursor=reply.cursor;
      if(reply.events?.length || reply.status==='reset') {
        chime(reply);
        if(reply.status!=='reset') {
          for(const ev of reply.events||[]) {
            if(ev.type==='sniper_tier_limit' && ev.data) {
              const reason=ev.data.code==='TOO_MANY_ASSIGNMENTS'
                ? t('已达当前账号并发实例上限 (HTTP 412)','hit concurrent VM limit (HTTP 412)')
                : t('配额受限 (HTTP 400)','quota limited (HTTP 400)');
              toast('⚠️ '+(ev.data.label||ev.data.spec||'GPU')+' '+reason,'amber');
            }
          }
        }
        await refresh(false,true);
      }
    }
  } catch { setTimeout(listen,10000); }
  finally { waiting=false; }
}

Object.assign(state,{render,refresh,navigate,allocationFields});
window.sidecar?.onWorkspaceChange?.(uris=>{
  const first=uris?.find(uri=>uri.startsWith('file://'));
  state.workspace=first?decodeURIComponent(new URL(first).pathname):'';
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) refresh(false,true).then(listen);
});
applyTheme();
render();
refresh().then(listen);
