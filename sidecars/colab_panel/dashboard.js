import {state,t,el,icon,btn,iconBtn,pill,toggle,toast,api,mutate,openExternalUrl,confirmAction} from './ui.js';
import {openCreate,openSpecDetail,editAccount,login,driveConsent,specs,HARDWARE_SPECS,specLabel,rate,normalizeSpecToken} from './forms.js';

const row=(...kids)=>el('div',{class:'row'},kids);
const between=(...kids)=>el('div',{class:'between'},kids);
const stack=(...kids)=>el('div',{class:'stack'},kids);
const heading=(name,label,count)=>el('h2',{class:'row'},icon(name,18),label,count!=null && pill(count));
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
export function normalizeOrphanAccelerator(acc) {
  return normalizeSpecToken(acc);
}
function shortEndpoint(ep) {
  const str=String(ep||'');
  return str.length<=18 ? str : str.slice(0,8)+'…'+str.slice(-6);
}
function formatAccountDevices(a, acctSessions, acctOrphans) {
  const c=a.lastCcu;
  const byEndpoint=new Map();
  for(const s of acctSessions) byEndpoint.set(s.endpoint||s.id,normalizeOrphanAccelerator(s.accelerator));
  for(const o of acctOrphans) if(o.endpoint && !byEndpoint.has(o.endpoint)) byEndpoint.set(o.endpoint,normalizeOrphanAccelerator(o.accelerator));
  const known=[...byEndpoint.values()];
  const assignedCount=Math.max(Number(c?.assignmentsCount||0),known.length);
  if(assignedCount===0) return {assignedCount,label:'0 GPU'};
  let gpuCount=0, tpuCount=0, cpuCount=0;
  for(const acc of known) {
    if(acc==='CPU') cpuCount++;
    else if(acc==='V6E1' || acc==='V5E1') tpuCount++;
    else gpuCount++;
  }
  const unknownExtra=Math.max(0,assignedCount-known.length);
  if(tpuCount===0 && cpuCount===0) {
    if(gpuCount>0 || (c?.eligibleGpus?.length||0)>0) return {assignedCount,label:assignedCount+' GPU'};
    return {assignedCount,label:t(assignedCount+' 台实例',assignedCount+(assignedCount>1?' VMs':' VM'))};
  }
  if(unknownExtra===0) {
    const parts=[];
    if(gpuCount>0) parts.push(gpuCount+' GPU');
    if(tpuCount>0) parts.push(tpuCount+' TPU');
    if(cpuCount>0) parts.push(cpuCount+' CPU');
    return {assignedCount,label:parts.join(' · ')};
  }
  return {assignedCount,label:t(assignedCount+' 台实例',assignedCount+' VMs')};
}
function accountCard(a) {
  const c=a.lastCcu, gpu=c?.eligibleGpus||[], tpu=c?.eligibleTpus||[];
  const update=(patch)=>mutate('accounts/update',{accountId:a.id,...patch});
  const activate=()=>mutate('accounts/switch',{accountId:a.id});
  const low=balanceKnown(a)&&balance(a)<state.data.settings.lowBalanceCu;
  const acctSessions=(state.data.sessions||[]).filter(s=>s.accountId===a.id);
  const acctOrphans=(state.data.watchdogStatus?.orphans||[]).filter(o=>o.accountId===a.id);
  const {assignedCount,label:deviceLabel}=formatAccountDevices(a,acctSessions,acctOrphans);
  const atVmCap=assignedCount>=2;
  return el('article',{class:'card account stack'+(a.isActive?' current':'')},
    between(row(el('span',{class:'avatar'},(a.alias||a.email).slice(0,1).toUpperCase()),
      el('div',{},el('strong',{},a.alias||a.displayName||a.email),el('div',{class:'muted small',title:a.email},a.email))),
      a.isActive?pill(t('当前使用','Active'),'green'):a.frozen?pill(t('冻结','Frozen')):btn(t('切换','Switch'),null,activate)),
    between(el('div',{class:'account-value'},balanceKnown(a)?Number(balance(a)).toFixed(1):'—',note(' CU')),
      note(burn(a).toFixed(2)+' CU/hr · '+deviceLabel)),
    row(expiry(a.ledger),low&&pill(t('余额不足','Low balance'),'amber'),
      atVmCap&&pill(t('并行 '+assignedCount+' 台','Active · '+assignedCount+' VMs'),'blue')),
    el('details',{class:'eligible',dataset:{detailKey:'eligible:'+a.id}},el('summary',{},t('可用 GPU','Eligible GPUs')+' ('+gpu.length+') · TPU ('+tpu.length+')'),
      row([...gpu,...tpu].map(x=>pill(x,'blue')))),
    row(toggle(t('冻结','Freeze'),a.frozen,frozen=>update({frozen}))),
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
        el('span',{class:'stamp blue'},icon('user-plus',18)),
        el('div',{},el('strong',{},t('尚未连接账号','No account connected')),
          el('div',{class:'muted small'},t('导入 colab-cli 登录态或网页登录','Import colab-cli credentials or sign in')))),
      el('div',{class:'add-account-actions'},
        btn(t('导入凭据','Import CLI'),'cloud-download',importCli,'blue-btn'),
        btn(t('登录账号','Sign in'),'plus',login))));
}
function sniperErrorText(code) {
  const map={
    CAPACITY_UNAVAILABLE:t('算力池暂无空闲容量 (HTTP 503) · 建议继续排队或切换卡型','Pool at capacity (HTTP 503) · Keep queuing or switch tier'),
    QUOTA_OR_ENTITLEMENT_DENIED:t('当前账号暂无该规格配额权限 (HTTP 400)','Quota or entitlement denied (HTTP 400)'),
    TOO_MANY_ASSIGNMENTS:t('已达当前账号并发实例上限 (HTTP 412)','Concurrent VM limit reached (HTTP 412)'),
    AUTH_SCOPE_ERROR:t('凭据过期或权限不足，请重新导入或登录','Credentials expired; re-import or sign in'),
    RATE_LIMITED:t('请求触发频控 (HTTP 429)，自动退避重试中','Rate limited (HTTP 429); backing off'),
  };
  return map[code]||code;
}
export function sniperTargetIds(s=state.data.sniper) {
  const accounts=state.data.accounts||[];
  if(Array.isArray(s?.targetAccountIds) && s.targetAccountIds.length) {
    return new Set(s.targetAccountIds.filter(Boolean));
  }
  if(s?.accountId) return new Set([s.accountId]);
  const fromEvents=new Set();
  for(const x of s?.cappedSpecs||[]) if(x?.accountId) fromEvents.add(x.accountId);
  for(const l of s?.logs||[]) if(l?.accountId) fromEvents.add(l.accountId);
  if(fromEvents.size>0) return fromEvents;
  const activeAccount=accounts.find(a=>a.isActive);
  if(!s?.multiAccountRace && activeAccount) return new Set([activeAccount.id]);
  return new Set(accounts.filter(a=>!a.frozen).map(a=>a.id));
}

function inferCappedSpecs(s, targetIds=null) {
  if(Array.isArray(s.cappedSpecs) && s.cappedSpecs.length) {
    return targetIds?.size
      ? s.cappedSpecs.filter(x=>!x.accountId || targetIds.has(x.accountId))
      : s.cappedSpecs;
  }
  const out=new Map();
  for(const l of s.logs||[]) {
    if(targetIds?.size && l.accountId && !targetIds.has(l.accountId)) continue;
    const m=/^([^:]+):\s*(TOO_MANY_ASSIGNMENTS|QUOTA_OR_ENTITLEMENT_DENIED)\b/.exec(l.message||'');
    if(m) {
      const label=m[1].trim().replace(/ #\d+$/,'');
      out.set(label,{spec:label,label,code:m[2],accountId:l.accountId,flagship:true,waitingForSlot:false});
    }
  }
  return [...out.values()];
}

function sniperLaneChip(spec, s, isTopStage, running, targetIds) {
  const label=specLabel(spec);
  const st=s.specStates?.[spec];
  const capped=inferCappedSpecs(s,targetIds).find(x=>x.spec===spec || x.label===label);
  const status=st?.status || (capped
    ? (capped.waitingForSlot?'waiting_slot':capped.code==='TOO_MANY_ASSIGNMENTS'?'capped_412':'denied_400')
    : (running && isTopStage ? 'racing' : 'pending'));

  if(status==='won' || (s.wonSession && normalizeSpecToken(s.wonSession.accelerator)===spec)) {
    return el('span',{class:'sniper-chip won'},icon('check',12),label,el('em',{},t('命中','Won')));
  }
  if(status==='waiting_slot') {
    return el('span',{class:'sniper-chip capped'},icon('shield-alert',12),label,el('em',{},t('等空位','Wait slot')));
  }
  if(status==='capped_412') {
    return el('span',{class:'sniper-chip capped'},icon('shield-alert',12),label,el('em',{},'412'));
  }
  if(status==='denied_400') {
    return el('span',{class:'sniper-chip denied'},icon('circle-alert',12),label,el('em',{},'400'));
  }
  if(running && (status==='racing' || status==='capacity_503' || status==='rate_limited' || isTopStage)) {
    return el('span',{class:'sniper-chip racing'},el('span',{class:'dot'}),label,
      status==='capacity_503' && el('em',{},'503'));
  }
  return el('span',{class:'sniper-chip pending'},label);
}

export function describeSniperLimit(s, running=s?.status==='running', failed=s?.status==='failed', errText=s?.claimError||s?.lastError) {
  const targetIds=sniperTargetIds(s);
  const capped=inferCappedSpecs(s,targetIds);
  const has412=capped.some(x=>x.code==='TOO_MANY_ASSIGNMENTS') || errText==='TOO_MANY_ASSIGNMENTS';
  const has400=capped.some(x=>x.code==='QUOTA_OR_ENTITLEMENT_DENIED') || errText==='QUOTA_OR_ENTITLEMENT_DENIED';
  if(!capped.length && !has412 && !has400) return null;

  const allSessions=state.data.sessions||[];
  const managedOnline=allSessions.filter(x=>!targetIds.size || targetIds.has(x.accountId));
  const orphanOnline=(state.data.watchdogStatus?.orphans||[]).filter(x=>!targetIds.size || targetIds.has(x.accountId));
  const targetAccounts=(state.data.accounts||[]).filter(a=>targetIds.has(a.id));
  const unmanagedCount=Math.max(
    orphanOnline.length,
    targetAccounts.reduce((n,a)=>n+Math.max(0,Number(a.lastCcu?.assignmentsCount||0)-allSessions.filter(x=>x.accountId===a.id).length),0),
  );
  const targetBurn=targetAccounts.reduce((n,a)=>n+burn(a),0);
  const singleAcct=targetAccounts.length===1 ? (targetAccounts[0].alias||targetAccounts[0].displayName||targetAccounts[0].email) : '';

  const orphanSummary=orphanOnline.length
    ? orphanOnline.map(o=>{
        const accLbl=specLabel(normalizeOrphanAccelerator(o.accelerator));
        const epLbl=shortEndpoint(o.endpoint);
        return accLbl+(epLbl?' · '+epLbl:'');
      }).join(t('、',', ')) + (orphanOnline.length===1 && managedOnline.length===0 && targetBurn>0 ? ` · ${targetBurn.toFixed(2)} CU/hr` : '')
    : (targetBurn>0 ? `${targetBurn.toFixed(2)} CU/hr` : t(`${unmanagedCount} 台云端实例`,`${unmanagedCount} cloud VM(s)`));

  const capped412Labels=[...new Set(capped.filter(x=>x.code==='TOO_MANY_ASSIGNMENTS').map(x=>x.label))];
  const capped400Labels=[...new Set(capped.filter(x=>x.code==='QUOTA_OR_ENTITLEMENT_DENIED').map(x=>x.label))];
  const allSpecs=(s.specs||[]).map(specLabel);
  const stillOpenLabels=allSpecs.filter(lbl=>!capped412Labels.includes(lbl) && !capped400Labels.includes(lbl));

  let brief, detail;
  if(has412) {
    if(managedOnline.length===0 && unmanagedCount>0) {
      brief = running && stillOpenLabels.length
        ? t(`并发上限 (HTTP 412) · 当前账号有 ${unmanagedCount} 台云端未纳管实例，继续抢占 ${stillOpenLabels.join('/')}`,
            `VM cap (HTTP 412) · ${unmanagedCount} unmanaged cloud VM(s) on account; racing ${stillOpenLabels.join('/')}`)
        : t(`并发已达上限 (HTTP 412) · 当前账号有 ${unmanagedCount} 台云端未纳管实例占用槽位`,
            `Concurrent VM cap (HTTP 412) · ${unmanagedCount} unmanaged cloud VM(s) on this account`);
      const acctZh=singleAcct ? `账号 ${singleAcct} ` : '当前账号';
      const acctEn=singleAcct ? `Account ${singleAcct} ` : 'This account ';
      detail = t(
        `${acctZh}在面板内无已纳管实例，但在 Google Colab 网页端有 ${unmanagedCount} 台未纳管云端实例正在运行（${orphanSummary}），占用了该账号的并发槽位。请在下方未纳管云端实例卡片点击「接管」纳入面板，或点击「释放」腾出槽位。`,
        `${acctEn}has 0 panel-managed sessions, but has ${unmanagedCount} active VM(s) running in Google Colab web/Notebook (${orphanSummary}) occupying its concurrency slot. Click "Adopt" or "Stop" on the unmanaged cloud VM card below.`,
      );
    } else if(managedOnline.length>0) {
      const managedSummary=managedOnline.map(x=>x.hardware?.gpuName||specLabel(x.accelerator)).join(t('、',', '));
      const waitingSlot=Boolean(s.forJob || capped.some(x=>x.waitingForSlot));
      const requestedOnlyCpu=(s.specs||[]).length>0 && (s.specs||[]).every(sp=>normalizeSpecToken(sp)==='CPU');
      const extraZh=unmanagedCount>0 ? `，另有 ${unmanagedCount} 台云端未纳管实例（${orphanSummary}）` : '';
      const extraEn=unmanagedCount>0 ? `, plus ${unmanagedCount} unmanaged cloud VM(s) (${orphanSummary})` : '';
      if(requestedOnlyCpu) {
        brief = t('并发已达上限 (HTTP 412) · 已触及当前账号总实例上限，请释放闲置实例或切换账号',
                  'Concurrent VM cap (HTTP 412) · Account total VM cap reached; release an idle VM or switch account');
        detail = t(
          `当前目标账号在线 ${managedOnline.length} 台已纳管实例 (${managedSummary})${extraZh}，已达 Google Colab 当前单账号总并发实例上限 (HTTP 412)。请释放闲置实例或切换另一账号创建。`,
          `${managedOnline.length} active managed VM(s) on target account (${managedSummary})${extraEn}, reaching Google Colab's per-account total concurrent VM limit (HTTP 412). Release an idle VM or switch accounts.`,
        );
      } else {
        brief = running
          ? (stillOpenLabels.length
              ? (waitingSlot
                  ? t(`并发上限 (HTTP 412) · 继续抢占 ${stillOpenLabels.join('/')} 并每 15s 检测空位`,
                      `VM cap (HTTP 412) · Racing ${stillOpenLabels.join('/')} & checking slots every 15s`)
                  : t(`并发上限 (HTTP 412) · 自动跳过受限档并继续抢占 ${stillOpenLabels.join('/')}`,
                      `VM cap (HTTP 412) · Skipping capped tier & racing ${stillOpenLabels.join('/')}`))
              : t('并发已达上限 (HTTP 412) · 每 15s 自动检测空位',
                  'Concurrent VM cap (HTTP 412) · Auto-checking for freed slot every 15s'))
          : t('并发已达上限 (HTTP 412) · CPU 实例或多账号仍可并行创建',
              'Concurrent VM cap (HTTP 412) · CPU VMs or multi-account still available');
        detail = t(
          `当前目标账号在线 ${managedOnline.length} 张已纳管实例 (${managedSummary})${extraZh}。Colab Pro+ 宽松时段可并行 3–4 张 GPU，但在算力高峰或连续重度使用后 Google 会将单账号 GPU 总并发动态收紧为 1 张；CPU 实例（不占 GPU 槽位）或切换多账号仍可并行创建。`,
          `${managedOnline.length} active managed VM(s) on target account (${managedSummary})${extraEn}. Colab Pro+ allows up to 3–4 concurrent GPUs off-peak, but Google dynamically throttles total concurrent GPUs to 1 during peak load; CPU instances (0 GPU slots) or switching accounts can still run concurrently.`,
        );
      }
    } else {
      brief = running
        ? (stillOpenLabels.length
            ? t(`并发上限 (HTTP 412) · 继续抢占 ${stillOpenLabels.join('/')} 并每 15s 检测空位`,
                `VM cap (HTTP 412) · Racing ${stillOpenLabels.join('/')} & checking slots every 15s`)
            : t('并发已达上限 (HTTP 412) · 每 15s 自动检测空位',
                'Concurrent VM cap (HTTP 412) · Auto-checking for freed slot every 15s'))
        : t('并发已达上限 (HTTP 412) · 请刷新同步云端实例或启用多账号并发',
            'Concurrent VM cap (HTTP 412) · Refresh cloud VMs or enable multi-account race');
      const acctZh=singleAcct ? `Google Colab 对账号 ${singleAcct} 返回了并发实例上限 (HTTP 412)。` : 'Google Colab 对目标账号返回了并发实例上限 (HTTP 412)。';
      const acctEn=singleAcct ? `Google Colab returned HTTP 412 on account ${singleAcct}. ` : 'Google Colab returned HTTP 412 on the target account. ';
      detail = t(
        `${acctZh}该账号在面板内暂无已记录实例，请点击右上角刷新以同步云端状态，或启用多账号并发抢卡。`,
        `${acctEn}No panel sessions are recorded on this account; refresh cloud status or enable multi-account racing.`,
      );
    }
  } else {
    const who=capped400Labels.length ? capped400Labels.join('/') : 'GPU';
    brief = running && stillOpenLabels.length
      ? t(`${who} 配额受限 (HTTP 400) · 已跳过并继续抢占 ${stillOpenLabels.join(' → ')}`,
          `${who} quota cap (HTTP 400) · Skipped to ${stillOpenLabels.join(' → ')}`)
      : t(`${who} 暂不可分配 (HTTP 400) · 建议启用两阶段回退队列`,
          `${who} unavailable (HTTP 400) · Enable two-stage fallback queue`);
    detail = t('当前账号暂无该规格配额或当日旗舰额度已满。','Account lacks entitlement or reached daily flagship quota.');
  }
  return {has412,has400,brief,detail,targetIds,managedOnline,orphanOnline,unmanagedCount};
}

let limitHelpState = { key: null, open: null };
export function sniperLimitNotice(s, running, failed, errText) {
  const info=describeSniperLimit(s,running,failed,errText);
  if(!info) return null;
  const {has412,brief,detail,managedOnline,unmanagedCount}=info;
  const runKey=s.startedAt||'cur';
  const defaultOpen=!running && has412 && managedOnline.length===0 && unmanagedCount>0;
  const isOpen=limitHelpState.key===runKey && limitHelpState.open!=null ? limitHelpState.open : defaultOpen;

  return el('div',{class:'sniper-limit-strip'},
    el('div',{class:'between sniper-limit-row'},
      el('span',{class:'row sniper-limit-text'},icon('shield-alert',13),el('span',{},brief)),
      el('button',{
        type:'button',
        class:'help-tip-btn',
        title:detail,
        'aria-label':t('查看原因说明','View details'),
        onclick:()=>{ limitHelpState={key:runKey,open:!isOpen}; state.render(); },
      },icon('circle-help',13))),
    isOpen && el('div',{class:'sniper-limit-more muted small'},detail));
}

let dismissedSniperAt = (() => {
  try { return Number(typeof localStorage !== 'undefined' ? localStorage.getItem('dismissedSniperAt') : 0) || 0; }
  catch { return 0; }
})();
export function sniper() {
  const s=state.data.sniper;
  if(!['running','won','failed'].includes(s.status)) return null;
  if(s.status!=='running' && ((s.startedAt && s.startedAt<=dismissedSniperAt) || (!s.startedAt && dismissedSniperAt>0))) return null;
  if(s.status==='won' && (state.data.sessions.some(x=>x.id===s.wonSession?.id) ||
     state.data.jobs.some(j=>j.sessionId===s.wonSession?.id))) return null;
  const accounts=state.data.accounts||[];
  const activeAccount=accounts.find(a=>a.isActive);
  const targetIds=sniperTargetIds(s);
  if(s.status!=='running' && !s.multiAccountRace && activeAccount && targetIds.size>0 && !targetIds.has(activeAccount.id)) {
    return null;
  }
  const running=s.status==='running', failed=s.status==='failed';
  const errText=s.claimError||s.lastError;
  const capped=inferCappedSpecs(s,targetIds);
  const limitCard=sniperLimitNotice(s,running,failed,errText);
  const dismiss=!running && iconBtn(t('关闭提示','Dismiss'),'x',async()=>{
    const ts=Number(s.startedAt)>0 ? Number(s.startedAt) : Date.now();
    dismissedSniperAt=Math.max(dismissedSniperAt,ts);
    try { localStorage.setItem('dismissedSniperAt',String(dismissedSniperAt)); } catch {}
    state.data={
      ...state.data,
      sniper:{multiAccountRace:Boolean(s.multiAccountRace),status:'idle',accountId:null,targetAccountIds:[],logs:[]},
    };
    state.render();
    await api('sniper/dismiss',{startedAt:ts}).catch(()=>{});
    await state.refresh?.(false,true);
  });
  const tierMins=s.raceSpecs?.length>0 ? (s.fallbackStepMinutes??10) : (s.topTierMinutes??15);
  const stageBadge=s.stage==='concurrent_top_tier'
    ? t('并发 · '+fmtWait(s.topTierMinutes??15),'Race · '+fmtWait(s.topTierMinutes??15))
    : (s.mode==='fallback' && (s.specs?.length||0)>1)
      ? t('兜底 · '+fmtWait(tierMins)+'/档','Fallback · '+fmtWait(tierMins)+'/tier')
      : t('单卡 · '+fmtWait(s.topTierMinutes??15),'Strict · '+fmtWait(s.topTierMinutes??15));

  const targetAccount=targetIds.size===1 ? account([...targetIds][0]) : null;
  const targetBadge=s.multiAccountRace || targetIds.size>1
    ? pill(t('多号竞速','Multi-account'),'amber')
    : (accounts.length>1 && targetAccount
        ? el('span',{class:'pill sniper-acct-pill',title:targetAccount.email},
            targetAccount.alias||targetAccount.displayName||targetAccount.email)
        : null);

  const topSpecs=s.raceSpecs?.length>1 ? s.raceSpecs : (s.specs||[]);
  const fbSpecs=s.raceSpecs?.length>1 ? (s.fallbackSpecs||[]) : [];
  const laneNodes=[];
  topSpecs.forEach((sp,idx)=>{
    if(idx>0 && !(s.raceSpecs?.length>1)) laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
    laneNodes.push(sniperLaneChip(sp,s,s.stage==='concurrent_top_tier' || idx===0,running,targetIds));
  });
  if(fbSpecs.length) {
    laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
    fbSpecs.forEach((sp,idx)=>{
      if(idx>0) laneNodes.push(el('span',{class:'sniper-arrow'},'→'));
      laneNodes.push(sniperLaneChip(sp,s,false,running,targetIds));
    });
  }

  const elapsed=s.startedAt ? durationSec(Math.max(0,(Date.now()-s.startedAt)/1000)) : null;
  const statsParts=[];
  if(running) {
    statsParts.push((s.inFlight??0)+'/'+(s.concurrencyCap??1)+t(' 并发',' lanes'));
    statsParts.push('~'+((s.cadenceMs??500)/1000).toFixed(2)+'s');
  }
  statsParts.push((s.attempts||0)+t(' 次',' probes'));
  if(running && elapsed) statsParts.push(elapsed);
  if(running && s.nextRetryAt && !s.inFlight) {
    statsParts.push(t('等待 ','Wait ')+Math.max(0.1,((s.nextRetryAt-Date.now())/1000)).toFixed(1)+'s');
  }

  const titleText=running
    ? (capped.length && capped.length>=(s.specs?.length||1)
        ? t('等待并发槽位','Waiting for GPU slot')
        : t('高频并发抢卡中','High-speed GPU racing'))
    : failed
      ? ((errText==='TOO_MANY_ASSIGNMENTS' || errText==='QUOTA_OR_ENTITLEMENT_DENIED')
          ? t('已达并发/配额上限','Concurrency / quota limit')
          : t('抢卡未命中','Allocation unavailable'))
      : t('抢卡已完成','Allocated');

  return el('article',{class:'card stack sniper'+(failed?' sniper-failed':'')+(capped.length?' sniper-capped':'')},
    el('div',{class:'between sniper-head'},
      row(el('span',{class:'stamp '+(running?(capped.length?'amber':'blue'):failed?'amber':'green')},
            icon(capped.length || (failed && (errText==='TOO_MANY_ASSIGNMENTS'||errText==='QUOTA_OR_ENTITLEMENT_DENIED'))?'shield-alert':'zap',15)),
        el('strong',{class:'sniper-title'},titleText)),
      el('div',{class:'row sniper-head-actions'},
        running
          ? btn(t('停止','Stop'),'square',()=>mutate('sniper/stop'),'danger')
          : [failed&&btn(t('重配','Retry'),'refresh-cw',()=>openCreate(),'blue-btn'),dismiss])),
    el('div',{class:'between sniper-meta-bar'},
      el('div',{class:'row sniper-meta-pills'},pill(stageBadge,'blue'),targetBadge),
      note(statsParts.join(' · '))),
    el('div',{class:'sniper-lanes'},...laneNodes),
    limitCard,
    failed && errText && !limitCard &&
      el('div',{class:'sniper-note '+(s.lastError==='CAPACITY_UNAVAILABLE'?'amber':'red')},sniperErrorText(errText)),
    s.tosRequired&&!state.data.accounts.some(a=>a.hasAssigned)&&
      el('a',{
        class:'small',
        href:'https://colab.research.google.com/',
        onclick:e=>{ e.preventDefault(); void openExternalUrl('https://colab.research.google.com/'); },
      },icon('external-link',13),' ',t('首次使用请打开 Colab 网页同意服务条款','Open Colab once to accept ToS')),
    s.logs?.length>0 && el('details',{class:'sniper-logs',dataset:{detailKey:'sniper-logs'}},
      el('summary',{},t('探测日志','Probe log')+' ('+s.logs.length+')'),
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
    if(pending) {
      await api('runtimes/cancel-drive',p).catch(()=>{});
    }
    const res=await mutate('runtimes/mount-drive',{...p,refreshUrl:true});
    if(res?.mounted) toast(t('Google Drive 已挂载至 /content/drive','Google Drive mounted at /content/drive'));
    else if(res?.consentUrl) driveConsent(res);
  };
  if(mounted) {
    return el('div',{class:'runtime-drive mounted between'},
      row(icon('hard-drive',13),
        el('strong',{},'Drive'),
        el('span',{class:'mono drive-path'},s.drive?.path||'/content/drive')),
      btn(t('浏览','Browse'),'folder-open',()=>state.navigate('console',s.id,'/content/drive'),'ghost'));
  }
  if(pending) {
    const authBtn=btn(t('去授权','Authorize'),'external-link',mount,'blue-btn');
    authBtn.title=t('Colab 按单台实例隔离云盘授权：在此机网页允许一次后约 2 秒自动挂载（本机重启内核免重授）',
      'Colab isolates Drive auth per VM: approve once in browser to auto-mount in ~2s (persists across kernel restarts on this VM)');
    const cancelBtn=iconBtn(t('取消待授权提示','Cancel pending Drive auth'),'x',()=>mutate('runtimes/cancel-drive',p));
    return el('div',{class:'runtime-drive pending between'},
      row(icon('cloud-cog',13),el('strong',{},t('Drive 待此机授权','Drive awaiting VM auth'))),
      el('div',{class:'row drive-actions'},authBtn,cancelBtn));
  }
  const mountBtn=btn(t('挂载','Mount'),'plug-zap',mount,'blue-btn');
  mountBtn.title=t('挂载 Google Drive 至 /content/drive（Colab 按单台实例隔离授权，每台新实例首次挂载需网页确认一次）',
    'Mount Google Drive at /content/drive (Colab isolates Drive auth per VM; each new VM requires one browser approval)');
  return el('div',{class:'runtime-drive unmounted between'},
    row(icon('cloud',13),el('span',{class:'muted'},t('Drive 未挂载','Drive unmounted'))),
    mountBtn);
}

export function runtimeCard(s) {
  const a=account(s.accountId),h=s.hardware||{},p={sessionId:s.id};
  const acc=normalizeSpecToken(s.accelerator);
  const isCpu=acc==='CPU' && !h.gpuName;
  const isTpu=acc==='V6E1' || acc==='V5E1';
  const isNonGpu=isCpu || isTpu;
  const hasJob=state.data.jobs.some(j=>j.sessionId===s.id&&live(j));
  const busy=s.kernelState==='busy'||hasJob,n=Date.now(),keepMins=(state.data.settings.keepAliveSec||240)/60;
  const acctVmCount=(state.data.sessions||[]).filter(x=>x.accountId===s.accountId).length +
    (state.data.watchdogStatus?.orphans||[]).filter(o=>o.accountId===s.accountId &&
      !(state.data.sessions||[]).some(x=>x.accountId===s.accountId && x.endpoint===o.endpoint)).length;
  const cost=Number(a?.lastCcu?.assignmentsCount)===1 && acctVmCount<=1 && burn(a)>0 ? burn(a) : rate(acc,s.highMem);
  const mismatch=h.gpuName&&['T4','H100','A100','L4'].includes(acc)&&!h.gpuName.includes(acc);
  const cpuText=h.cpuUtilPct!=null
    ? (h.cpuCount?h.cpuCount+t(' 核 · ',' cores · '):'')+Math.min(100,Math.round(h.cpuUtilPct))+'%'
    : (h.cpuCount?h.cpuCount+t(' 核 · —',' cores · —'):'—');
  const stripTelemetry=isCpu
    ? (cpuText!=='—' ? 'CPU '+cpuText : 'CPU VM')
    : isTpu
      ? specLabel(acc)+' · TPU'
      : 'GPU '+(h.gpuUtilPct??'—')+'% · '+(h.gpuTempC??'—')+'°C'+(h.gpuPowerW!=null?' · '+h.gpuPowerW+'W':'');
  const cardTitle=(s.name && String(s.name).trim().toUpperCase()!=='NONE') ? s.name : specLabel(acc);
  const hwLine=[
    h.gpuName||(isCpu?'Colab x86_64 CPU VM':specLabel(acc)),
    h.vramTotalMb?Math.round(h.vramTotalMb/1024)+'\u00A0GB':null,
    s.highMem&&'High-RAM',
    !isNonGpu&&h.cudaVersion&&'CUDA\u00A0'+h.cudaVersion,
    h.pythonVersion&&'Python\u00A0'+h.pythonVersion,
  ].filter(Boolean).join(' · ');
  const diskKnown=h.diskTotalGb>0&&h.diskUsedGb!=null;
  const diskText=diskKnown
    ? t('磁盘 ','Disk ')+h.diskUsedGb.toFixed(1)+'/'+h.diskTotalGb.toFixed(1)+' GB ('+Math.min(100,Math.round(h.diskUsedGb/h.diskTotalGb*100))+'%)'
    : t('磁盘 —','Disk —');
  const stateLabel=s.kernelState==='busy'?t('内核忙碌','Kernel busy')
    :hasJob?t('运行任务中','Job running')
    :s.kernelState==='starting'?t('启动中','Starting')
    :t('空闲','Idle');
  const stateKind=s.kernelState==='busy'?'amber':hasJob?'green':s.kernelState==='starting'?'amber':'blue';
  const isPinned=Boolean(s.pinKeepAlive && (!(Number(s.pinUntil)>0) || n<Number(s.pinUntil)));
  const autoStopMins=Number(state.data.settings?.idleAutoStopMinutes)||0;
  const autoStopLbl=autoStopMins>=60 && autoStopMins%60===0 ? (autoStopMins/60)+'h' : autoStopMins+'m';
  const pinRemain=isPinned && Number(s.pinUntil)>n ? clock(Number(s.pinUntil)-n) : '';
  const keepToggle=autoStopMins>0
    ? toggle(
        isPinned
          ? (pinRemain
              ? t(`已锁保活 · 剩 ${pinRemain}`,`Pinned · ${pinRemain} left`)
              : t('已锁定持续保活 · 免闲置销毁','Pinned keepalive · no idle stop'))
          : t(`持续保活（默认闲置 ${autoStopLbl} 销毁）`,`Pin keepalive (${autoStopLbl} idle stop)`),
        isPinned,
        pinned=>mutate('runtimes/keepalive-toggle',{...p,pinKeepAlive:pinned,keepAlive:true}),
      )
    : toggle(
        keepMins+'m '+t('保活','Keepalive')+(s.lastCheckAt?' · '+Math.floor((n-s.lastCheckAt)/1000)+'s ✓':''),
        s.keepAlive,
        enabled=>mutate('runtimes/keepalive-toggle',{...p,enabled,...(enabled?{}:{pinKeepAlive:false})}),
      );
  return el('article',{class:'card runtime'},
    el('div',{class:'runtime-strip between '+(busy?'green':'blue')},
      row(el('span',{class:'dot'}),busy?t('在用','In use'):t('待用','Ready')),
      row(stripTelemetry,
        iconBtn(t('探测硬件','Probe hardware'),'refresh-cw',()=>mutate('runtimes/probe',p)))),
    el('div',{class:'stack runtime-body'},
      between(el('h3',{},cardTitle),pill(cost.toFixed(2)+' CU/hr','amber')),
      row(pill(a?.alias||a?.email),pill(s.endpoint)),
      hwLine,
      mismatch&&pill(t('实际硬件与请求不一致','Hardware mismatch'),'red'),s.probeError&&note(s.probeError),
      el('div',{class:'gauge-grid'},
        ...(!isNonGpu ? [
          gauge(t('显存','VRAM'),h.vramUsedMb,h.vramTotalMb,'#0284c7',1024),
          gauge('GPU',h.gpuUtilPct,100,'#10b981',0),
        ] : []),
        gauge('RAM',h.ramUsedMb,h.ramTotalMb,'#8b5cf6',1024),
        gauge('CPU',h.cpuUtilPct,100,'#f59e0b',0,cpuText)),
      between(
        el('span',{class:'muted small',title:fullLocalStamp(s.createdAt)},
          t('开机 ','Started ')+localStamp(s.createdAt)+' · '+t('已跑 ','Up ')+clock(n-s.createdAt)+' · '+t('空闲 ','Idle ')+clock(busy?0:n-s.lastActivityAt)),
        note(diskText)),
      between(keepToggle,pill(stateLabel,stateKind)),
      runtimeDriveRow(s,p),
      s.idleWarning&&pill(t('闲置消耗中','Idle burn'),'amber'),s.watchdogError&&note(s.watchdogError),
      el('div',{class:'actions runtime-actions'},
        btn(t('运行任务','Run job'),'play',()=>state.openTraining?.({sessionId:s.id}),'blue-btn'),
        btn(t('控制台','Console'),'terminal',()=>state.navigate('console',s.id)),
        btn(t('Colab','Colab'),'globe',async()=>{
          const {url}=await api('runtimes/web-url',p);
          await openExternalUrl(url);
        }),
        iconBtn(t('重启内核','Restart kernel'),'rotate-cw',async()=>{
          if(await confirmAction(t('重启将清空内存，继续？','Restart and lose kernel memory?'))) await mutate('console/restart-kernel',p);
        }),btn(t('释放','Release'),'square',()=>release(s),'danger'))));
}
function empty() {
  return el('div',{class:'card empty-machine between'},
    row(el('span',{class:'stamp blue'},icon('server',16)),
      el('div',{class:'empty-machine-text'},
        el('strong',{},t('暂无在线算力实例','No online runtimes')),
        note(t('按需抢卡或直接提交后台训练任务','Allocate a GPU or submit a background training job')))),
    btn(t('抢卡 / 新建','Allocate'),'zap',()=>openCreate(),'primary'));
}
function catalog() {
  return el('div',{class:'stack catalog'},
    between(heading('circuit-board',t('算力规格','Accelerators')),
      note(t('点击查看硬件参数与分配','Click for specs & allocation'))),
    el('div',{class:'spec-list spec-catalog-grid'},specs.map(s=>{
      const meta=HARDWARE_SPECS[s]||HARDWARE_SPECS.G4;
      return el('button',{
        type:'button',
        class:'card spec-tile',
        dataset:{spec:s},
        onclick:()=>openSpecDetail(s),
      },
        el('span',{class:'tile-stamp '+meta.kind},icon(meta.icon,17)),
        el('span',{class:'tile-body'},
          el('span',{class:'tile-row-1'},
            el('strong',{class:'tile-name'},specLabel(s)),
            el('span',{class:'tile-vram'},meta.tileMem)),
          el('span',{class:'tile-row-2'},
            el('span',{class:'tile-rate'},rate(s).toFixed(2)+' CU/h'),
            el('span',{class:'tile-arch'},'· '+t(...meta.tileArch)))),
        icon('chevron-right',14));
    })));
}
function unmanagedCard(o) {
  const acct=account(o.accountId);
  const normAcc=normalizeOrphanAccelerator(o.accelerator);
  const accKind=(normAcc==='V6E1'||normAcc==='V5E1')?'violet':normAcc==='CPU'?'':'blue';
  const isHighMem=/^(1|hm|high[_ -]?(mem(ory)?|ram))$/i.test(String(o.machineShape||'').trim());
  const acctVmCount=(state.data.sessions||[]).filter(x=>x.accountId===o.accountId).length +
    (state.data.watchdogStatus?.orphans||[]).filter(x=>x.accountId===o.accountId &&
      !(state.data.sessions||[]).some(s=>s.accountId===o.accountId && s.endpoint===x.endpoint)).length;
  const singleBurn=Number(acct?.lastCcu?.assignmentsCount||0)===1 && acctVmCount<=1 && burn(acct)>0 ? burn(acct) : 0;
  const acctLabel=acct?.alias||acct?.displayName||acct?.email||o.accountId;
  return el('article',{class:'card stack unmanaged-card'},
    el('div',{class:'between unmanaged-top'},
      row(
        el('span',{class:'pill amber unmanaged-badge'},el('span',{class:'dot amber-dot'}),t('未纳管云端实例','Unmanaged Cloud VM')),
        pill(specLabel(normAcc),accKind),
        isHighMem && pill('High-RAM')),
      singleBurn>0
        ? pill(singleBurn.toFixed(2)+' CU/hr','amber')
        : note(t('Colab 网页端运行中','Active in Colab web'))),
    el('div',{class:'between unmanaged-bottom'},
      el('div',{class:'row unmanaged-meta'},
        acctLabel && el('span',{class:'pill orphan-acct-pill',title:acct?.email||acctLabel},acctLabel),
        el('span',{class:'pill mono orphan-ep-pill',title:o.endpoint},o.endpoint)),
      el('div',{class:'row unmanaged-actions'},
        btn(t('接管','Adopt'),'link',()=>mutate('runtimes/adopt',{accountId:o.accountId,endpoint:o.endpoint}),'primary'),
        btn(t('释放','Stop'),'square',()=>release(o),'danger'))));
}

export function dashboard() {
  const {accounts,sessions,watchdogStatus:w,errors,offline}=state.data;
  const orphans=w?.orphans||[];
  const unsynced=accounts.map(a=>{
    const acctManagedCount=sessions.filter(s=>s.accountId===a.id).length;
    const acctOrphanCount=orphans.filter(o=>o.accountId===a.id).length;
    const missing=Number(a.lastCcu?.assignmentsCount||0)-(acctManagedCount+acctOrphanCount);
    return missing>0 ? {account:a,missing} : null;
  }).filter(Boolean);
  const unsyncedCount=unsynced.reduce((n,x)=>n+x.missing,0);
  const unsyncedNames=unsynced.map(x=>x.account.alias||x.account.displayName||x.account.email).join(t('、',', '));
  const activeAcct=accounts.find(a=>a.isActive)||accounts[0];
  const activeAcctDisplay=activeAcct
    ? (activeAcct.alias && activeAcct.alias!==activeAcct.email
        ? `${activeAcct.alias} (${activeAcct.email})`
        : (activeAcct.displayName && activeAcct.displayName!==activeAcct.email
            ? `${activeAcct.displayName} (${activeAcct.email})`
            : activeAcct.email))
    : '';
  const activeAcctLine=activeAcct && el('div',{class:'active-acct-line between'},
    el('span',{class:'row active-acct-main',title:activeAcctDisplay},
      el('span',{class:'dot'}),
      el('span',{class:'active-acct-prefix'},t('当前使用账号：','Active account: ')),
      el('span',{class:'active-acct-name'},activeAcctDisplay)),
    accounts.length>1 && el('button',{
      type:'button',
      class:'active-acct-jump',
      onclick:()=>document.querySelector('.pool')?.scrollIntoView({behavior:'smooth',block:'start'}),
    },t(`共 ${accounts.length} 个账号 · 切换`,`${accounts.length} accounts · Switch`)));
  return stack(
    offline&&el('div',{class:'warning row'},icon('triangle-alert',14),t('连接中断，当前为缓存快照','Disconnected · cached snapshot')),
    activeAcctLine,
    accounts.filter(a=>errors?.[a.id]).map(a=>el('div',{class:'warning row'},icon('circle-alert',14),a.email+': '+errors[a.id])),
    el('div',{class:'dashboard'+(!accounts.length?' needs-account':'')},pool(),metrics(),el('section',{class:'stack runtime-area'},sniper(),
      between(
        row(heading('server',t('算力实例','Runtimes'),sessions.length),
          orphans.length>0 && pill(orphans.length+t(' 未纳管',' unmanaged'),'amber')),
        (sessions.length>0 || orphans.length>0) && btn(t('新建','New'),'plus',()=>openCreate())),
      unsyncedCount>0 && el('div',{class:'unmanaged-sync-bar between'},
        el('span',{class:'row unmanaged-sync-text'},
          icon('cloud-download',14),
          el('span',{},t(`检测到 ${unsyncedNames} 有 ${unsyncedCount} 台云端实例待同步`,
            `${unsyncedCount} active cloud VM(s) on ${unsyncedNames} pending sync`))),
        btn(t('同步云端实例','Sync cloud VMs'),'refresh-cw',()=>state.refresh(true),'blue-btn')),
      orphans.map(unmanagedCard),
      sessions.length?el('div',{class:'runtime-grid'},sessions.map(runtimeCard)):(!orphans.length && empty()),
      catalog())));
}
