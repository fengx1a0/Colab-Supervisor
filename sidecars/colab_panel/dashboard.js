import {state,t,el,icon,btn,iconBtn,pill,toggle,toast,api,mutate,confirmAction,refresh} from './ui.js';
import {openCreate,editAccount,login,driveConsent,specs,specLabel,rate} from './forms.js';

const row=(...kids)=>el('div',{class:'row'},kids);
const between=(...kids)=>el('div',{class:'between'},kids);
const stack=(...kids)=>el('div',{class:'stack'},kids);
const heading=(name,label,count)=>el('h2',{class:'row'},icon(name,19),label,count!=null && pill(count));
const note=text=>el('span',{class:'muted small'},text);
const live=j=>!['failed','completed','cancelled'].includes(j.status);
const using=s=>s.kernelState==='busy' || state.data.jobs.some(j=>j.sessionId===s.id&&live(j));
const account=id=>state.data.accounts.find(a=>a.id===id);
const clock=ms=>{
  const m=Math.floor(Math.max(0,ms)/60000);
  return m>=60?Math.floor(m/60)+'h '+m%60+'m':m+'m';
};
const localStamp=ts=>{
  if(!Number.isFinite(ts)) return '—';
  const d=new Date(ts), p=n=>String(n).padStart(2,'0');
  const md=`${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return d.getFullYear()===new Date().getFullYear()?md:`${d.getFullYear()}-${md}`;
};
const fullLocalStamp=ts=>{
  if(!Number.isFinite(ts)) return '';
  const d=new Date(ts), p=n=>String(n).padStart(2,'0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const fmtWait=mins=>{
  const m=Number(mins||0);
  if(!(m>0)) return '0m';
  if(m<60) return Number(m.toFixed(1))+'m';
  const h=Math.floor(m/60), rem=Math.round(m%60);
  return rem?h+'h '+rem+'m':h+'h';
};
const burn=a=>Number(a?.lastCcu?.consumptionRateHourly||0);
const balance=a=>a?.lastCcu?.currentBalance;
const expiry=l=>l?.expiresAt ? pill(Number(l.expiringCu).toFixed(1)+' CU · '+l.daysLeft+t(' 天后到期','d left'),'amber'):null;
export function totals() {
  const {accounts,sessions,jobs,watchdogStatus:w}=state.data;
  const sum=key=>accounts.reduce((n,a)=>n+Number(a.lastCcu?.[key]||0),0);
  const online=Math.max(sessions.length+(w.orphans?.length||0),sum('assignmentsCount'));
  const busy=sessions.filter(using).length;
  return {online,busy,ready:online-busy,burn:sum('consumptionRateHourly'),
    balance:sum('currentBalance'),activeJobs:jobs.filter(live).length};
}

function verification(result) {
  const results=Array.isArray(result)?result:[result];
  const failures=results.filter(x=>!x.verifiedClean);
  if(failures.length) throw Error(t('未能确认全部释放：','Unverified shutdown: ')+
    failures.map(x=>x.error||x.endpoint||x.sessionId).join(', '));
  toast(t('已核实实例释放','Shutdown verified'));
}
export async function stopAll(accountId) {
  const a=account(accountId);
  const scope=a?.email||t('所有账号','all accounts');
  if(await confirmAction(scope+t('：停止抢卡、取消训练并释放全部实例，包括未托管实例？',': stop allocation, cancel jobs and terminate all VMs, including unmanaged ones?'))) {
    verification(await mutate('runtimes/stop-all',{force:true,accountId}));
  }
}
async function release(s) {
  if(await confirmAction(t('确认释放实例？未保存的文件和内存将丢失。','Terminate this VM? Unsaved files and memory will be lost.')+' '+s.endpoint)) {
    verification(await mutate('runtimes/stop',{sessionId:s.id,endpoint:s.endpoint,accountId:s.accountId}));
  }
}
function kpi(name,label,kind,value,unit,caption) {
  return el('article',{class:'card kpi'},row(el('span',{class:'stamp '+kind},icon(name,18)),label),
    el('div',{class:'value'},value,el('span',{class:'unit'},unit)),caption);
}
function metrics() {
  const {accounts,watchdogStatus:w,settings}=state.data;
  const {balance,burn,busy,ready}=totals();
  const first=accounts.map(a=>a.ledger).filter(l=>l?.expiresAt).sort((a,b)=>a.daysLeft-b.daysLeft)[0];
  const warn=(w.idleWarnings?.length||0)+(w.orphans?.length||0);
  return el('div',{class:'metrics'},
    kpi('wallet',t('总算力余额','CU balance'),'blue',accounts.some(a=>balanceKnown(a))?balance.toFixed(1):'—','CU',
      expiry(first)||note(t('暂无到期额度','No scheduled expiry'))),
    kpi('flame',t('当前消耗速率','Burn rate'),'amber',burn.toFixed(2),'CU/hr',
      note(burn?t('预计可跑 ','Approx. ')+(balance/burn).toFixed(1)+' h':t('暂无消耗','No consumption'))),
    kpi('cpu',t('在线算力卡','Online devices'),'violet',busy,t(' 在用',' busy'),
      note(ready+t(' 张待用',' ready'))),
    kpi('shield-check',t('守护与防空烧','Idle guard'),warn?'amber':'green',
      warn?t('需关注','Alert'):t('健康','Healthy'),'',
      note(warn?warn+t(' 个告警',' warnings'):((settings.keepAliveSec||240)/60)+'m '+t('保活 ','pulse ')+(settings.keepAlive===false?'OFF':'ON'))));
}
const balanceKnown=a=>balance(a)!=null;
function accountCard(a) {
  const c=a.lastCcu, gpu=c?.eligibleGpus||[], tpu=c?.eligibleTpus||[];
  const update=(patch)=>mutate('accounts/update',{accountId:a.id,...patch});
  const activate=()=>mutate('accounts/switch',{accountId:a.id});
  const low=balanceKnown(a)&&balance(a)<state.data.settings.lowBalanceCu;
  const acctSessions=state.data.sessions.filter(s=>s.accountId===a.id);
  const assignedCount=Math.max(c?.assignmentsCount||0,acctSessions.length);
  const atVmCap=assignedCount>=2;
  return el('article',{class:'card account stack'+(a.isActive?' current':'')},
    between(row(el('span',{class:'avatar'},(a.alias||a.email).slice(0,1).toUpperCase()),
      el('div',{},el('strong',{},a.alias||a.displayName||a.email),el('div',{class:'muted small',title:a.email},a.email))),
      a.isActive?pill(t('当前使用','Active'),'green'):a.frozen?pill(t('冻结','Frozen')):btn(t('切换','Switch'),null,activate)),
    between(el('div',{class:'account-value'},balanceKnown(a)?Number(balance(a)).toFixed(1):'—',note(' CU')),
      note(burn(a).toFixed(2)+' CU/hr · '+assignedCount+' GPU')),
    row(expiry(a.ledger),low&&pill(t('余额不足','Low balance'),'amber'),
      atVmCap&&pill(t('并发已达 '+assignedCount+' 张（旗舰上限）','At VM cap · '+assignedCount+' active'),'amber')),
    el('details',{class:'eligible'},el('summary',{},t('可用 GPU','Eligible GPUs')+' ('+gpu.length+') · TPU ('+tpu.length+')'),
      row([...gpu,...tpu].map(x=>pill(x,'blue')))),
    row(toggle(t('冻结','Freeze'),a.frozen,frozen=>update({frozen})),
      toggle(t('新卡自动挂 Drive','Auto-mount Drive'),a.autoMountDrive!==false,autoMountDrive=>update({autoMountDrive}))),
    between(btn(t('账本与别名','Ledger & alias'),'calendar-clock',()=>editAccount(a),'ghost'),
      iconBtn(t('删除账号','Delete account'),'trash-2',async()=>{
        if(await confirmAction(t('从本机移除账号 ','Remove local account ')+a.email+'?')) await mutate('accounts/delete',{accountId:a.id});
      })));
}
function pool() {
  const {accounts}=state.data;
  const importCli=async()=>{ await mutate('accounts/import-colab-cli'); toast(t('已导入','Imported')); };
  return el('aside',{class:'stack pool'},
    between(heading('users',t('账号池','Accounts'),accounts.length),
      accounts.length>0 && row(
        iconBtn(t('导入 colab-cli 凭据','Import colab-cli login'),'cloud-download',importCli),
        btn(t('新账号','Add'),'plus',login,'ghost'))),
    accounts.map(accountCard),
    !accounts.length && el('div',{class:'card stack add-account'},
      el('div',{class:'no-account'},
        el('span',{class:'stamp blue'},icon('user-plus',22)),
        el('div',{},el('strong',{},t('尚未连接账号','No account connected')),
          el('div',{class:'muted small'},t('导入本机 colab-cli 登录态或授权 Google 账号','Import local colab-cli credentials or sign in')))),
      btn(t('一键导入 colab-cli 凭据','Import colab-cli login'),'cloud-download',importCli,'blue-btn'),
      btn(t('登录新账号','Sign in with Google'),'plus',login)));
}
function sniperErrorText(code) {
  const map={
    CAPACITY_UNAVAILABLE:t('当前规格算力池暂无空闲容量（HTTP 503），建议切换卡型或继续后台排队','Requested accelerator pool is currently at capacity (HTTP 503). Retry or choose another tier.'),
    QUOTA_OR_ENTITLEMENT_DENIED:t('当前账号暂无该规格配额或套餐权限（HTTP 400）','Quota or subscription entitlement denied for this accelerator (HTTP 400).'),
    TOO_MANY_ASSIGNMENTS:t('触发 Google Colab「会话太多」并发限制（HTTP 412）：即使在 Pro+ 下，高峰或连续高负载时段单账号 GPU 总并发也会被动态收紧为 1–4 张','Concurrent session limit reached on Google Colab (HTTP 412 / Too many sessions). Even on Pro+, Google dynamically throttles concurrent GPUs during peak load.'),
    AUTH_SCOPE_ERROR:t('登录凭据过期或权限不足，请重新导入或登录','Credentials expired or missing scopes. Re-import or sign in again.'),
    RATE_LIMITED:t('请求过于频繁（HTTP 429），请稍候再试','Rate limited by Colab (HTTP 429). Wait before retrying.'),
  };
  return map[code]||code;
}
function inferCappedSpecs(s) {
  if(Array.isArray(s.cappedSpecs) && s.cappedSpecs.length) return s.cappedSpecs;
  const out=new Map();
  for(const l of s.logs||[]) {
    const m=/^([^:]+):\s*(TOO_MANY_ASSIGNMENTS|QUOTA_OR_ENTITLEMENT_DENIED)\b/.exec(l.message||'');
    if(m) {
      const label=m[1].trim().replace(/ #\d+$/,'');
      out.set(label,{spec:label,label,code:m[2],flagship:true,waitingForSlot:false});
    }
  }
  return [...out.values()];
}

function sniperLaneChip(spec, s, isTopStage, running) {
  const label=specLabel(spec);
  const st=s.specStates?.[spec];
  const capped=inferCappedSpecs(s).find(x=>x.spec===spec || x.label===label);
  const status=st?.status || (capped
    ? (capped.waitingForSlot?'waiting_slot':capped.code==='TOO_MANY_ASSIGNMENTS'?'capped_412':'denied_400')
    : (running && isTopStage ? 'racing' : 'pending'));

  if(status==='won' || s.wonSession?.accelerator===spec) {
    return el('span',{class:'sniper-chip won'},icon('check',12),label,el('em',{},t('已命中','Won')));
  }
  if(status==='waiting_slot') {
    return el('span',{class:'sniper-chip capped'},icon('shield-alert',12),label,el('em',{},t('并发上限·等空位','At cap · waiting')));
  }
  if(status==='capped_412') {
    return el('span',{class:'sniper-chip capped'},icon('shield-alert',12),label,el('em',{},t('并发已满 (412)','VM cap (412)')));
  }
  if(status==='denied_400') {
    return el('span',{class:'sniper-chip denied'},icon('circle-alert',12),label,el('em',{},t('配额上限 (400)','Quota cap (400)')));
  }
  if(running && (status==='racing' || status==='capacity_503' || status==='rate_limited' || isTopStage)) {
    return el('span',{class:'sniper-chip racing'},el('span',{class:'dot'}),label,
      status==='capacity_503' && el('em',{},t('排队中','Queuing')));
  }
  return el('span',{class:'sniper-chip pending'},label);
}

function sniperLimitNotice(s, running, failed, errText) {
  const capped=inferCappedSpecs(s);
  const has412=capped.some(x=>x.code==='TOO_MANY_ASSIGNMENTS') || errText==='TOO_MANY_ASSIGNMENTS';
  const has400=capped.some(x=>x.code==='QUOTA_OR_ENTITLEMENT_DENIED') || errText==='QUOTA_OR_ENTITLEMENT_DENIED';
  if(!capped.length && !has412 && !has400) return null;

  const online=state.data.sessions||[];
  const onlineSummary=online.map(x=>x.hardware?.gpuName||specLabel(x.accelerator)).join(t('、', ', '));
  const capped412Labels=[...new Set(capped.filter(x=>x.code==='TOO_MANY_ASSIGNMENTS').map(x=>x.label))];
  const capped400Labels=[...new Set(capped.filter(x=>x.code==='QUOTA_OR_ENTITLEMENT_DENIED').map(x=>x.label))];
  const allSpecs=(s.specs||[]).map(specLabel);
  const stillOpenLabels=allSpecs.filter(lbl=>!capped412Labels.includes(lbl) && !capped400Labels.includes(lbl));
  const had503=(s.logs||[]).some(l=>l.message?.includes('CAPACITY_UNAVAILABLE'));

  let headline, detail;
  if(has412) {
    const who=capped412Labels.length ? capped412Labels.join(' / ') : t('所选 GPU','Requested GPUs');
    headline=t(`并发会话上限提醒：${who} 触发 Colab「会话太多」限制 (HTTP 412)`,
               `Session cap: ${who} hit Colab "Too many sessions" limit (HTTP 412)`);
    const capReason=online.length===1
      ? t(`当前账号已有 1 张实例在线运行（${onlineSummary}）。即使在 Colab Pro+ 下（宽松时段最多可并行 A100×2 + H100 + G4 共 3–4 张），Google 后端在算力高峰或连续重度使用后也会将该账号跨型号 GPU 总并发动态收紧为 1 张（此时网页端同样提示“会话太多”，换 L4 / T4 也会报 412，仅 CPU / TPU 可并存）。`,
          `Account has 1 active VM (${onlineSummary}). Even on Colab Pro+ (up to 3–4 GPUs off-peak), Google dynamically throttles total concurrent GPUs to 1 during peak demand or after heavy usage (blocking L4/T4 too; only CPU/TPU can coexist). `)
      : online.length>1
        ? t(`当前账号已有 ${online.length} 张实例在线运行（${onlineSummary}），已触及当前时段 Colab Pro+ 动态并发槽位上限（满状态最多 3–4 张）。`,
            `Account has ${online.length} active VMs (${onlineSummary}), reaching Colab Pro+'s current dynamic concurrency cap (up to 3–4 off-peak). `)
        : t('当前账号已触及 Google Colab「会话太多」并发上限（HTTP 412）。',
            'Account hit Google Colab concurrent session ceiling (HTTP 412). ');
    if(running) {
      detail=capReason +
        (stillOpenLabels.length
          ? t(`系统已保持 ${stillOpenLabels.join(' / ')} 继续高频抢占，并每 15 秒自动检测在跑任务是否完成释放槽位。`,
              `Continuing to race ${stillOpenLabels.join(' / ')} while checking every 15s for a freed VM slot.`)
          : t('抢卡器正每 15 秒自动等待在跑任务完成释放空位；若急需多卡并行，可开启「多账号并发抢卡」或先释放空闲实例。',
              'Checking every 15s for a running task to finish and free a slot; use Multi-account race if you need immediate parallel GPUs.'));
    } else {
      detail=capReason +
        (had503 && stillOpenLabels.length
          ? t(`同轮探测中 ${stillOpenLabels.join(' / ')} 处于算力池满载 (HTTP 503)。建议等待在跑实例完成后自动接力，或开启多账号并发抢卡。`,
              `Meanwhile ${stillOpenLabels.join(' / ')} reported pool capacity full (HTTP 503). Wait for an active VM to finish or enable Multi-account race.`)
          : t('请等待在跑训练任务完成后自动释放槽位，或开启「多账号并发抢卡」。',
              'Wait for running training tasks to finish and free a slot, or enable Multi-account race.'));
    }
  } else {
    const who=capped400Labels.length ? capped400Labels.join(' / ') : t('所选旗舰卡','Requested flagship GPU');
    headline=t(`旗舰卡配额提醒：${who} 暂不可分配 (HTTP 400)`, `Quota alert: ${who} unavailable on this account (HTTP 400)`);
    detail=running && stillOpenLabels.length
      ? t(`当前账号对该规格配额已达上限或套餐受限，已自动跳过并继续抢占 ${stillOpenLabels.join(' → ')}。`,
          `Quota or plan limit reached for ${who}; automatically skipped to ${stillOpenLabels.join(' → ')}.`)
      : t('当前账号暂无该旗舰卡配额或当日旗舰额度已达上限，建议开启默认两阶段回退（含 A100 40G / L4 / T4 兜底）。',
          'Quota or daily flagship limit reached. Use the two-stage fallback queue (with A100 40G / L4 / T4).');
  }

  return el('div',{class:'sniper-limit-box stack'},
    row(icon('shield-alert',16),el('strong',{},headline)),
    el('p',{class:'small'},detail));
}

let dismissedSniperAt=0;
function sniper() {
  const s=state.data.sniper;
  if(!['running','won','failed'].includes(s.status)) return null;
  if(s.status!=='running' && s.startedAt && s.startedAt<=dismissedSniperAt) return null;
  if(s.status==='won' && (state.data.sessions.some(x=>x.id===s.wonSession?.id) ||
     state.data.jobs.some(j=>j.sessionId===s.wonSession?.id))) return null;
  const running=s.status==='running', failed=s.status==='failed';
  const errText=s.claimError||s.lastError;
  const capped=inferCappedSpecs(s);
  const limitCard=sniperLimitNotice(s,running,failed,errText);
  const dismiss=!running && iconBtn(t('关闭提示','Dismiss'),'x',()=>{ dismissedSniperAt=s.startedAt||Date.now(); state.render(); });
  const stageBadge=s.stage==='concurrent_top_tier'
    ? t('旗舰并发 · '+fmtWait(s.topTierMinutes??15),'Top-tier · '+fmtWait(s.topTierMinutes??15))
    : s.mode==='fallback'
      ? t('逐级兜底 · '+fmtWait(s.fallbackStepMinutes??10)+'/档','Fallback · '+fmtWait(s.fallbackStepMinutes??10)+'/tier')
      : t('指定单卡 · '+fmtWait(s.topTierMinutes??15),'Strict · '+fmtWait(s.topTierMinutes??15));

  const topSpecs=s.raceSpecs?.length>1 ? s.raceSpecs : (s.specs||[]);
  const fbSpecs=s.raceSpecs?.length>1 ? (s.fallbackSpecs||[]) : [];
  const laneNodes=[];
  topSpecs.forEach((sp,idx)=>{
    if(idx>0 && !(s.raceSpecs?.length>1)) laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
    laneNodes.push(sniperLaneChip(sp,s,s.stage==='concurrent_top_tier' || idx===0,running));
  });
  if(fbSpecs.length) {
    laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
    fbSpecs.forEach((sp,idx)=>{
      if(idx>0) laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
      laneNodes.push(sniperLaneChip(sp,s,false,running));
    });
  }

  const elapsed=s.startedAt ? durationSec(Math.max(0,(Date.now()-s.startedAt)/1000)) : null;
  const statsParts=[];
  if(running) {
    statsParts.push((s.inFlight??0)+'/'+(s.concurrencyCap??1)+t(' 路并发',' lanes'));
    statsParts.push('~'+((s.cadenceMs??500)/1000).toFixed(2)+'s'+t(' 步调',' cadence'));
  }
  statsParts.push((s.attempts||0)+t(' 次探测',' probes'));
  if(running && elapsed) statsParts.push(elapsed);
  if(running && s.nextRetryAt && !s.inFlight) {
    statsParts.push(t('等待 ','Wait ')+Math.max(0.1,((s.nextRetryAt-Date.now())/1000)).toFixed(1)+'s');
  }

  const titleText=running
    ? (capped.length && capped.length>=(s.specs?.length||1)
        ? t('旗舰卡等待并发槽位中','Waiting for active GPU slot')
        : t('高频并发抢卡中','High-speed GPU racing'))
    : failed
      ? ((errText==='TOO_MANY_ASSIGNMENTS' || errText==='QUOTA_OR_ENTITLEMENT_DENIED')
          ? t('抢卡触发账号并发/配额上限','Account GPU limit reached')
          : t('本轮抢卡未命中','Allocation unavailable'))
      : t('抢卡已完成','Allocated');

  return el('article',{class:'card stack sniper'+(failed?' sniper-failed':'')+(capped.length?' sniper-capped':'')},
    between(
      row(el('span',{class:'stamp '+(running?(capped.length?'amber':'blue'):failed?'amber':'green')},
            icon(capped.length || (failed && (errText==='TOO_MANY_ASSIGNMENTS'||errText==='QUOTA_OR_ENTITLEMENT_DENIED'))?'shield-alert':'zap',16)),
        el('strong',{},titleText),
        pill(stageBadge,'blue'),
        s.multiAccountRace&&pill(t('多号并发','Multi-account'),'amber')),
      running
        ? btn(t('停止抢卡','Stop'),'square',()=>mutate('sniper/stop'),'danger')
        : row(failed&&btn(t('重新配置','Reconfigure'),'refresh-cw',()=>openCreate(),'blue-btn'),dismiss)),
    el('div',{class:'sniper-lanes-bar between'},
      el('div',{class:'sniper-lanes'},...laneNodes),
      note(statsParts.join(' · '))),
    limitCard,
    failed && errText && !limitCard &&
      el('div',{class:'sniper-note '+(s.lastError==='CAPACITY_UNAVAILABLE'?'amber':'red')},sniperErrorText(errText)),
    s.tosRequired&&!state.data.accounts.some(a=>a.hasAssigned)&&
      el('a',{class:'small',href:'https://colab.research.google.com/',target:'_blank',rel:'noopener'},
        icon('external-link',13),' ',t('首次使用请先打开 Colab 网页同意服务条款','First-time account: open Colab once to accept ToS')),
    s.logs?.length>0 && el('details',{class:'sniper-logs'},
      el('summary',{},t('查看探测日志','Probe log')+' ('+s.logs.length+')'),
      el('pre',{},s.logs.map(l=>new Date(l.ts).toTimeString().slice(0,8)+'  '+l.message).join('\n'))));
}

function durationSec(sec) {
  const n=Math.max(0,Math.floor(sec));
  const m=Math.floor(n/60), s=String(n%60).padStart(2,'0');
  return m>=60 ? Math.floor(m/60)+':'+String(m%60).padStart(2,'0')+':'+s : String(m).padStart(2,'0')+':'+s;
}
function gauge(label,used,total,color,divisor=1,customText=null) {
  const known=total>0&&used!=null;
  const pct=known?Math.min(100,Math.round(used/total*100)):0;
  const text=customText??(!known?'—':(divisor?(used/divisor).toFixed(1)+' / '+(total/divisor).toFixed(1)+' GB · ':'')+pct+'%');
  return el('div',{class:'gauge'},between(el('strong',{},label),note(text)),
    el('div',{class:'rail'},el('div',{style:{width:pct+'%',background:color}})));
}
function runtimeDriveRow(s, p) {
  const h=s.hardware||{};
  const mounted=Boolean(s.drive?.mounted || h.driveMounted);
  const pending=state.data.pendingDrive?.find(c=>c.sessionId===s.id);
  const mount=async()=>{
    if(pending) { driveConsent(pending); return; }
    const res=await mutate('runtimes/mount-drive',p);
    if(res?.mounted) toast(t('Google Drive 已自动挂载至 /content/drive','Google Drive mounted at /content/drive'));
    else if(res?.consentUrl) driveConsent(res);
  };
  if(mounted) {
    return el('div',{class:'runtime-drive mounted between'},
      row(icon('hard-drive',15),
        el('strong',{},t('Google Drive 已挂载','Google Drive mounted')),
        el('span',{class:'mono drive-path'},s.drive?.path||'/content/drive')),
      btn(t('浏览文件','Browse'),'folder-open',()=>state.navigate('console',s.id,'/content/drive'),'ghost'));
  }
  if(pending) {
    return el('div',{class:'runtime-drive pending between'},
      row(icon('cloud-cog',15),
        el('div',{},
          el('strong',{},t('Drive 等待网页授权','Drive awaiting consent')),
          note(t(' · 授权后自动完成挂载',' · Auto-mounts once approved')))),
      btn(t('前往授权','Authorize'),'external-link',()=>driveConsent(pending),'blue-btn'));
  }
  return el('div',{class:'runtime-drive unmounted between'},
    row(icon('cloud',15),
      el('div',{},
        el('strong',{},t('Google Drive 未挂载','Google Drive not mounted')),
        note(s.drive?.needsAuth
          ? t(' · 授权一次后新卡全自动挂载',' · Authorize once for auto-mount')
          : ' · /content/drive'))),
    btn(t('一键挂载','Mount'),'plug-zap',mount,'blue-btn'));
}

function runtimeCard(s) {
  const a=account(s.accountId),h=s.hardware||{},p={sessionId:s.id};
  const hasJob=state.data.jobs.some(j=>j.sessionId===s.id&&live(j));
  const busy=s.kernelState==='busy'||hasJob,n=Date.now(),keepMins=(state.data.settings.keepAliveSec||240)/60;
  const cost=a?.lastCcu?.assignmentsCount===1?burn(a):rate(s.accelerator,s.highMem);
  const mismatch=h.gpuName&&['T4','H100','A100','L4'].includes(s.accelerator)&&!h.gpuName.includes(s.accelerator);
  const cpuText=h.cpuUtilPct!=null
    ? (h.cpuCount?h.cpuCount+t(' 核 · ',' cores · '):'')+Math.min(100,Math.round(h.cpuUtilPct))+'%'
    : (h.cpuCount?h.cpuCount+t(' 核 · —',' cores · —'):'—');
  const diskKnown=h.diskTotalGb>0&&h.diskUsedGb!=null;
  const diskText=diskKnown
    ? t('磁盘 ','Disk ')+h.diskUsedGb.toFixed(1)+'/'+h.diskTotalGb.toFixed(1)+' GB ('+Math.min(100,Math.round(h.diskUsedGb/h.diskTotalGb*100))+'%)'
    : t('磁盘 —','Disk —');
  const stateLabel=s.kernelState==='busy'?t('内核忙碌','Kernel busy')
    :hasJob?t('后台训练中','Job running')
    :s.kernelState==='starting'?t('内核启动中','Kernel starting')
    :t('空闲','Idle');
  const stateKind=s.kernelState==='busy'?'amber':hasJob?'green':s.kernelState==='starting'?'amber':'blue';
  return el('article',{class:'card runtime'},
    el('div',{class:'runtime-strip between '+(busy?'green':'blue')},
      row(el('span',{class:'dot'}),busy?t('在用','In use'):t('待用','Ready')),
      row('GPU '+(h.gpuUtilPct??'—')+'% · '+(h.gpuTempC??'—')+'°C'+(h.gpuPowerW!=null?' · '+h.gpuPowerW+'W':''),
        iconBtn(t('探测硬件','Probe hardware'),'refresh-cw',()=>mutate('runtimes/probe',p)))),
    el('div',{class:'stack runtime-body'},
      between(el('h3',{},s.name||s.accelerator),pill(cost.toFixed(2)+' CU/hr','amber')),
      row(pill(a?.alias||a?.email),pill(s.endpoint)),
      [h.gpuName||s.accelerator,h.vramTotalMb?Math.round(h.vramTotalMb/1024)+'\u00A0GB':null,s.highMem&&'High-RAM',h.cudaVersion&&'CUDA\u00A0'+h.cudaVersion,h.pythonVersion&&'Python\u00A0'+h.pythonVersion].filter(Boolean).join(' · '),
      mismatch&&pill(t('实际硬件与请求不一致','Hardware mismatch'),'red'),s.probeError&&note(s.probeError),
      el('div',{class:'gauge-grid'},gauge(t('显存','VRAM'),h.vramUsedMb,h.vramTotalMb,'#0284c7',1024),gauge('GPU',h.gpuUtilPct,100,'#10b981',0),
        gauge('RAM',h.ramUsedMb,h.ramTotalMb,'#8b5cf6',1024),gauge('CPU',h.cpuUtilPct,100,'#f59e0b',0,cpuText)),
      between(
        el('span',{class:'muted small',title:fullLocalStamp(s.createdAt)},
          t('开机 ','Started ')+localStamp(s.createdAt)+' · '+t('已跑 ','Up ')+clock(n-s.createdAt)+' · '+t('空闲 ','Idle ')+clock(busy?0:n-s.lastActivityAt)),
        note(diskText)),
      between(toggle(keepMins+'m '+t('保活','Keepalive')+(s.lastCheckAt?' · '+Math.floor((n-s.lastCheckAt)/1000)+'s ✓':''),
        s.keepAlive,enabled=>mutate('runtimes/keepalive-toggle',{...p,enabled})),
        pill(stateLabel,stateKind)),
      runtimeDriveRow(s,p),
      s.idleWarning&&pill(t('闲置消耗中','Idle burn'),'amber'),s.watchdogError&&note(s.watchdogError),
      el('div',{class:'actions runtime-actions'},
        btn(t('Colab 网页','Open Colab'),'globe',async()=>{
          const {url}=await api('runtimes/web-url',p);
          window.open(url,'_blank','noopener,noreferrer');
        }),
        btn(t('控制台','Console'),'terminal',()=>state.navigate('console',s.id)),
        iconBtn(t('重启内核','Restart kernel'),'rotate-cw',async()=>{
          if(await confirmAction(t('重启将清空内存，继续？','Restart and lose kernel memory?'))) await mutate('console/restart-kernel',p);
        }),btn(t('释放实例','Release'),'square',()=>release(s),'danger'))));
}
function empty() {
  return el('div',{class:'card empty-machine'},el('img',{src:globalThis.__CB_ASSETS__?.hardware||'/hardware.svg',alt:'',width:240,height:108}),
    el('h3',{},t('暂无在线实例','No online runtimes')),
    btn(t('新建算力实例','Create runtime'),'plus',()=>openCreate(),'primary'));
}
function catalog() {
  return el('div',{class:'stack catalog'},between(heading('circuit-board',t('算力规格','Accelerators')),note(t('参考消耗 · CU/hr','Estimate · CU/hr'))),
    el('div',{class:'spec-list'},specs.map((s,i)=>el('button',{type:'button',class:'card rate-tile',onclick:()=>openCreate(s)},
      el('span',{class:'stamp '+([4,7].includes(i)?'violet':i===8?'amber':'blue')},icon([4,7].includes(i)?'layers':i===8?'cpu':'circuit-board',18)),
      el('span',{},el('strong',{},specLabel(s)),note(rate(s).toFixed(2)+' CU/hr')),icon('chevron-right',14)))));
}
export function dashboard() {
  const {accounts,sessions,watchdogStatus:w,errors,pendingDrive,offline}=state.data;
  const alerts=accounts.filter(a=>!a.isActive&&burn(a)>0).map(a=>
    el('div',{class:'warning between'},row(icon('triangle-alert'),a.alias||a.email,burn(a).toFixed(2)+' CU/hr'),
      row(!a.frozen&&btn(t('切换','Switch'),null,()=>mutate('accounts/switch',{accountId:a.id})),
        btn(t('停止该账号','Stop account'),'square',()=>stopAll(a.id),'danger'))));
  return stack(offline&&el('div',{class:'warning'},t('连接中断，当前为缓存快照','Disconnected · cached snapshot')),
    alerts,...(pendingDrive||[]).map(c=>{
      const target=sessions.find(s=>s.id===c.sessionId);
      return el('div',{class:'card drive-banner between'},
        row(el('span',{class:'stamp blue'},icon('cloud-cog',17)),
          el('div',{},
            el('strong',{},t('Google Drive 授权待确认','Google Drive authorization pending')+(target?' · '+(target.name||target.accelerator):'')),
            el('div',{class:'muted small'},t('在浏览器允许一次后将自动完成挂载，后续新实例均全自动静默挂载','Approve once in browser to auto-complete mounting; future VMs mount silently')))),
        btn(t('打开授权页','Authorize Drive'),'external-link',()=>driveConsent(c),'primary'));
    }),
    accounts.filter(a=>errors?.[a.id]).map(a=>el('div',{class:'warning'},a.email+': '+errors[a.id])),
    el('div',{class:'dashboard'+(!accounts.length?' needs-account':'')},pool(),metrics(),el('section',{class:'stack runtime-area'},sniper(),
      between(heading('server',t('算力实例','Runtimes'),sessions.length),sessions.length>0&&
        btn(t('新建','New'),'plus',()=>openCreate())),
      w.orphans?.map(o=>el('div',{class:'warning between'},t('未托管实例 · ','Unmanaged · ')+o.endpoint,
        row(btn(t('接管','Adopt'),'link',()=>mutate('runtimes/adopt',{accountId:o.accountId,endpoint:o.endpoint}),'primary'),
          btn(t('释放','Stop'),'square',()=>release(o),'danger')))),
      sessions.length?el('div',{class:'runtime-grid'},sessions.map(runtimeCard)):empty(),
      catalog())));
}
