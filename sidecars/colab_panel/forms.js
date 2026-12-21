import {state,t,el,btn,icon,iconBtn,pill,drawer,field,toggle,toast,api,mutate,refresh,confirmAction} from './ui.js';

const active=()=>state.data.accounts.find(a=>a.isActive);
const section=(title,...children)=>el('section',{class:'form-section stack'},el('h3',{},title),children);
const number=(value,min=0,max=undefined,step=1)=>el('input',{type:'number',value,min,...(max!=null?{max}:{}),step,required:true});
const select=(value,choices)=>el('select',{value},Object.entries(choices).map(([value,label])=>el('option',{value},label)));
const switcher=(label,checked,onchange)=>{
  const node=toggle(label,checked,onchange);
  return {node,input:node.querySelector('input')};
};
const columns=(...fields)=>el('div',{class:'fields'},fields);
const link=(label,href)=>el('a',{class:'btn primary',href,target:'_blank',rel:'noopener noreferrer'},icon('external-link'),label);
export const specs=['H100','A100_80G','G4','A100_40G','V6E1','L4','T4','V5E1','CPU'];
const labels={H100:'H100',A100_80G:'A100 80G',G4:'G4',A100_40G:'A100 40G',V6E1:'v6e-1',L4:'L4',T4:'T4',V5E1:'v5e-1',CPU:'CPU',A100:'A100'};
export const specLabel=s=>labels[s]||s;
const memory=['80 GB','80 GB High-RAM','96 GB','40 GB','TPU v6e','24 GB','16 GB','TPU v5e','x86'];
const fixed=['H100','A100_80G','A100_40G','G4','L4','V6E1','V5E1'];
const highMemFixed=['H100','G4','L4','V6E1','V5E1'];
const fallbackRates=[29.4,13.1,12.35,9.59,3.43,2.73,1.32,3.43,0.07];
export const rate=(spec,hm=false)=>{
  if(spec==='A100_80G') return state.data.prices?.A100?.[1] ?? 13.1;
  if(spec==='A100_40G') return state.data.prices?.A100?.[0] ?? 9.59;
  return state.data.prices?.[spec]?.[Number(highMemFixed.includes(spec)||hm)] ?? fallbackRates[specs.indexOf(spec)] ?? 0;
};

export function allocationFields(context='create',preset) {
  const {settings:s}=state.data, q=s.sniper || {};
  const topSet=new Set(['H100','A100_80G','G4','A100']);
  const tpuSet=new Set(['V6E1','V5E1']);
  const defaultChain=['H100','A100_80G','G4','A100_40G','V6E1','L4','T4','V5E1'];
  let selected=preset||s.defaultAccelerator||'H100';
  const savedChain=q.specs?.length>1
    ? q.specs.flatMap(x=>x==='A100'?['A100_80G','A100_40G']:[x])
    : [...defaultChain];
  const chain=[...new Set(savedChain)];
  const initialMode=preset?'strict':(q.mode||'fallback');
  const mode=select(initialMode,{
    fallback:t('旗舰并发抢占 + 按序逐级兜底 (默认)','Top-tier parallel race + sequential fallback (default)'),
    strict:t('死磕指定单卡','Strict · single card only'),
    ...(context==='create'?{now:t('单次立即建机 · 不排队','Create once · no retry')}:{})
  });
  const initialTpu=q.tpuPolicy||(typeof q.includeTpu==='boolean'?(q.includeTpu?'include':'exclude'):'auto');
  const tpu=select(initialTpu,{
    auto:t('根据当前任务自动抉择 (默认)','Auto-decide by current task (default)'),
    include:t('放入 TPU 队列 (v6e-1 / v5e-1)','Include TPU in queue (v6e-1 / v5e-1)'),
    exclude:t('不放入 TPU (仅 NVIDIA GPU)','Exclude TPU (NVIDIA GPU only)')
  });
  const grid=el('div',{class:'spec-grid'}),preview=el('div',{class:'cost-preview'}),
    capAlert=el('div',{class:'alloc-warn stack',hidden:true}),
    order=el('div',{class:'chain'}),stageHint=el('div',{class:'small muted'}),hint=el('small',{class:'muted'});
  const hm=switcher('High-RAM',!!q.highMem,draw);
  const initTopMin=q.topTierMinutes??(q.perSpecWaitSec?+(q.perSpecWaitSec/60).toFixed(2):15);
  const initStepMin=q.fallbackStepMinutes??(q.fallbackStepWaitSec?+(q.fallbackStepWaitSec/60).toFixed(2):10);
  const topMin=number(initTopMin,0.01,null,'any'),stepMin=number(initStepMin,0.01,null,'any'),
    poll=number(q.pollIntervalSec??0.5,0.25,300,0.05),
    workers=number(q.singleSpecWorkers??2,1,4,1),min=number(q.minVramGb??0,0,1024,0.5);
  const race=switcher(t('多账号并发抢卡','Race across accounts'),!!q.multiAccountRace);
  const topLabel=el('span',{},t('H100 + A100 80G + G4 抢占时长 (分钟)','H100 + A100 80G + G4 duration (min)'));
  const stepField=field(t('后续其他卡单档时长 (分钟)','Each fallback tier duration (min)'),stepMin);
  const tpuField=field(t('是否将 TPU (v6e-1 / v5e-1) 放入队列','Include TPU (v6e-1 / v5e-1) in queue'),tpu);
  const chainGroup=el('div',{class:'stack'},
    el('strong',{},t('抢占阶段与兜底顺序','Stages & fallback order')),stageHint,order);
  const queue=el('div',{class:'stack'},
    columns(el('label',{class:'field'},topLabel,topMin),stepField),
    tpuField,
    chainGroup,
    columns(field(t('高频探测步调 (s)','Probe cadence (s)'),poll),
      field(t('单卡并发路数','Workers / spec'),workers)),
    race.node);
  function effectiveChain() {
    if(mode.value!=='fallback') return [selected];
    if(tpu.value==='exclude') return chain.filter(s=>!tpuSet.has(s));
    if(tpu.value==='include') {
      const out=[...chain];
      if(!out.includes('V6E1')) {
        const i40=out.indexOf('A100_40G'), iL4=out.indexOf('L4');
        if(i40>=0) out.splice(i40+1,0,'V6E1');
        else if(iL4>=0) out.splice(iL4,0,'V6E1');
        else out.push('V6E1');
      }
      if(!out.includes('V5E1')) out.push('V5E1');
      return out;
    }
    return [...chain];
  }
  function draw() {
    const fallback=mode.value==='fallback', a=active(), c=a?.lastCcu;
    const eff=effectiveChain();
    const head=fallback?(eff[0]||chain[0]):selected;
    hm.input.disabled=fixed.includes(head);
    if (hm.input.disabled) hm.input.checked=false;
    hint.textContent=hm.input.disabled?t('该规格内存档位已固定','Memory shape is fixed for this tier'):'';
    chainGroup.hidden=!fallback;
    stepField.hidden=!fallback;
    tpuField.hidden=!fallback;
    topLabel.textContent=fallback
      ? t('H100 + A100 80G + G4 并发时长 (分钟)','H100 + A100 80G + G4 race (min)')
      : t('指定单卡抢占时长 (分钟)','Single-card queue duration (min)');
    queue.hidden=mode.value==='now';
    grid.replaceChildren(...specs.map((spec,i)=>{
      const index=eff.indexOf(spec);
      const chosen=fallback?index>=0:selected===spec;
      const baseAcc=spec.startsWith('A100')?'A100':spec;
      const eligible=spec==='CPU'?true:(spec.startsWith('V')?c?.eligibleTpus:c?.eligibleGpus)?.includes(baseAcc);
      return el('button',{type:'button',class:'spec'+(chosen?' chosen':''),'aria-pressed':String(chosen),onclick:()=>{
        if (!fallback) selected=spec;
        else {
          if(tpuSet.has(spec) && tpu.value==='exclude') tpu.value='include';
          const ci=chain.indexOf(spec);
          if(ci<0) chain.push(spec);
          else if(chain.length>1) chain.splice(ci,1);
        }
        draw();
      }},el('div',{class:'between'},el('strong',{},specLabel(spec)),fallback&&chosen?pill(index+1,'blue'):chosen&&icon('check',14)),
      el('small',{},memory[i]),el('span',{},rate(spec,hm.input.checked).toFixed(2)+' CU/h'),
      eligible!=null && pill(eligible?t('可用','Eligible'):t('配额待确认','Check quota'),eligible?'green':'amber'));
    }));
    let lead=0;
    while(fallback && lead<eff.length && topSet.has(eff[lead])) lead++;
    const par=lead>=2?eff.slice(0,lead):[], seq=lead>=2?eff.slice(lead):eff;
    const tm=+topMin.value||15, sm=+stepMin.value||10;
    const totalMin=fallback?(par.length?tm+seq.length*sm:eff.length*tm):tm;
    stageHint.textContent=fallback
      ? (par.length
          ? t('阶段 1 并发 (','Stage 1 parallel (')+tm+t(' 分钟)：','m): ')+par.map(specLabel).join(' + ')+
            (seq.length?t('  →  阶段 2 逐级兜底 (每档 ','  →  Stage 2 fallback (')+sm+t(' 分钟)：','m each): ')+
              seq.map(x=>specLabel(x)+(tpuSet.has(x)&&tpu.value==='auto'?t('(自动)','(auto)'):'')).join(' → '):'')+
            t(' · 总上限 ',' · Total ')+Number(totalMin.toFixed(2))+t(' 分钟',' min')
          : t('逐级尝试 (每档 ','Sequential (')+sm+t(' 分钟)：','m): ')+eff.map(specLabel).join(' → '))
      : '';
    order.replaceChildren(...eff.map((spec,i)=>el('div',{class:'row'},
      (par.length && i<lead?'⚡ ':'')+(i+1)+'. '+specLabel(spec)+' ('+(par.length&&i<lead?tm:sm)+'m'+
      (tpuSet.has(spec)&&tpu.value==='auto'?t(' · 按任务自动',' · auto'):'')+')',
      i>0&&iconBtn(t('上移','Move up'),'arrow-up',()=>{
        const ci=chain.indexOf(spec), pi=chain.indexOf(eff[i-1]);
        if(ci>=0&&pi>=0){[chain[ci],chain[pi]]=[chain[pi],chain[ci]];draw();}
      }),
      i<eff.length-1&&iconBtn(t('下移','Move down'),'arrow-down',()=>{
        const ci=chain.indexOf(spec), ni=chain.indexOf(eff[i+1]);
        if(ci>=0&&ni>=0){[chain[ci],chain[ni]]=[chain[ni],chain[ci]];draw();}
      }))));
    const cost=rate(head,hm.input.checked);
    preview.replaceChildren(el('strong',{},(par.length?par.map(specLabel).join(' + '):specLabel(head))+' · '+cost.toFixed(2)+' CU/hr'),
      el('span',{},c?.currentBalance!=null?t('预计可跑 ','Approx. ')+(c.currentBalance/cost).toFixed(1)+' h':
        t('余额未知','Balance unavailable')));

    if(context==='settings') {
      capAlert.hidden=true;
    } else {
      const acctSessions=(state.data.sessions||[]).filter(x=>a && x.accountId===a.id);
      const activeCount=Math.max(c?.assignmentsCount||0,acctSessions.length);
      const wantsGpu=eff.some(sp=>sp!=='CPU' && !tpuSet.has(sp));
      const wantsFlagship=eff.some(sp=>topSet.has(sp) || sp==='A100_40G');
      const ineligibleFlagships=(c?.eligibleGpus?.length)
        ? eff.filter(sp=>(topSet.has(sp)||sp==='A100_40G') && !c.eligibleGpus.includes(sp.startsWith('A100')?'A100':sp))
        : [];
      if(activeCount>=1 && wantsGpu && !race.input.checked) {
        const activeNames=acctSessions.map(x=>x.hardware?.gpuName||specLabel(x.accelerator)).join(t('、', ', '));
        capAlert.hidden=false;
        capAlert.replaceChildren(
          el('div',{class:'row'},icon('shield-alert',15),
            el('strong',{},t(`并发槽位提示：当前账号已有 ${activeCount} 张实例在线`,`Concurrency notice: ${activeCount} VM(s) currently active`))),
          el('span',{class:'small'},t(
            (activeNames?`在线实例：${activeNames}。`:'')+'Colab Pro+ 宽松时段最多可并行 3–4 张旗舰 GPU（A100×2 + H100 + G4），但在高峰期或重度负载后 Google 后端可能动态限流至 1 张并返回 HTTP 412（会话太多）。提交后若遇 412 将每 15 秒自动等待在跑任务释放槽位。',
            (activeNames?`Active: ${activeNames}. `:'')+'Colab Pro+ allows up to 3–4 concurrent GPUs off-peak, but Google dynamically throttles concurrent GPUs down to 1 during peak demand (HTTP 412). Submitting will wait every 15s for a freed slot if capped.',
          )));
      } else if(wantsFlagship && ineligibleFlagships.length>0) {
        const names=[...new Set(ineligibleFlagships.map(specLabel))].join(' / ');
        capAlert.hidden=false;
        capAlert.replaceChildren(
          el('div',{class:'row'},icon('shield-alert',15),
            el('strong',{},t(`旗舰卡配额提示：${names} 当前不在账号可用列表中`,`Quota notice: ${names} not in account eligible list`))),
          el('span',{class:'small'},fallback
            ? t('抢占时若触发配额上限 (HTTP 400)，系统将自动跳过并继续抢占队列中其余可用卡型。','If quota is denied (HTTP 400), Sniper will automatically skip to remaining fallback tiers.')
            : t('死磕单卡模式下若该卡无配额将直接失败，建议切换为“旗舰并发 + 逐级兜底”模式。','Strict mode will fail immediately if quota is denied; consider switching to Fallback mode.')));
      } else {
        capAlert.hidden=true;
      }
    }
  }
  mode.onchange=draw;
  tpu.onchange=draw;
  race.input.addEventListener('change',draw);
  topMin.oninput=draw;
  stepMin.oninput=draw;
  draw();
  const node=el('div',{class:'stack'},capAlert,field(t('分配模式','Allocation mode'),mode),grid,
    el('div',{class:'row'},hm.node,hint),preview,queue,field(t('最低显存防暗降 (GB)','Minimum VRAM (GB)'),min));
  return {node,read:()=>{
    const eff=effectiveChain();
    return {
      mode:mode.value, specs:mode.value==='fallback'?eff:[selected], raceTopTier:mode.value==='fallback',
      tpuPolicy:tpu.value,
       ...(tpu.value==='include'?{includeTpu:true}:tpu.value==='exclude'?{includeTpu:false}:{}),
      highMem:selected==='A100_80G'?true:selected==='A100_40G'?false:hm.input.checked,
      minVramGb:+min.value,
      topTierMinutes:+topMin.value, fallbackStepMinutes:+stepMin.value,
      pollIntervalSec:+poll.value, singleSpecWorkers:+workers.value,
      multiAccountRace:mode.value!=='now' && race.input.checked
    };
  }};
}

export function openCreate(preset) {
  const alloc=allocationFields('create',preset);
  const name=el('input',{placeholder:'GPU 01'}),cwd=el('input',{value:'/content'}),
    packages=el('input',{placeholder:'torch, transformers'}),startup=el('textarea',{placeholder:'!nvidia-smi',rows:3});
  const drive=switcher(t('自动挂载 Google Drive','Mount Google Drive'),active()?.autoMountDrive!==false),
    env=switcher(t('自动注入密钥库环境变量','Inject vault environment'),true);
  const advanced=el('details',{},el('summary',{},t('高级启动配置','Advanced startup')),
    el('div',{class:'stack'},field(t('实例名称','Session name'),name),field(t('工作目录','Working directory'),cwd),
      field(t('预装依赖 (uv)','Install packages (uv)'),packages),field(t('启动命令 · Python / !shell','Startup · Python / !shell'),startup),
      drive.node,env.node));
  drawer(t('抢卡 / 新建','Allocate compute'),[alloc.node,advanced],t('确认分配','Confirm allocation'),async()=>{
    const {mode,...config}=alloc.read();
    if(!active() && !config.multiAccountRace) throw Error(t('请先登录并选择账号','Sign in and select an account first'));
    const spec=config.specs[0];
    if(!await confirmAction(t('即将启动计费实例：','Start billed compute: ')+config.specs.join(' → ')+
      ' · '+rate(spec,config.highMem).toFixed(2)+' CU/hr?')) return false;
    const options={...config,name:name.value,cwd:cwd.value,packages:packages.value.split(',').map(s=>s.trim()).filter(Boolean),
      startupCode:startup.value,mountDrive:drive.input.checked,...(!env.input.checked?{secretKeys:[]}:{})};
    if(mode==='now') await mutate('runtimes/create',{...options,accelerator:spec});
    else await mutate('sniper/start',{...options,mode,autoClaim:true});
    state.navigate('pool');
  });
}

export function login() {
  const alias=el('input',{placeholder:t('可选','Optional')}),custom=el('textarea',{placeholder:'client_secret.json',rows:3}),
    code=el('textarea',{rows:3,required:true,placeholder:t('粘贴授权码或回调网址','Paste authorization code or redirect URL')});
  const auth=el('div',{class:'stack'});
  let flow;
  const start=btn(t('生成 Google 授权链接','Get Google authorization link'),'key-round',async()=>{
    flow=await api('accounts/oauth-start',{alias:alias.value,customClientConfig:custom.value.trim()||undefined});
    auth.replaceChildren(link(t('打开 Google 授权','Open Google consent'),flow.authUrl));
    alias.disabled=custom.disabled=true;
  });
  const file=el('input',{type:'file',accept:'.json',onchange:async()=>{custom.value=await file.files[0].text();}});
  drawer(t('登录新账号','Sign in'),[
    field(t('账号别名','Alias'),alias),el('details',{},el('summary',{},t('自定义 OAuth 客户端','Custom OAuth client')),file,custom),
    section(t('1 · 授权 Google','1 · Authorize Google'),start,auth),field(t('2 · 授权码','2 · Authorization code'),code)
  ],t('完成登录','Finish sign-in'),async()=>{
    if(!flow) throw Error(t('请先生成授权链接','Get an authorization link first'));
    await mutate('accounts/oauth-complete',{flowId:flow.flowId,code:code.value.trim()});
  });
}

export function driveConsent(challenge) {
  const statusLine=el('div',{class:'drive-watch row'},
    icon('loader',14),
    el('span',{},t('打开网页同意授权后，后台每 2 秒自动检测并完成挂载，无需手动回点确认','Once approved in browser, mounting finishes automatically within ~2s')));
  const openBtn=btn(t('打开 Google Drive 授权页面','Open Google Drive consent page'),'external-link',()=>{
    window.open(challenge.consentUrl,'_blank','noopener,noreferrer');
    statusLine.lastChild.textContent=t('已打开浏览器，正在自动等待授权完成…','Browser opened — waiting to auto-complete mount…');
  },'primary');
  const card=el('div',{class:'drive-consent-box stack'},
    el('div',{class:'between'},
      el('strong',{},t('一次授权 · 后续新卡全自动挂载','Authorize Once · Auto-Mount Future GPUs')),
      pill(t('自动检测中','Auto-detecting'),'blue')),
    el('p',{class:'muted small'},t(
      'Google Colab DriveFS 需要一次会话级网页确认。授权生效期内，所有新抢占的算力实例在启动时都会全自动静默挂载至 /content/drive。',
      'Colab DriveFS requires a one-time web session confirmation. While active, every newly sniped GPU mounts /content/drive silently on startup.',
    )),
    openBtn,
    statusLine);
  const panel=drawer(t('Google Drive 授权与自动挂载','Google Drive Auto-Mount'),[card],
    t('我已完成授权，立即检测','Authorized, check now'),async()=>{
      await mutate('runtimes/complete-drive',{sessionId:challenge.sessionId,msgId:challenge.msgId});
      toast(t('Google Drive 已挂载至 /content/drive','Google Drive mounted at /content/drive'));
    });
  const watch=setInterval(async()=>{
    try {
      await state.refresh(false,true);
      const s=state.data.sessions?.find(x=>x.id===challenge.sessionId);
      const stillPending=state.data.pendingDrive?.some(c=>c.sessionId===challenge.sessionId);
      if(s?.drive?.mounted || (!stillPending && s?.hardware?.driveMounted)) {
        clearInterval(watch);
        panel.close();
        toast(t('Google Drive 已自动挂载至 /content/drive','Google Drive mounted at /content/drive'));
      }
    } catch {}
  },1800);
  panel.addEventListener('close',()=>clearInterval(watch),{once:true});
}

function grants(a) {
  const day=number(a.billingDay||1,1,31),amount=number(a.monthlyGrantCu??0,0,1e7,0.01);
  return {node:section(t('算力发放计划','CU grants'),columns(field(t('每月发放日','Billing day'),day),
    field(t('每月额度 (CU)','Monthly CU'),amount)),el('div',{class:'actions'},[100,300,500].map(n=>
      btn(n+' CU',null,()=>{amount.value=n;})))),read:()=>({billingDay:+day.value,monthlyGrantCu:+amount.value})};
}
export function editAccount(a) {
  const alias=el('input',{value:a.alias}),g=grants(a),rows=el('div',{class:'stack'});
  const entries=new Map();
  function add(b={}) {
    const amount=number(b.amountCu??100,0.01,1e7,0.01),note=el('input',{value:b.note||''});
    const start=el('input',{type:'date',required:true,value:(b.grantedAt||new Date().toISOString()).slice(0,10)});
    const end=el('input',{type:'date',value:b.expiresAt?.slice(0,10)||''});
    const row=el('div',{class:'stack batch'},columns(field('CU',amount),field(t('备注','Note'),note),
      field(t('发放日期','Granted'),start),field(t('到期日期 · 默认 90 天','Expires · 90d default'),end)),
      btn(t('删除批次','Remove batch'),'trash-2',()=>{entries.delete(row);row.remove();},'ghost'));
    entries.set(row,()=>({id:b.id,amountCu:+amount.value,grantedAt:start.value,expiresAt:end.value||undefined,note:note.value}));
    rows.append(row);
  }
  a.customBatches?.forEach(add);
  drawer(t('账号与算力账本','Account & ledger'),[a.email,field(t('别名','Alias'),alias),g.node,
    section(t('自定义 CU 批次','Custom CU batches'),rows,btn(t('添加批次','Add grant'),'plus',()=>add()))],
    t('保存','Save'),()=>mutate('accounts/update-billing',{accountId:a.id,alias:alias.value,...g.read(),
      customBatches:[...entries.values()].map(read=>read())}));
}

function detectHostTheme() {
  const bg=getComputedStyle(document.documentElement).getPropertyValue('--background')?.trim()||'';
  if(bg) {
    const probe=document.createElement('span');
    probe.style.cssText='position:absolute;visibility:hidden;color:var(--background)';
    document.documentElement.append(probe);
    const nums=(getComputedStyle(probe).color.match(/[\d.]+/g)||[]).map(Number);
    const colorFn=getComputedStyle(probe).color.startsWith('color(');
    probe.remove();
    if(nums.length>=3) {
      const scale=colorFn?1:255;
      const [r,g,b]=nums.slice(0,3).map(v=>v/scale);
      return (0.2126*r+0.7152*g+0.0722*b)<0.5?'dark':'light';
    }
  }
  return matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
}
export function applyTheme() {
  const mode=localStorage.getItem('theme')||'light';
  const resolved=mode==='host'?detectHostTheme():mode;
  if(document.documentElement.dataset.theme!==resolved) document.documentElement.dataset.theme=resolved;
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change',applyTheme);
if(typeof MutationObserver==='function') {
  new MutationObserver(()=>{ if((localStorage.getItem('theme')||'light')==='host') applyTheme(); })
    .observe(document.documentElement,{attributes:true,attributeFilter:['style']});
}

export function settings() {
  const s=state.data.settings,alloc=allocationFields('settings');
  const theme=select(localStorage.getItem('theme')||'light',{light:t('浅色白底 (默认)','Light (default)'),dark:t('深色','Dark'),host:t('跟随宿主','System')});
  const interval=select(localStorage.getItem('interval')??'30',{15:'15s',30:'30s',60:'60s',0:t('空闲静默','Quiet when idle')});
  const desktop=switcher(t('桌面通知','Desktop notifications'),s.notifyDesktop??true),
    sound=switcher(t('成功提示音','Success chime'),s.notifySound??false);
  sound.input.name='notifySound';
  const keep=switcher(t('默认开启保活','Keep alive by default'),s.keepAlive??true),
    period=number(s.keepAliveSec??240,60,300),kaMin=number(Math.round((s.keepAliveHours??0.5)*60),0),
    warn=number(s.idleWarnMinutes??15),stop=number(s.idleAutoStopMinutes??30),
    cap=number(s.maxJobMinutes??0),low=number(s.lowBalanceCu??10),history=number(s.historyLimit??50,1,50);
  const proxy=select(s.proxyMode||'auto',{auto:t('自动检测','Auto'),custom:t('自定义 HTTP / HTTPS / SOCKS5','Custom HTTP / HTTPS / SOCKS5'),direct:t('直连','Direct')});
  const url=el('input',{type:'password',autocomplete:'off',value:s.customProxyUrl||'',placeholder:'socks5://127.0.0.1:1080'});
  const conf=()=>({proxyMode:proxy.value,customProxyUrl:url.value.trim()});
  proxy.onchange=()=>{url.hidden=proxy.value!=='custom';};
  proxy.onchange();
  const output=el('div',{class:'small mono'});
  const a=active(),g=a&&grants(a);
  drawer(t('设置','Settings'),[
    columns(field(t('外观','Theme'),theme),field(t('自动刷新','Refresh'),interval)),
    columns(desktop.node,sound.node),
    el('details',{},el('summary',{},t('默认硬件与抢卡策略','Default hardware & queue')),alloc.node),
    section(t('保活与防空烧','Keepalive & watchdog'),keep.node,columns(
      field(t('保活脉冲 (秒)','Pulse (sec)'),period),field(t('无任务保活 (分钟)','Max idle keepalive (min)'),kaMin),
      field(t('闲置预警 (分钟)','Idle warning (min)'),warn),field(t('无任务自动释放 (分钟)','Idle auto-release (min)'),stop)),
      columns(field(t('单任务熔断 (分钟)','Max job time (min)'),cap)),
      el('small',{class:'muted'},t('默认无任务保活 30 分钟并在 30 分钟自动释放兜底；设为 0 可关闭对应时限','Defaults to 30m idle keepalive & 30m auto-release; 0 disables a limit'))),
    a&&el('details',{},el('summary',{},t('发放计划 · ','Billing · ')+a.email),g.node),
    columns(field(t('低余额预警 (CU)','Low balance (CU)'),low),field(t('执行历史 (1–50)','History (1–50)'),history)),
    section(t('代理与网络','Proxy & network'),proxy,url,
      btn(t('一键连通性测速','Test connectivity'),'activity',async()=>{
        const result=await api('settings/test-proxy',conf());
        output.textContent=JSON.stringify(result,null,2);
      }),output)
  ],t('保存设置','Save settings'),async()=>{
    const sniper=alloc.read();
    await api('settings/update',{...conf(),sniper,defaultAccelerator:sniper.specs[0],keepAlive:keep.input.checked,
      notifyDesktop:desktop.input.checked,notifySound:sound.input.checked,
      keepAliveSec:+period.value,keepAliveHours:(+kaMin.value)/60,idleWarnMinutes:+warn.value,idleAutoStopMinutes:+stop.value,
      maxJobMinutes:+cap.value,lowBalanceCu:+low.value,historyLimit:+history.value});
    if(a) await api('accounts/update-billing',{accountId:a.id,...g.read()});
    localStorage.setItem('theme',theme.value);
    localStorage.setItem('interval',interval.value);
    applyTheme();
    await refresh();
    toast(t('已保存','Saved'));
  });
}
