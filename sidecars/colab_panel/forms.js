import {state,t,el,btn,icon,iconBtn,pill,drawer,closeDrawer,drawerModeTabs,field,toggle,toast,syncToastHost,api,mutate,refresh,openExternalUrl,copyToClipboard,confirmAction} from './ui.js';

const active=()=>state.data.accounts.find(a=>a.isActive);
const section=(title,...children)=>el('section',{class:'form-section stack'},el('h3',{},title),children);
const number=(value,min=0,max=undefined,step=1)=>el('input',{type:'number',value,min,...(max!=null?{max}:{}),step,required:true});
const select=(value,choices)=>el('select',{value},Object.entries(choices).map(([value,label])=>el('option',{value},label)));
const switcher=(label,checked,onchange)=>{
  const node=toggle(label,checked,onchange);
  return {node,input:node.querySelector('input')};
};
const columns=(...fields)=>el('div',{class:'fields'},fields);
const link=(label,href)=>btn(label,'external-link',()=>openExternalUrl(href),'primary');
export const specs=['H100','A100_80G','G4','A100_40G','V6E1','L4','T4','V5E1','CPU'];
const labels={H100:'H100',A100_80G:'A100 80G',G4:'G4',A100_40G:'A100 40G',V6E1:'v6e-1',L4:'L4',T4:'T4',V5E1:'v5e-1',CPU:'CPU',A100:'A100'};
export function normalizeSpecToken(raw) {
  const str=String(raw??'').trim().toUpperCase().replace(/-/g,'');
  if(!str || str==='NONE' || str==='DEFAULT' || str==='CPU' || str==='ACCELERATOR_TYPE_UNSPECIFIED') return 'CPU';
  if(str==='A10080G' || str==='A100_80') return 'A100_80G';
  if(str==='A10040G' || str==='A100_40') return 'A100_40G';
  return str;
}
export const specLabel=s=>{
  const norm=normalizeSpecToken(s);
  return labels[norm]||norm;
};
const memory=['80 GB','80 GB HM','96 GB','40 GB','TPU v6e','24 GB','16 GB','TPU v5e','x86'];
const fixed=['H100','A100_80G','A100_40G','G4','L4','V6E1','V5E1'];
const highMemFixed=['H100','G4','L4','V6E1','V5E1'];
const fallbackRates=[29.4,13.1,12.35,9.59,3.43,2.73,1.32,3.43,0.07];
export const rate=(spec,hm=false)=>{
  const norm=normalizeSpecToken(spec);
  if(norm==='A100_80G') return state.data.prices?.A100?.[1] ?? 13.1;
  if(norm==='A100_40G') return state.data.prices?.A100?.[0] ?? 9.59;
  if(norm==='CPU') return state.data.prices?.CPU?.[Number(Boolean(hm))] ?? (hm ? 0.15 : 0.07);
  return state.data.prices?.[norm]?.[Number(highMemFixed.includes(norm)||hm)] ?? fallbackRates[specs.indexOf(norm)] ?? 0;
};

export const HARDWARE_SPECS = {
  H100: {
    id:'H100', kind:'gpu-top', icon:'circuit-board', tileMem:'80G HBM3',
    tileArch:['Hopper 旗舰','Hopper Flagship'],
    archBadge:['NVIDIA Hopper · SXM5 旗舰训练卡','NVIDIA Hopper · SXM5 Flagship'],
    heroTitle:['H100 · 80GB HBM3','H100 · 80GB HBM3'],
    fullName:'NVIDIA H100 80GB HBM3 (Google Cloud A3 High-GPU)',
    tier:['Colab Pro+ / Pro','Colab Pro+ / Pro'],
    queueRole:['阶段 1 旗舰并发池 (0.5s 高频竞速)','Stage 1 Flagship Race (0.5s probing)'],
    vram:['80 GB','80 GB'], vramSub:['HBM3 · ECC 纠错','HBM3 · ECC'], vramPct:83,
    bw:['3.35 TB/s','3.35 TB/s'], bwSub:['5120-bit HBM3 总线','5120-bit HBM3 bus'], bwPct:100,
    compute:['989 TFLOPS','989 TFLOPS'], computeSub:['BF16 稠密 (FP8 1,979T)','BF16 dense (FP8 1,979T)'], computePct:100,
    host:['26 核 vCPU','26 vCPU'], hostSub:['~230 GB 系统内存','~230 GB Host RAM'],
    effStat:['33.6 TFLOPS / CU','33.6 TFLOPS / CU'], effPct:52,
    precisions:['FP8','BF16','TF32','FP16','INT8'],
    scenarios:[
      ['大模型全参 / SFT','LLM Full / SFT'],
      ['FlashAttention-3','FlashAttention-3'],
      ['FP8 混合精度训练','FP8 Mixed Precision'],
      ['3.35TB/s 超长上下文','3.35TB/s Long Context'],
    ],
  },
  A100_80G: {
    id:'A100_80G', kind:'gpu-top', icon:'circuit-board', tileMem:'80G HBM2e',
    tileArch:['Ampere 大显存','Ampere 80G'],
    archBadge:['NVIDIA Ampere · 80G 大显存主力','NVIDIA Ampere · 80G Workhorse'],
    heroTitle:['A100 · 80GB HBM2e','A100 · 80GB HBM2e'],
    fullName:'NVIDIA A100-SXM4-80GB (Google Cloud A2 UltraGPU)',
    tier:['Colab Pro+ / Pro','Colab Pro+ / Pro'],
    queueRole:['阶段 1 旗舰并发池 (严格校验 ≥70GB 防暗降)','Stage 1 Flagship Race (≥70GB verified)'],
    vram:['80 GB','80 GB'], vramSub:['HBM2e · High-RAM','HBM2e · High-RAM'], vramPct:83,
    bw:['2.04 TB/s','2.04 TB/s'], bwSub:['5120-bit HBM2e','5120-bit HBM2e'], bwPct:61,
    compute:['312 TFLOPS','312 TFLOPS'], computeSub:['BF16 / FP16 稠密','BF16 / FP16 dense'], computePct:32,
    host:['12 核 vCPU','12 vCPU'], hostSub:['~167 GB 系统内存','~167 GB Host RAM'],
    effStat:['23.8 TFLOPS / CU','23.8 TFLOPS / CU'], effPct:42,
    precisions:['BF16','TF32','FP16','FP64','INT8'],
    scenarios:[
      ['32B–70B LoRA / QLoRA','32B–70B LoRA / QLoRA'],
      ['大 Batch 对比学习','Large-Batch Contrastive'],
      ['FlashAttention-2','FlashAttention-2'],
      ['高性价比 80G 训练','Cost-Effective 80G'],
    ],
  },
  G4: {
    id:'G4', kind:'gpu-top', icon:'circuit-board', tileMem:'96G GDDR7',
    tileArch:['Blackwell 96G','Blackwell 96G'],
    archBadge:['NVIDIA Blackwell · 96G 超大显存旗舰','NVIDIA Blackwell · 96G VRAM Leader'],
    heroTitle:['G4 · RTX PRO 6000 Blackwell','G4 · RTX PRO 6000 Blackwell'],
    fullName:'NVIDIA RTX PRO 6000 Blackwell Server Edition · 96 GB',
    tier:['Colab Pro+ / Pro','Colab Pro+ / Pro'],
    queueRole:['阶段 1 旗舰并发池 (Colab 单卡最大 96GB 显存)','Stage 1 Flagship Race (Max 96GB VRAM)'],
    vram:['96 GB','96 GB'], vramSub:['GDDR7 · ECC (单卡之冠)','GDDR7 · ECC (Largest single GPU)'], vramPct:100,
    bw:['1.60 TB/s','1.60 TB/s'], bwSub:['1,597 GB/s · 512-bit','1,597 GB/s · 512-bit'], bwPct:48,
    compute:['503 TFLOPS','503 TFLOPS'], computeSub:['BF16 稠密 (稀疏 1.0 PFLOPS)','BF16 dense (1.0 PFLOPS sparse)'], computePct:51,
    host:['48 核 vCPU','48 vCPU'], hostSub:['~177 GB 系统内存','~177 GB Host RAM'],
    effStat:['40.7 TFLOPS / CU','40.7 TFLOPS / CU'], effPct:86,
    precisions:['FP4','FP8','BF16','TF32','FP16'],
    scenarios:[
      ['96G 单卡装下 70B 模型','96G Fits 70B Models'],
      ['48 核重度数据分片构建','48-Core Data Sharding'],
      ['FP8 / FP4 高吞吐推理','FP8 / FP4 High-Throughput'],
      ['高 CU 能效长时训练','High CU-Efficiency Runs'],
    ],
  },
  A100_40G: {
    id:'A100_40G', kind:'gpu-std', icon:'circuit-board', tileMem:'40G HBM2',
    tileArch:['Ampere 经典','Ampere Classic'],
    archBadge:['NVIDIA Ampere · 经典高带宽训练卡','NVIDIA Ampere · Classic High-BW GPU'],
    heroTitle:['A100 · 40GB HBM2','A100 · 40GB HBM2'],
    fullName:'NVIDIA A100-SXM4-40GB (Google Cloud A2 High-GPU)',
    tier:['Colab Pro / Pro+','Colab Pro / Pro+'],
    queueRole:['阶段 2 首选回退档 (10m 自动兜底 #1)','Stage 2 Primary Fallback (#1 tier)'],
    vram:['40 GB','40 GB'], vramSub:['HBM2 · ECC','HBM2 · ECC'], vramPct:42,
    bw:['1.56 TB/s','1.56 TB/s'], bwSub:['5120-bit HBM2','5120-bit HBM2'], bwPct:47,
    compute:['312 TFLOPS','312 TFLOPS'], computeSub:['BF16 / FP16 稠密','BF16 / FP16 dense'], computePct:32,
    host:['12 核 vCPU','12 vCPU'], hostSub:['~83.5 GB 系统内存','~83.5 GB Host RAM'],
    effStat:['32.5 TFLOPS / CU','32.5 TFLOPS / CU'], effPct:50,
    precisions:['BF16','TF32','FP16','INT8'],
    scenarios:[
      ['7B–14B SFT / LoRA','7B–14B SFT / LoRA'],
      ['扩散模型 / ViT 微调','Diffusion / ViT Tuning'],
      ['多模态特征预提取','Multimodal Feature Prep'],
      ['成熟 CUDA 满血生态','Full CUDA Ecosystem'],
    ],
  },
  V6E1: {
    id:'V6E1', kind:'tpu', icon:'layers', tileMem:'32G HBM',
    tileArch:['Trillium TPU','Trillium TPU'],
    archBadge:['Google Trillium · 第六代高算力 TPU','Google Trillium · 6th-Gen Cloud TPU'],
    heroTitle:['TPU v6e-1 · Trillium 32GB','TPU v6e-1 · Trillium 32GB'],
    fullName:'Google Cloud TPU v6e-1 (Single-Chip Trillium Pod Slice)',
    tier:['Colab Pro / Pro+','Colab Pro / Pro+'],
    queueRole:['阶段 2 自动抉择队列 (兼容 JAX / XLA 自动入队)','Stage 2 Auto-TPU Queue (JAX / XLA)'],
    vram:['32 GB','32 GB'], vramSub:['高速片上 HBM','High-speed on-chip HBM'], vramPct:33,
    bw:['1.64 TB/s','1.64 TB/s'], bwSub:['1,638 GB/s HBM 带宽','1,638 GB/s HBM BW'], bwPct:49,
    compute:['918 TFLOPS','918 TFLOPS'], computeSub:['BF16 MXU 峰值算力','BF16 MXU peak'], computePct:93,
    host:['44 核 vCPU','44 vCPU'], hostSub:['~176 GB 系统内存','~176 GB Host RAM'],
    effStat:['267.6 TFLOPS / CU','267.6 TFLOPS / CU'], effPct:100,
    precisions:['BF16','FP8','INT8','FP32'],
    scenarios:[
      ['JAX / Flax / MaxText','JAX / Flax / MaxText'],
      ['PyTorch / XLA 2.x','PyTorch / XLA 2.x'],
      ['极致算力单价 (3.43 CU/h)','Peak TFLOPS/CU (3.43 CU/h)'],
      ['Transformer 高吞吐预训练','High-Throughput Pretraining'],
    ],
  },
  L4: {
    id:'L4', kind:'gpu-std', icon:'circuit-board', tileMem:'24G GDDR6',
    tileArch:['Ada 高能效','Ada Efficient'],
    archBadge:['NVIDIA Ada Lovelace · 高能效微调与推理卡','NVIDIA Ada Lovelace · Efficient Tuning & Inference'],
    heroTitle:['L4 · 24GB Ada Lovelace','L4 · 24GB Ada Lovelace'],
    fullName:'NVIDIA L4 24GB (Google Cloud G2 Standard)',
    tier:['Colab Pro / Pay-As-You-Go','Colab Pro / Pay-As-You-Go'],
    queueRole:['阶段 2 主力兜底档 (库存充沛 · 低消耗)','Stage 2 Mainstay Fallback (High availability)'],
    vram:['24 GB','24 GB'], vramSub:['GDDR6 · ECC','GDDR6 · ECC'], vramPct:25,
    bw:['300 GB/s','300 GB/s'], bwSub:['192-bit + 48MB L2 缓存','192-bit + 48MB L2 cache'], bwPct:12,
    compute:['121 TFLOPS','121 TFLOPS'], computeSub:['BF16 / FP16 稠密','BF16 / FP16 dense'], computePct:14,
    host:['12 核 vCPU','12 vCPU'], hostSub:['~53 GB 系统内存','~53 GB Host RAM'],
    effStat:['44.3 TFLOPS / CU','44.3 TFLOPS / CU'], effPct:74,
    precisions:['FP8','BF16','TF32','FP16','INT8'],
    scenarios:[
      ['7B–8B QLoRA 微调','7B–8B QLoRA Fine-Tuning'],
      ['vLLM / 批量评测推理','vLLM / Batch Evaluation'],
      ['原生 BF16 + FlashAttn-2','Native BF16 + FlashAttn-2'],
      ['低成本长时实验','Low-Burn Long Runs'],
    ],
  },
  T4: {
    id:'T4', kind:'gpu-std', icon:'circuit-board', tileMem:'16G GDDR6',
    tileArch:['Turing 入门','Turing Entry'],
    archBadge:['NVIDIA Turing · 经典轻量开发与推理卡','NVIDIA Turing · Entry Dev & Inference'],
    heroTitle:['T4 · 16GB Turing','T4 · 16GB Turing'],
    fullName:'NVIDIA Tesla T4 16GB (Google Cloud N1 Accelerator)',
    tier:['Free / Pro 全档通用','Free / Pro Universal'],
    queueRole:['阶段 2 保底 GPU 档 (最高可用性)','Stage 2 Safety-Net GPU (Highest availability)'],
    vram:['16 GB','16 GB'], vramSub:['GDDR6 · ECC','GDDR6 · ECC'], vramPct:17,
    bw:['320 GB/s','320 GB/s'], bwSub:['256-bit GDDR6','256-bit GDDR6'], bwPct:13,
    compute:['65 TFLOPS','65 TFLOPS'], computeSub:['FP16 混合精度 (无原生 BF16)','FP16 Tensor (no native BF16)'], computePct:8,
    host:['2–8 核 vCPU','2–8 vCPU'], hostSub:['12.7 / 51 GB 系统内存','12.7 / 51 GB Host RAM'],
    effStat:['49.2 TFLOPS / CU','49.2 TFLOPS / CU'], effPct:78,
    precisions:['FP16','INT8','FP32'],
    scenarios:[
      ['训练脚本冒烟联调','Smoke Testing & Debug'],
      ['小模型 FP16 微调','Small Model FP16 Tuning'],
      ['中小规模推理评测','Inference Benchmarks'],
      ['1.32 CU/h 极低消耗','1.32 CU/h Ultra-Low Burn'],
    ],
  },
  V5E1: {
    id:'V5E1', kind:'tpu', icon:'layers', tileMem:'16G HBM',
    tileArch:['TPU v5e','TPU v5e'],
    archBadge:['Google TPU v5e · 轻量高带宽 XLA 芯片','Google TPU v5e · High-BW XLA Accelerator'],
    heroTitle:['TPU v5e-1 · 16GB HBM','TPU v5e-1 · 16GB HBM'],
    fullName:'Google Cloud TPU v5e-1 Single-Chip Accelerator',
    tier:['Colab Pro / Free','Colab Pro / Free'],
    queueRole:['阶段 2 末位 XLA 兜底档','Stage 2 Final XLA Fallback'],
    vram:['16 GB','16 GB'], vramSub:['片上 HBM','On-chip HBM'], vramPct:17,
    bw:['819 GB/s','819 GB/s'], bwSub:['HBM 高速访存 (T4 2.5 倍)','High-speed HBM (2.5x T4)'], bwPct:25,
    compute:['197 TFLOPS','197 TFLOPS'], computeSub:['BF16 MXU 算力','BF16 MXU compute'], computePct:20,
    host:['24 核 vCPU','24 vCPU'], hostSub:['~47 GB 系统内存','~47 GB Host RAM'],
    effStat:['57.4 TFLOPS / CU','57.4 TFLOPS / CU'], effPct:82,
    precisions:['BF16','INT8','FP32'],
    scenarios:[
      ['JAX 算子与流水线调试','JAX Kernel & Pipeline Dev'],
      ['中小型 Transformer 训练','Medium Transformer Runs'],
      ['819 GB/s 访存密集评测','819 GB/s Memory-Bound Eval'],
      ['XLA 图编译验证','XLA Graph Verification'],
    ],
  },
  CPU: {
    id:'CPU', kind:'cpu', icon:'cpu', tileMem:'12.7–51G',
    tileArch:['x86 通用机','x86 General'],
    archBadge:['x86_64 通用云主机 · 零 GPU 配额消耗','x86_64 Cloud VM · Zero GPU Quota Usage'],
    heroTitle:['Colab CPU VM · x86_64','Colab CPU VM · x86_64'],
    fullName:'Google Cloud x86_64 Standard / High-RAM Instance',
    tier:['全账号无限制可用','Available on All Accounts'],
    queueRole:['纯 CPU 任务直开 (不占 GPU 并发槽位)','Direct CPU VM (0 GPU concurrency slots)'],
    isCpuOnly:true,
    vram:['12.7 / 51 GB','12.7 / 51 GB'], vramSub:['标准 / High-RAM 主机内存','Standard / High-RAM'],
    bw:['~50 GB/s','~50 GB/s'], bwSub:['DDR4 / DDR5 系统内存','DDR4 / DDR5 Host RAM'],
    compute:['AVX-512','AVX-512'], computeSub:['通用多核向量指令集','x86_64 SIMD Vector ISA'],
    host:['2–8 核 vCPU','2–8 vCPU'], hostSub:['~108 GB 云端磁盘','~108 GB Cloud Disk'],
    cpuBench:[
      {label:['主机内存上限','Host RAM Capacity'], stat:['最高 51 GB High-RAM','Up to 51 GB High-RAM'], pct:53, color:'#0284c7'},
      {label:['多核向量指令','Multi-Core Vector'], stat:['2–8 vCPU · AVX-512','2–8 vCPU · AVX-512'], pct:38, color:'#6366f1'},
      {label:['并发槽位独立性','GPU Slot Independence'], stat:['不占 GPU 并发上限','Zero GPU Slot Usage'], pct:100, color:'#0ea5e9'},
      {label:['驻留成本优势','Low-Burn Efficiency'], stat:['0.07 CU/hr 超长续航','0.07 CU/hr Ultra-Low Burn'], pct:98, color:'#10b981'},
    ],
    precisions:['FP32','FP64','BF16 (AVX)','INT8'],
    scenarios:[
      ['大规模语料分词与分片','Dataset Tokenizing & Shards'],
      ['Google Drive 归档整理','Google Drive Archiving'],
      ['数据下载与校验流水线','Download & Checksum ETL'],
      ['0.07 CU/h 极低成本驻留','0.07 CU/h Long-Lived Host'],
    ],
  },
};

export function openSpecDetail(initialSpec='G4') {
  closeDrawer();
  let curKey = HARDWARE_SPECS[initialSpec] ? initialSpec : 'G4';
  const panel = el('dialog', { id:'drawer', class:'spec-inspector-drawer', 'aria-label':t('算力规格详情','Hardware Spec Inspector') });

  const headTitle = el('div', { class:'dr-head-title row' });
  const headBar = el('div', { class:'drawer-head between' }, headTitle, iconBtn(t('关闭','Close'), 'x', closeDrawer));
  const switcherBar = el('div', { class:'quick-switcher', role:'tablist', 'aria-label':t('快速切换算力规格','Quick switch accelerator') });
  const bodyHost = el('div', { class:'drawer-body spec-dr-body stack' });
  const footHost = el('div', { class:'drawer-foot spec-dr-foot' });

  function renderInspector() {
    const meta = HARDWARE_SPECS[curKey] || HARDWARE_SPECS.G4;
    const curRate = rate(curKey);
    const isTpu = meta.kind === 'tpu';
    const isCpu = Boolean(meta.isCpuOnly);
    const acct = active() || state.data.accounts?.find(a => a.lastCcu?.currentBalance != null);
    const bal = acct?.lastCcu?.currentBalance;
    const hasRunway = Number.isFinite(bal) && bal > 0 && curRate > 0;
    const runwayHours = hasRunway ? (bal / curRate).toFixed(1) : null;

    headTitle.replaceChildren(
      icon(meta.icon, 16),
      el('span', {}, t('算力规格详情 · ', 'Hardware Specs · ') + specLabel(curKey)),
    );

    switcherBar.replaceChildren(...specs.map(k => el('button', {
      type:'button',
      role:'tab',
      class:'qs-chip' + (k === curKey ? ' active' : ''),
      'aria-selected':String(k === curKey),
      onclick:() => {
        if (curKey !== k) {
          curKey = k;
          renderInspector();
        }
      },
    }, specLabel(k))));

    const heroCard = el('div', { class:'hero-a' + (isTpu ? ' is-tpu' : isCpu ? ' is-cpu' : '') },
      el('div', { class:'hero-badges between' },
        el('span', { class:'arch-badge' }, t(...meta.archBadge)),
        el('span', { class:'tier-badge' }, el('span', { class:'dot' }), t(...meta.tier))),
      el('div', {},
        el('div', { class:'hero-model-name' }, t(...meta.heroTitle)),
        el('div', { class:'hero-full-model' }, meta.fullName)),
      el('div', { class:'burn-runway-bar between' },
        el('div', { class:'burn-price' }, curRate.toFixed(2), ' ', el('small', {}, 'CU / hr')),
        hasRunway
          ? el('div', { class:'burn-runway-note' },
              t('当前余额约可跑 ', 'Est. runway '),
              el('strong', {}, runwayHours + t(' 小时', ' hrs')))
          : el('div', { class:'burn-runway-note' }, t(...meta.queueRole))));

    const matrixCells = isCpu
      ? [
          [t('主机系统内存', 'Host Memory'), t(...meta.vram), t(...meta.vramSub)],
          [t('内存访存带宽', 'Memory Bandwidth'), t(...meta.bw), t(...meta.bwSub)],
          [t('多核向量指令', 'Vector Compute'), t(...meta.compute), t(...meta.computeSub)],
          [t('宿主机 CPU / 磁盘', 'Host vCPU / Disk'), t(...meta.host), t(...meta.hostSub)],
        ]
      : [
          [t('显存 / HBM 容量', 'VRAM / HBM Capacity'), t(...meta.vram), t(...meta.vramSub)],
          [t('显存带宽', 'Memory Bandwidth'), t(...meta.bw), t(...meta.bwSub)],
          [t('峰值张量算力', 'Peak Tensor Compute'), t(...meta.compute), t(...meta.computeSub)],
          [t('宿主机 CPU / 内存', 'Host vCPU / RAM'), t(...meta.host), t(...meta.hostSub)],
        ];

    const bentoGrid = el('div', { class:'bento-2x2' },
      matrixCells.map(([lbl, val, sub]) => el('div', { class:'bento-cell' },
        el('div', { class:'bento-lbl' }, lbl),
        el('div', { class:'bento-val' }, val),
        el('div', { class:'bento-sub' }, sub))));

    const benchRows = isCpu
      ? meta.cpuBench.map(r => ({
          name: t(...r.label),
          statNode: el('span', { class:'bench-stat' }, t(...r.stat)),
          pct: r.pct,
          color: r.color,
        }))
      : [
          {
            name: t('显存容量', 'VRAM / HBM'),
            statNode: el('span', { class:'bench-stat' }, t(...meta.vram), ' ', el('em', {}, '/ 96 GB')),
            pct: meta.vramPct,
            color: '#0284c7',
          },
          {
            name: t('BF16 / FP16 算力', 'BF16 / FP16 Compute'),
            statNode: el('span', { class:'bench-stat' }, t(...meta.compute), ' ', el('em', {}, '/ 989 TFLOPS')),
            pct: meta.computePct,
            color: '#6366f1',
          },
          {
            name: t('访存带宽', 'Memory Bandwidth'),
            statNode: el('span', { class:'bench-stat' }, t(...meta.bw), ' ', el('em', {}, '/ 3.35 TB/s')),
            pct: meta.bwPct,
            color: '#0ea5e9',
          },
          {
            name: t('每 CU 算力性价比', 'Compute per CU'),
            statNode: el('span', { class:'bench-stat' }, t(...meta.effStat)),
            pct: meta.effPct,
            color: '#10b981',
          },
        ];

    const benchCard = el('div', { class:'bench-card' },
      el('div', { class:'sec-caption between' },
        el('span', {}, isCpu ? t('主机特性与成本定位', 'Host Profile & Burn Efficiency') : t('性能与能效水位', 'Capability & CU Efficiency')),
        el('span', {}, isCpu ? t('零 GPU 槽位占用', 'Zero GPU Quota') : t('对比 Colab 单卡上限', 'vs. Colab Single-Card Max'))),
      ...benchRows.map(r => el('div', { class:'bench-row' },
        el('div', { class:'bench-top between' }, el('span', { class:'bench-name' }, r.name), r.statNode),
        el('div', { class:'bench-track' }, el('div', { class:'bench-fill', style:{ width:r.pct + '%', background:r.color } })))));

    const tagsCard = el('div', { class:'tag-group-card' },
      el('div', { class:'spec-queue-strip between' },
        el('span', { class:'spec-queue-lbl' }, '⚡ ' + t('调度队列定位', 'Queue Role')),
        el('span', { class:'spec-queue-val' }, t(...meta.queueRole))),
      el('div', { class:'tag-row' },
        el('span', { class:'tag-row-lbl' }, t('适用场景', 'Best-Fit Workloads')),
        el('div', { class:'pill-wrap' },
          meta.scenarios.map(pair => el('span', { class:'cap-pill ' + (isTpu ? 'violet' : 'accent') }, t(...pair))))),
      el('div', { class:'tag-row' },
        el('span', { class:'tag-row-lbl' }, t('硬件加速精度支持', 'Supported Precisions')),
        el('div', { class:'pill-wrap' },
          meta.precisions.map(p => el('span', { class:'cap-pill mono' }, p)))));

    bodyHost.replaceChildren(heroCard, bentoGrid, benchCard, tagsCard);

    footHost.replaceChildren(
      btn(t('抢占并提交任务', 'Snipe & run job'), 'play', () => state.openTraining?.({ accelerator: curKey }), 'blue-btn'),
      btn(t('立即分配 / 抢占此卡', 'Allocate this card'), 'zap', () => openCreate(curKey), 'primary'),
    );
  }

  renderInspector();
  panel.append(el('div', { class:'spec-dr-shell' }, headBar, switcherBar, bodyHost, footHost));
  panel.addEventListener('click', e => { if (e.target === panel) closeDrawer(); });
  panel.addEventListener('close', () => { syncToastHost(panel); panel.remove(); }, { once:true });
  document.body.append(panel);
  panel.showModal();
  syncToastHost();
  return panel;
}

export function allocationFields(context='create',preset) {
  const {settings:s}=state.data, q=s.sniper || {};
  const validSpecSet=new Set(specs);
  const topSet=new Set(['H100','A100_80G','G4','A100']);
  const tpuSet=new Set(['V6E1','V5E1']);
  const defaultChain=['H100','A100_80G','G4','A100_40G','V6E1','L4','T4','V5E1'];
  const defaultGpuChain=['H100','A100_80G','G4','A100_40G','L4','T4'];
  const normalizeSpec=x=>{
    const n=normalizeSpecToken(x);
    return n==='A100'?'A100_80G':n;
  };
  const normPreset=preset!=null && String(preset).trim()!=='' ? normalizeSpec(preset) : undefined;
  let selected=validSpecSet.has(normPreset)
    ? normPreset
    : (validSpecSet.has(normalizeSpec(s.defaultAccelerator)) ? normalizeSpec(s.defaultAccelerator) : 'H100');
  const hasSavedFallbackSpecs=Array.isArray(q.specs) && q.specs.length>0 && (q.mode!=='strict' || q.specs.length>1);
  const normalizedSaved=hasSavedFallbackSpecs
    ? [...new Set(q.specs.flatMap(x=>{
        const n=normalizeSpecToken(x);
        return n==='A100'?['A100_80G','A100_40G']:[n];
      }).filter(x=>validSpecSet.has(x)))]
    : [];
  const chain=normalizedSaved.length ? normalizedSaved : [...defaultChain];
  const initialMode=(context==='create' && normPreset==='CPU')
    ? 'now'
    : (normPreset ? 'strict' : (q.mode || 'fallback'));
  const mode=select(initialMode,{
    fallback:t('旗舰并发抢占 + 按序逐级兜底 (默认)','Top-tier parallel race + sequential fallback (default)'),
    strict:t('仅抢指定单卡','Strict · single card only'),
    ...(context==='create'?{now:t('单次立即建机 · 不排队','Create once · no retry')}:{})
  });
  const rawTpu=['auto','include','exclude'].includes(q.tpuPolicy)
    ? q.tpuPolicy
    : (typeof q.includeTpu==='boolean'?(q.includeTpu?'include':'exclude'):'auto');
  let initialTpu=(normPreset && tpuSet.has(normPreset) && rawTpu==='exclude')?'include':rawTpu;
  if(initialTpu==='exclude') {
    const gpuOnly=chain.filter(sp=>!tpuSet.has(sp));
    chain.splice(0,chain.length,...(gpuOnly.length?gpuOnly:defaultGpuChain));
  } else if(normPreset && tpuSet.has(normPreset) && rawTpu==='exclude' && !chain.includes(normPreset)) {
    chain.push(normPreset);
  } else if(normalizedSaved.length && !chain.some(sp=>tpuSet.has(sp)) && initialTpu==='include') {
    initialTpu='exclude';
  }
  const tpu=select(initialTpu,{
    auto:t('按任务自动抉择 TPU (默认)','Auto-decide TPU by task (default)'),
    include:t('放入 TPU 队列 (v6e-1 / v5e-1)','Include TPU (v6e-1 / v5e-1)'),
    exclude:t('仅 NVIDIA GPU (不含 TPU)','NVIDIA GPU only (exclude TPU)')
  });
  const grid=el('div',{class:'spec-grid'}),preview=el('div',{class:'cost-preview'}),
    capAlert=el('div',{class:'alloc-warn between',hidden:true}),
    order=el('div',{class:'chain'}),stageHint=el('div',{class:'small muted'});
  let userHm=!!q.highMem;
  const hm=switcher('High-RAM',userHm,checked=>{
    if(!hm.input.disabled) userHm=Boolean(checked);
    draw();
  });
  const hint=el('small',{class:'muted'});
  const initTopMin=q.topTierMinutes??(q.perSpecWaitSec?+(q.perSpecWaitSec/60).toFixed(2):15);
  const initStepMin=q.fallbackStepMinutes??(q.fallbackStepWaitSec?+(q.fallbackStepWaitSec/60).toFixed(2):10);
  const topMin=number(initTopMin,0.01,null,'any'),stepMin=number(initStepMin,0.01,null,'any'),
    poll=number(q.pollIntervalSec??0.5,0.25,300,0.05),
    workers=number(q.singleSpecWorkers??2,1,8,1),min=number(q.minVramGb??0,0,1024,0.5);
  const race=switcher(t('多账号并发抢卡','Race across accounts'),!!q.multiAccountRace);
  const topLabel=el('span',{},t('阶段 1 并发时长 (分钟)','Stage 1 race (min)'));
  const stepField=field(t('阶段 2 单档时长 (分钟)','Fallback tier (min)'),stepMin);
  const tpuField=field(t('TPU 入队策略','TPU queue policy'),tpu);

  const advSummary=el('summary',{},t('队列顺序与高级参数','Queue order & advanced options'));
  const chainBlock=el('div',{class:'stack'},stageHint,order);
  const advDetails=el('details',{class:'alloc-details'},
    advSummary,
    el('div',{class:'stack'},
      chainBlock,
      columns(field(t('探测步调 (s)','Probe cadence (s)'),poll),
        field(t('每卡并发路数 (1–8)','Workers / card (1–8)'),workers)),
      columns(field(t('最低显存 (GB)','Min VRAM (GB)'),min),
        el('div',{class:'row',style:{alignSelf:'end',paddingBottom:'6px'}},hm.node,hint))));

  const queue=el('div',{class:'stack'},
    columns(el('label',{class:'field'},topLabel,topMin),stepField),
    columns(tpuField,el('div',{class:'row',style:{alignSelf:'end',paddingBottom:'6px'}},race.node)));

  function insertDefaultTpus() {
    if(!chain.includes('V6E1')) {
      const i40=chain.indexOf('A100_40G'), iL4=chain.indexOf('L4');
      if(i40>=0) chain.splice(i40+1,0,'V6E1');
      else if(iL4>=0) chain.splice(iL4,0,'V6E1');
      else chain.push('V6E1');
    }
    if(!chain.includes('V5E1')) chain.push('V5E1');
  }

  function draw() {
    const fallback=mode.value==='fallback', a=active(), c=a?.lastCcu;
    const activeSpecs=fallback?chain:[selected];
    const head=fallback?(chain[0]||selected):selected;
    hm.input.disabled=fixed.includes(head);
    hm.input.checked=hm.input.disabled
      ? (head==='A100_80G' || highMemFixed.includes(head))
      : userHm;
    hint.textContent=hm.input.disabled?t('固定档','Fixed'):'';
    chainBlock.hidden=!fallback;
    stepField.hidden=!fallback;
    tpuField.hidden=!fallback;
    topLabel.textContent=fallback
      ? t('阶段 1 并发时长 (分钟)','Stage 1 race (min)')
      : t('单卡排队时长 (分钟)','Queue duration (min)');
    queue.hidden=mode.value==='now';

    grid.replaceChildren(...specs.map((spec,i)=>{
      const index=chain.indexOf(spec);
      const chosen=fallback?index>=0:selected===spec;
      const baseAcc=spec.startsWith('A100')?'A100':spec;
      const eligible=spec==='CPU'?true:(spec.startsWith('V')?c?.eligibleTpus:c?.eligibleGpus)?.includes(baseAcc);
      const dotTitle=eligible==null?'':(eligible?t('账号可用配额','Eligible on account'):t('配额待确认','Quota unverified'));
      return el('button',{
        type:'button',
        class:'spec'+(chosen?' chosen':''),
        'aria-pressed':String(chosen),
        title:specLabel(spec)+' · '+memory[i]+(dotTitle?' · '+dotTitle:''),
        onclick:()=>{
          if (!fallback) {
            selected=spec;
          } else {
            const ci=chain.indexOf(spec);
            if(ci<0) {
              chain.push(spec);
              if(tpuSet.has(spec) && tpu.value==='exclude') tpu.value='include';
            } else if(chain.length>1) {
              chain.splice(ci,1);
              if(!chain.some(sp=>tpuSet.has(sp))) tpu.value='exclude';
            } else {
              toast(t('至少需保留 1 张候选算力卡','Keep at least 1 accelerator selected'),'',{dedupKey:'min-spec'});
              return;
            }
          }
          draw();
        }
      },
      el('div',{class:'between'},
        el('span',{class:'row spec-head'},
          eligible!=null && el('span',{class:'spec-dot '+(eligible?'ok':'warn'),title:dotTitle}),
          el('strong',{},specLabel(spec))),
        fallback&&chosen
          ? el('span',{class:'spec-rank'},String(index+1))
          : chosen&&icon('check',13)),
      el('div',{class:'between spec-meta'},
        el('small',{},memory[i]),
        el('span',{class:'spec-rate'},rate(spec,userHm).toFixed(2)+' CU/h')));
    }));

    let lead=0;
    while(fallback && lead<chain.length && topSet.has(chain[lead])) lead++;
    const par=lead>=2?chain.slice(0,lead):[], seq=lead>=2?chain.slice(lead):chain;
    const tm=+topMin.value||15, sm=+stepMin.value||10;
    const totalMin=fallback?(par.length?tm+seq.length*sm:chain.length*tm):tm;

    advSummary.textContent = fallback
      ? (par.length
          ? t(`队列与高级参数 · 并发 ${par.map(specLabel).join('/')} (${tm}m) → 兜底 ${seq.length} 档 (${sm}m · 共 ${Number(totalMin.toFixed(1))}m)`,
              `Queue & advanced · Race ${par.map(specLabel).join('/')} (${tm}m) → ${seq.length} fallbacks (${sm}m · ${Number(totalMin.toFixed(1))}m total)`)
          : t(`队列与高级参数 · 逐级 ${chain.length} 档 (共 ${Number(totalMin.toFixed(1))}m)`,
              `Queue & advanced · ${chain.length} tiers (${Number(totalMin.toFixed(1))}m total)`))
      : t('高级参数（显存下限 / 探测步调 / High-RAM）','Advanced (Min VRAM / Cadence / High-RAM)');

    stageHint.textContent=fallback && par.length
      ? t(`⚡ 并发 (${tm}m)：${par.map(specLabel).join(' + ')} → 兜底 (${sm}m/档)：${seq.map(specLabel).join(' → ')}`,
          `⚡ Parallel (${tm}m): ${par.map(specLabel).join(' + ')} → Fallback (${sm}m): ${seq.map(specLabel).join(' → ')}`)
      : '';

    order.replaceChildren(...chain.map((spec,i)=>el('div',{class:'row'},
      (par.length && i<lead?'⚡ ':'')+(i+1)+'. '+specLabel(spec)+' ('+(par.length?(i<lead?tm:sm):tm)+'m)',
      i>0&&iconBtn(t('上移','Move up'),'arrow-up',()=>{
        [chain[i-1],chain[i]]=[chain[i],chain[i-1]];
        draw();
      }),
      i<chain.length-1&&iconBtn(t('下移','Move down'),'arrow-down',()=>{
        [chain[i],chain[i+1]]=[chain[i+1],chain[i]];
        draw();
      }))));

    const cost=rate(head,userHm);
    preview.replaceChildren(
      el('strong',{},(par.length?par.map(specLabel).join(' + '):specLabel(head))+' · '+cost.toFixed(2)+' CU/hr'),
      el('span',{},c?.currentBalance!=null?t('约可跑 ','~')+(c.currentBalance/cost).toFixed(1)+' h':
        t('余额待同步','Balance pending')));

    if(context==='settings') {
      capAlert.hidden=true;
    } else {
      const acctSessions=(state.data.sessions||[]).filter(x=>a && x.accountId===a.id);
      const activeCount=Math.max(c?.assignmentsCount||0,acctSessions.length);
      const wantsGpu=activeSpecs.some(sp=>sp!=='CPU' && !tpuSet.has(sp));
      const wantsFlagship=activeSpecs.some(sp=>topSet.has(sp) || sp==='A100_40G');
      const ineligibleFlagships=(c?.eligibleGpus?.length)
        ? activeSpecs.filter(sp=>(topSet.has(sp)||sp==='A100_40G') && !c.eligibleGpus.includes(sp.startsWith('A100')?'A100':sp))
        : [];
      if(activeCount>=1 && wantsGpu && !race.input.checked) {
        const activeNames=acctSessions.map(x=>x.hardware?.gpuName||specLabel(x.accelerator)).join(t('、', ', '));
        const isJobCtx=context==='job';
        const tip=t(
          (activeNames?`在线实例：${activeNames}。`:'')+'Colab Pro+ 宽松时段可并行 3–4 张 GPU，高峰期 Google 可能动态收紧至 1 张并返回 HTTP 412；CPU / TPU 拥有独立并发池，即使 GPU 达上限仍可并行开启。'+(isJobCtx?'后台任务遇 412 将每 15s 自动等待空位释放。':'交互分配遇 412 将立即跳过受限档并尝试其余可用规格。'),
          (activeNames?`Active: ${activeNames}. `:'')+'Colab Pro+ allows up to 3–4 concurrent GPUs off-peak, but Google dynamically throttles to 1 during peak load (HTTP 412). CPU / TPU have independent concurrency pools and can still run in parallel even when GPUs hit 412.',
        );
        capAlert.hidden=false;
        capAlert.replaceChildren(
          el('span',{class:'row alloc-warn-text'},icon('shield-alert',14),
            isJobCtx
              ? t(`已有 ${activeCount} 张实例在线 · GPU 遇 412 每 15s 等空位（CPU/TPU 可并行）`,
                  `${activeCount} VM(s) active · Waits every 15s on GPU 412 (CPU/TPU independent)`)
              : t(`已有 ${activeCount} 张实例在线 · CPU / TPU 拥有独立并发池可随时并行开启`,
                  `${activeCount} VM(s) active · CPU / TPU use independent pools & run concurrently`)),
          el('span',{class:'help-tip',title:tip},icon('circle-help',13)));
      } else if(wantsFlagship && ineligibleFlagships.length>0) {
        const names=[...new Set(ineligibleFlagships.map(specLabel))].join('/');
        const tip=fallback
          ? t('抢占时若触发配额上限 (HTTP 400)，系统将自动跳过并继续抢占队列中其余可用卡型。','If quota is denied (HTTP 400), Sniper automatically skips to remaining fallback tiers.')
          : t('单卡模式下若该卡无配额将直接退出，建议切换为“旗舰并发 + 逐级兜底”模式。','Strict mode fails immediately if quota is denied; consider Fallback mode.');
        capAlert.hidden=false;
        capAlert.replaceChildren(
          el('span',{class:'row alloc-warn-text'},icon('shield-alert',14),
            t(`${names} 配额待确认 · ${fallback?'遇 400 自动切兜底':'建议启用回退队列'}`,
              `${names} quota unverified · ${fallback?'Auto-skips on 400':'Fallback advised'}`)),
          el('span',{class:'help-tip',title:tip},icon('circle-help',13)));
      } else {
        capAlert.hidden=true;
      }
    }
  }
  let lastMode=mode.value;
  mode.onchange=()=>{
    if(lastMode==='fallback' && mode.value!=='fallback' && chain.length && !chain.includes(selected)) {
      selected=chain[0];
    }
    lastMode=mode.value;
    draw();
  };
  tpu.onchange=()=>{
    if(tpu.value==='exclude') {
      const gpuOnly=chain.filter(sp=>!tpuSet.has(sp));
      chain.splice(0,chain.length,...(gpuOnly.length?gpuOnly:defaultGpuChain));
    } else if(!chain.some(sp=>tpuSet.has(sp))) {
      insertDefaultTpus();
    }
    draw();
  };
  race.input.addEventListener('change',draw);
  topMin.oninput=draw;
  stepMin.oninput=draw;
  draw();
  const node=el('div',{class:'stack'},capAlert,field(t('分配模式','Allocation mode'),mode),grid,preview,queue,advDetails);
  return {node,read:()=>{
    const isFallback=mode.value==='fallback';
    const chosenSpecs=isFallback?[...chain]:[selected];
    const effectiveTpu=isFallback
      ? tpu.value
      : (tpuSet.has(selected) && tpu.value==='exclude' ? 'include' : tpu.value);
    return {
      mode:mode.value, specs:chosenSpecs, explicitSpecs:true, exactSpecs:true,
      raceTopTier:isFallback,
      tpuPolicy:effectiveTpu,
      ...(effectiveTpu==='include'?{includeTpu:true}:effectiveTpu==='exclude'?{includeTpu:false}:{}),
      highMem:isFallback
        ? userHm
        : (selected==='A100_80G' || highMemFixed.includes(selected)
            ? true
            : selected==='A100_40G' ? false : hm.input.checked),
      minVramGb:(!isFallback && (selected==='CPU' || tpuSet.has(selected))) ? 0 : +min.value,
      topTierMinutes:+topMin.value, fallbackStepMinutes:+stepMin.value,
      pollIntervalSec:+poll.value, singleSpecWorkers:+workers.value,
      multiAccountRace:mode.value!=='now' && race.input.checked
    };
  }};
}

export function openCreate(preset) {
  const modeBar=drawerModeTabs('allocate',[
    {id:'allocate',label:t('分配算力实例','Allocate VM'),iconName:'zap'},
    {id:'job',label:t('提交后台任务','Submit job'),iconName:'play',onSelect:()=>state.openTraining?.(preset?{accelerator:preset}:undefined)},
  ]);
  const alloc=allocationFields('create',preset);
  const name=el('input',{placeholder:'GPU 01'}),cwd=el('input',{value:'/content'}),
    packages=el('input',{placeholder:'torch, transformers'}),startup=el('textarea',{placeholder:'!nvidia-smi',rows:2});
  const drive=switcher(t('挂载 Google Drive（新机需授权）','Mount Drive (per-VM auth)'),false),
    env=switcher(t('自动注入密钥库环境变量','Inject vault environment'),true),
    pin=switcher(t('锁定持续保活（豁免 1h 闲置自动销毁）','Pin keepalive (exempt from 1h idle stop)'),false);
  const advanced=el('details',{},el('summary',{},t('启动环境与挂载配置','Startup & mount options')),
    el('div',{class:'stack'},
      columns(field(t('实例名称','Session name'),name),field(t('工作目录','Working directory'),cwd)),
      field(t('预装依赖 (uv)','Install packages (uv)'),packages),
      field(t('启动命令 · Python / !shell','Startup · Python / !shell'),startup),
      columns(drive.node,env.node),
      pin.node));
  drawer(t('抢卡 / 新建','Allocate compute'),[modeBar,alloc.node,advanced],t('确认分配','Confirm allocation'),async()=>{
    const {mode,...config}=alloc.read();
    if(!active() && !config.multiAccountRace) throw Error(t('请先登录并选择账号','Sign in and select an account first'));
    const spec=config.specs[0];
    if(!await confirmAction(t('即将启动计费实例：','Start billed compute: ')+config.specs.map(specLabel).join(' → ')+
      ' · '+rate(spec,config.highMem).toFixed(2)+' CU/hr?')) return false;
    const options={...config,name:name.value,cwd:cwd.value,packages:packages.value.split(',').map(s=>s.trim()).filter(Boolean),
      startupCode:startup.value,mountDrive:drive.input.checked,
      ...(pin.input.checked?{pinKeepAlive:true}:{}),
      ...(!env.input.checked?{secretKeys:[]}:{})};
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
  let current={...challenge};
  let openedAt=0;
  let inflight=null;
  const sess=state.data.sessions?.find(x=>x.id===current.sessionId);
  const acctEmail=current.email || state.data.accounts?.find(a=>a.id===sess?.accountId)?.email || '';
  const acctHint=acctEmail
    ? el('div',{class:'drive-acct-hint'},
        t('请确认系统浏览器中选择账号：','Select this Google account in your system browser: '),
        el('strong',{class:'mono'},acctEmail))
    : null;
  const defaultGuidance=()=>openedAt
    ? t('已在系统浏览器打开授权页，点击“允许”后切回本窗口或点下方按钮完成挂载…',
        'Opened in system browser — click Allow there, then return here or click below…')
    : t('点击下方按钮将在系统默认浏览器（Chrome / Safari）打开授权页；点击允许后切回窗口即可自动挂载至 /content/drive',
        'Opens in your default system browser (Chrome / Safari); after clicking Allow, return here to mount /content/drive');
  const statusText=el('span',{},defaultGuidance());
  const statusLine=el('div',{class:'drive-watch row'},icon('loader',13),statusText);
  const setStatus=(msg,isError=false)=>{
    statusLine.className='drive-watch row'+(isError?' is-error':'');
    statusLine.replaceChildren(icon(isError?'triangle-alert':'loader',13),statusText);
    statusText.textContent=msg;
  };
  const openBtn=btn(t('在系统浏览器打开授权页面','Open consent in system browser'),'external-link',async()=>{
    openedAt=Date.now();
    await openExternalUrl(current.consentUrl);
    setStatus(defaultGuidance(),false);
  },'primary');
  const copyBtn=btn(t('复制授权链接','Copy link'),'copy',async()=>{
    openedAt=Date.now();
    const ok=await copyToClipboard(current.consentUrl);
    setStatus(defaultGuidance(),false);
    toast(ok?t('已复制授权链接，可粘贴至对应账号的 Chrome 窗口打开','Copied consent link — paste into your Chrome profile'):t('复制失败','Copy failed'),ok?'':'amber');
  },'ghost');
  const refreshBtn=btn(t('刷新链接','New link'),'refresh-cw',async()=>{
    await api('runtimes/cancel-drive',{sessionId:current.sessionId}).catch(()=>{});
    const next=await mutate('runtimes/mount-drive',{sessionId:current.sessionId,refreshUrl:true});
    if(next?.mounted) {
      panel.close();
      toast(t('Google Drive 已挂载至 /content/drive','Google Drive mounted at /content/drive'));
      return;
    }
    if(next?.consentUrl) {
      current={...current,...next};
      setStatus(t('已刷新授权链接，请重新点击上方按钮在浏览器允许','Refreshed consent link — click above to approve in browser'),false);
      toast(t('已生成新的授权链接','Generated a fresh consent link'));
    }
  },'ghost');
  const card=el('div',{class:'drive-consent-box stack'},
    el('div',{class:'between'},
      el('strong',{},t('Google Drive 单机授权','Google Drive VM Consent')),
      pill(t('系统浏览器','System Browser'),'blue')),
    acctHint,
    openBtn,
    el('div',{class:'row drive-sub-actions'},copyBtn,refreshBtn),
    statusLine);

  const submitLabel=t('我已在浏览器允许，立即挂载','Approved — mount now');
  let panel=null;
  const setSubmitBusy=busy=>{
    const sub=panel?.querySelector?.('button[type="submit"]');
    if(!sub) return;
    sub.textContent=busy?t('正在核验并挂载…','Mounting Drive…'):submitLabel;
  };

  const runCompleteOnce=()=>{
    if(inflight) return inflight;
    setStatus(t('正在核验浏览器授权并挂载 /content/drive（约 1–3 秒）…','Verifying consent & mounting /content/drive (1–3s)…'),false);
    setSubmitBusy(true);
    inflight=(async()=>{
      try {
        await mutate('runtimes/complete-drive',{sessionId:current.sessionId,msgId:current.msgId});
        return {ok:true};
      } catch(err) {
        await state.refresh(false,true).catch(()=>{});
        const updated=state.data.pendingDrive?.find(c=>c.sessionId===current.sessionId);
        if(updated?.consentUrl) current={...current,...updated};
        const latest=state.data.sessions?.find(x=>x.id===current.sessionId);
        if(latest?.drive?.mounted || latest?.hardware?.driveMounted) return {ok:true};
        return {ok:false,error:err};
      } finally {
        inflight=null;
        setSubmitBusy(false);
      }
    })();
    return inflight;
  };

  const tryComplete=async silent=>{
    const outcome=await runCompleteOnce();
    if(outcome.ok) {
      toast(t('Google Drive 已挂载至 /content/drive','Google Drive mounted at /content/drive'),'',{dedupKey:'drive-mounted'});
      return true;
    }
    if(!silent) {
      setStatus(outcome.error?.message || t('尚未检测到授权生效','Drive consent not detected yet'),true);
      throw outcome.error;
    }
    setStatus(defaultGuidance(),false);
    return false;
  };

  panel=drawer(t('Google Drive 授权','Google Drive Consent'),[card],
    submitLabel,async()=>await tryComplete(false));

  const onWindowFocus=()=>{
    if(!openedAt || Date.now()-openedAt<1200 || inflight) return;
    setTimeout(async()=>{
      if(!panel.open || inflight) return;
      const done=await tryComplete(true);
      if(done && panel.open) panel.close();
    },350);
  };
  window.addEventListener('focus',onWindowFocus);
  panel.addEventListener('close',()=>window.removeEventListener('focus',onWindowFocus),{once:true});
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
if (typeof matchMedia === 'function') {
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change',applyTheme);
}
if(typeof MutationObserver==='function' && typeof document !== 'undefined') {
  new MutationObserver(()=>{ if((localStorage.getItem('theme')||'light')==='host') applyTheme(); })
    .observe(document.documentElement,{attributes:true,attributeFilter:['style']});
}

export function settings() {
  const s=state.data.settings,alloc=allocationFields('settings');
  const theme=select(localStorage.getItem('theme')||'light',{light:t('浅色白底 (默认)','Light (default)'),dark:t('深色','Dark'),host:t('跟随宿主','System')});
  const interval=select(localStorage.getItem('interval')??'30',{15:'15s',30:'30s',60:'60s',0:t('空闲静默','Quiet when idle')});
  const desktop=switcher(t('后台桌面通知','Background notifications'),s.notifyDesktop??true),
    sound=switcher(t('成功提示音','Success chime'),s.notifySound??false);
  sound.input.name='notifySound';
  const keep=switcher(t('默认开启保活','Keep alive by default'),s.keepAlive??true),
    period=number(s.keepAliveSec??240,60,300),kaMin=number(Math.round((s.keepAliveHours??1)*60),0),
    warn=number(s.idleWarnMinutes??45),stop=number(s.idleAutoStopMinutes??60),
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
      field(t('闲置预警 (分钟)','Idle warning (min)'),warn),field(t('自动释放 (分钟)','Auto-release (min)'),stop)),
      columns(field(t('单任务熔断 (分钟)','Max job time (min)'),cap),field(t('低余额预警 (CU)','Low balance (CU)'),low)),
      el('small',{class:'muted'},t('默认无任务满 60m (1h) 自动销毁防空烧；单台实例可独立开启「持续保活」豁免；填 0 可关闭全局时限','Default 60m (1h) idle auto-release prevents burn; individual VMs can pin keepalive; 0 disables global limit'))),
    a&&el('details',{},el('summary',{},t('发放计划 · ','Billing · ')+a.email),g.node),
    section(t('代理与历史','Proxy & history'),
      columns(field(t('网络代理','Network proxy'),proxy),field(t('终端历史上限','Console history'),history)),
      url,
      btn(t('连通性测速','Test connectivity'),'activity',async()=>{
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
