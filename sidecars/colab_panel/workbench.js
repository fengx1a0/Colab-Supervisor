import {
  state, t, el, icon, btn, iconBtn, api, mutate, refresh, render, toast, field, toggle,
  drawer, confirmAction, pill,
} from './ui.js';

const box = (cls, ...children) => el('div', { class: cls }, ...children);
const row = (...items) => box('row wb-row', ...items);
const head = (...items) => box('between wb-head', ...items);
const title = text => el('strong', { class: 'title' }, text);
const note = text => el('span', { class: 'small muted' }, text);
const option = (value, label) => el('option', { value }, label);
const input = (placeholder, value = '') => el('input', { placeholder, value, spellcheck: false });
const empty = (name, text) => box('empty wb-empty', icon(name, 23), el('span', {}, text));
const checked = label => label.querySelector('input').checked;
const account = id => state.data.accounts?.find(a => a.id === id);
const session = id => state.data.sessions?.find(s => s.id === id);
const userName = id => account(id)?.alias || account(id)?.email || id?.slice(0, 8);
const baseDir = () => state.workspace || state.data.downloadDir || '';
const join = (dir, leaf) => dir ? dir.replace(/\/+$/, '') + '/' + leaf : leaf;
const describe = s => [s.accelerator || 'CPU', userName(s.accountId), s.name || s.endpoint || s.id].filter(Boolean).join(' · ');
const finished = job => ['failed', 'completed', 'cancelled'].includes(job.status);
const digits = n => Number.isFinite(n) ? String(+n.toPrecision(5)) : '–';
const fail = e => toast(e.message || String(e), 'red');

function tool(label, name, onClick, kind = 'ghost') {
  const control = iconBtn(label, name, onClick, kind);
  control.classList.add('wb-tool');
  return control;
}

async function copy(text) {
  await navigator.clipboard.writeText(text);
  toast(t('已复制', 'Copied'));
}

function duration(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  const n = Math.max(0, Math.round(seconds));
  const two = value => String(value).padStart(2, '0');
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(two).join(':');
}

function clock(ts) {
  return new Date(ts).toLocaleTimeString(state.lang === 'zh' ? 'zh-CN' : 'en-GB', { hour12: false });
}

function fullLocalTime(ts) {
  if (!Number.isFinite(ts)) return '–';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fullLocalRange(startTs, endTs) {
  if (!Number.isFinite(startTs)) return '–';
  const startStr = fullLocalTime(startTs);
  if (!Number.isFinite(endTs)) return startStr;
  const s = new Date(startTs), e = new Date(endTs);
  const sameDay = s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate();
  return `${startStr} – ${sameDay ? clock(endTs) : fullLocalTime(endTs)}`;
}

function transfers(upload, initial = []) {
  const pairs = new Map();
  const list = box('wb-pairs');
  const localLabel = t('本地路径', 'Local path'), remoteLabel = t('云端路径', 'Remote path');
  function add(seed, focusInput = true) {
    const local = input(localLabel, seed?.localPath ?? (upload ? baseDir() : join(baseDir(), 'checkpoints')));
    const remote = input(remoteLabel, seed?.remotePath ?? (upload ? '/content/src' : '/content/checkpoints'));
    const line = box('wb-pair',
      upload ? [field(localLabel, local), field(remoteLabel, remote)] :
        [field(remoteLabel, remote), field(localLabel, local)],
      tool(t('移除路径', 'Remove path'), 'x', () => { pairs.delete(line); line.remove(); }));
    list.append(line);
    pairs.set(line, { local, remote });
    if (focusInput) local.focus();
  }
  for (const item of initial) if (item?.localPath && item?.remotePath) add(item, false);
  return {
    node: box('wb-transfer',
      head(el('strong', {}, upload ? t('上传文件或目录', 'Upload files or folders') :
        t('下载训练产物', 'Download artifacts')), btn(t('添加路径', 'Add path'), 'plus', () => add(), 'ghost')), list),
    read: () => Array.from(pairs.values(), ({ local, remote }) => {
      const localPath = local.value.trim(), remotePath = remote.value.trim();
      if (!localPath || !remotePath) throw Error(t('请填写本地与云端路径', 'Both local and remote paths are required'));
      return { localPath, remotePath };
    }),
  };
}

export function openTraining(preset) {
  const presetJob = preset && typeof preset === 'object' && !('target' in preset) ? preset : null;
  const spec = presetJob?.spec || {};
  const name = input(t('任务名称', 'Job name'), presetJob?.name ? (presetJob.status ? presetJob.name + '-fix' : presetJob.name) : '');
  const available = (state.data.sessions || []).filter(s => s.status === 'ready' &&
    !state.data.jobs?.some(job => job.sessionId === s.id && !finished(job)));
  const preferredSessionId = (presetJob?.sessionId && available.some(s => s.id === presetJob.sessionId))
    ? presetJob.sessionId
    : (available[0]?.id || '');
  const target = el('select', {},
    available.map(s => option(s.id, t('⚡ 复用在线实例（免抢卡）：', '⚡ Reuse live GPU: ') + describe(s))),
    option('', t('🔍 自动抢占新实例（两阶段并发+回退）', '🔍 Acquire a new runtime')));
  target.value = preferredSessionId;
  const allocation = state.allocationFields('job');
  const allocationBox = el('fieldset', { class: 'wb-allocation' }, allocation.node);
  const syncTarget = () => { allocationBox.hidden = allocationBox.disabled = !!target.value; };
  target.onchange = syncTarget;
  syncTarget();
  const uploads = transfers(true, spec.uploadPaths || []), downloads = transfers(false, spec.downloadPaths || presetJob?.downloadPaths || []);
  const useScript = Boolean(spec.scriptPath && !spec.command);
  const mode = el('select', {}, option('command', t('Shell 命令', 'Shell command')),
    option('script', t('本地 Python 脚本', 'Local Python script')));
  mode.value = useScript ? 'script' : 'command';
  const script = input(join(baseDir(), 'train.py'), spec.scriptPath || '');
  const command = el('textarea', { rows: 3, spellcheck: false, class: 'mono', placeholder: 'python -u /content/src/train.py' });
  command.value = spec.command || '';
  const syncMode = () => { script.hidden = mode.value !== 'script'; command.hidden = !script.hidden; };
  mode.onchange = syncMode;
  syncMode();
  const packages = input('torch, transformers, datasets', (spec.packages || []).join(', '));
  const requirements = input(join(baseDir(), 'requirements.txt'), spec.requirementsPath || '');
  const estimate = el('input', { type: 'number', min: 1, placeholder: '60', value: presetJob?.estimatedMinutes || '' });
  const autoStop = toggle(
    t('训练成功后自动释放实例（失败/中断始终保留供调试）', 'Release on success (always keep on failure/interrupt for debug)'),
    presetJob?.autoStop ?? true,
    () => {},
  );
  const onFailure = toggle(
    t('训练启动后若报错，仍尝试拉取已生成的产物', 'Pull partial artifacts if training fails after launch'),
    presetJob?.downloadOnFailure ?? false,
    () => {},
  );
  const policyNote = box('wb-policy-note',
    row(icon('shield-check', 15), el('strong', {}, t('抢卡锁定与在线调试保护', 'Runtime Lock & Debug Protection'))),
    el('p', { class: 'small' }, t(
      '从获取到实例起直至训练成功完成（exitCode = 0）前，环境准备报错、代码异常或手动中断进程均不会销毁实例，可直接修改代码或补装依赖后在此实例秒级复跑。',
      'Once acquired, environment errors, non-zero exit codes, or manual interrupts never destroy the GPU—fix code or packages and re-run immediately on the same VM.',
    )));
  const form = box('stack wb-form',
    policyNote,
    field(t('任务名称', 'Job name'), name), field(t('目标计算实例', 'Target runtime'), target), allocationBox,
    uploads.node,
    field(t('依赖包 (uv / pip)', 'Packages (uv / pip)'), packages), field('requirements.txt', requirements),
    field(t('训练入口', 'Entry point'), mode), command, script,
    field(t('预计时长（分钟）', 'Estimated minutes'), estimate),
    downloads.node, onFailure, autoStop);
  drawer(presetJob?.status ? t('修复 / 复跑训练任务', 'Fix & re-run training job') : t('新建全自动训练任务', 'New automated training job'),
    form, t('提交训练任务', 'Submit training job'), async () => {
      const entry = mode.value === 'script' ? script.value.trim() : command.value.trim();
      if (!entry) throw Error(t('请填写训练入口', 'Provide a command or script'));
      if (!estimate.checkValidity()) throw Error(t('预计时长必须是正整数', 'Estimated minutes must be a positive integer'));
      const job = {
        ...(target.value ? { sessionId: target.value } : { ...allocation.read(), reuse: false }),
        name: name.value.trim() || undefined,
        [mode.value === 'script' ? 'scriptPath' : 'command']: entry,
        ...(spec.args?.length && mode.value === 'script' ? { args: spec.args } : {}),
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        requirementsPath: requirements.value.trim() || undefined,
        packages: packages.value.split(/[,\s，]+/).filter(Boolean),
        estimatedMinutes: estimate.value ? Number(estimate.value) : undefined,
        uploadPaths: uploads.read(), downloadPaths: downloads.read(),
        autoStop: checked(autoStop), stopOnFailure: false, downloadOnFailure: checked(onFailure),
      };
      if (job.sessionId) {
        if (!session(job.sessionId)) throw Error(t('实例已释放，请重新选择', 'Runtime no longer available'));
      } else {
        if (!state.data.accounts.some(a => !a.frozen && (a.isActive || job.multiAccountRace))) {
          throw Error(t('请先选择可用账号', 'Select an available account first'));
        }
        if (!await confirmAction(t('提交训练并按回退队列启动计费实例：', 'Submit training and start billed compute: ') +
          job.specs.join(' → ') + '?')) return false;
      }
      await mutate('jobs/submit', job);
      if (state.tab !== 'jobs') state.navigate?.('jobs');
      toast(t('已提交训练任务', 'Job submitted'));
    });
}

function svg(name, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function lossChart(history) {
  const points = history.filter(p => Number.isFinite(p.loss));
  if (!points.length) return null;
  const values = points.flatMap(p => [p.loss, p.valLoss]).filter(Number.isFinite);
  const low = Math.min(...values), high = Math.max(...values);
  const x = i => points.length > 1 ? 5 + (i / (points.length - 1)) * 390 : 200;
  const y = n => high === low ? 54 : 99 - (n - low) / (high - low) * 90;
  const plot = svg('svg', { viewBox: '0 0 400 108', preserveAspectRatio: 'none', role: 'img',
    'aria-label': t('训练损失曲线', 'Training loss curve'), tabindex: 0 });
  for (const line of [9, 39, 69, 99]) {
    plot.append(svg('line', { x1: 0, x2: 400, y1: line, y2: line, stroke: 'var(--cb-line)', 'stroke-dasharray': '4 4' }));
  }
  function series(key, color) {
    const coords = points.map((p, i) => Number.isFinite(p[key]) ? [x(i), y(p[key])] : null).filter(Boolean);
    if (!coords.length) return;
    plot.append(svg('polyline', { points: coords.join(' '), fill: 'none', stroke: color, 'stroke-width': 2,
      'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }),
    svg('circle', { cx: coords.at(-1)[0], cy: coords.at(-1)[1], r: 0.2,
      fill: color, stroke: color, 'stroke-width': 5, 'vector-effect': 'non-scaling-stroke' }));
  }
  series('loss', 'var(--cb-blue)');
  series('valLoss', 'var(--cb-green)');
  const guide = svg('line', { y1: 1, y2: 107, stroke: 'var(--cb-muted)', 'stroke-dasharray': '3 3', opacity: 0 });
  const dot = svg('circle', { r: 0.2, fill: 'var(--cb-blue)', stroke: 'var(--cb-blue)', opacity: 0,
    'stroke-width': 8, 'vector-effect': 'non-scaling-stroke' });
  plot.append(guide, dot);
  const detail = box('wb-inspect mono small');
  const min = Math.min(...points.map(p => p.loss));
  let cursor = points.length - 1;
  function inspect(i) {
    cursor = Math.min(points.length - 1, Math.max(0, i));
    const p = points[cursor];
    detail.textContent = 'Step ' + p.step + ' · Loss ' + digits(p.loss) +
      (p.valLoss == null ? '' : ' · Val ' + digits(p.valLoss));
    guide.setAttribute('x1', x(cursor));
    guide.setAttribute('x2', x(cursor));
    dot.setAttribute('cx', x(cursor));
    dot.setAttribute('cy', y(p.loss));
    guide.setAttribute('opacity', '1');
    dot.setAttribute('opacity', '1');
  }
  function reset() {
    guide.setAttribute('opacity', '0');
    dot.setAttribute('opacity', '0');
    detail.textContent = t('最低 ', 'Min ') + digits(min) + ' · ' + t('最新 ', 'Latest ') + digits(points.at(-1).loss);
  }
  plot.onpointermove = e => {
    const rect = plot.getBoundingClientRect();
    inspect(Math.round(((e.clientX - rect.left) / rect.width * 400 - 5) / 390 * (points.length - 1)));
  };
  plot.onkeydown = e => {
    if (!['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    e.preventDefault();
    inspect(cursor + (e.key === 'ArrowRight' ? 1 : -1));
  };
  plot.onpointerleave = plot.onblur = reset;
  plot.onfocus = () => inspect(cursor);
  reset();
  return box('wb-chart', head(row(el('span', { class: 'wb-train' }, 'Loss'),
    points.some(p => p.valLoss != null) ? el('span', { class: 'wb-val' }, 'Val loss') : null), detail),
    plot, head(note('Step ' + points[0].step), note(points.length > 1 ? points.at(-1).step : '')));
}

const openLogs = new Map();
const selectedRuns = new Map();
const seenRunCounts = new Map();
let openRunMenuKey = null;
let runMenuListenerBound = false;
let jobFilter = 'all';

const trainOkPullFailed = job =>
  job?.status === 'failed' && job?.exitCode === 0 && Boolean(job?.downloadError);

function ensureRunMenuListeners() {
  if (runMenuListenerBound || typeof document === 'undefined') return;
  runMenuListenerBound = true;
  document.addEventListener('pointerdown', e => {
    if (!openRunMenuKey) return;
    if (e.target?.closest?.('.wb-run-dropdown')) return;
    openRunMenuKey = null;
    render();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && openRunMenuKey) {
      openRunMenuKey = null;
      render();
    }
  });
}

async function sendFailureToAgent(job, live) {
  const text = job.logTail || job.error || '';
  const hw = job.hardware?.gpuName || job.accelerator || live?.accelerator || 'GPU';
  const retentionLine = live
    ? t(
        `\n[重要] 已抢到的实例仍在线保留中（sessionId: ${live.id}，硬件: ${hw}）。严禁销毁实例或重新抢卡！请直接复用该 sessionId 在线调试、修复代码或补装依赖后复跑训练。\n`,
        `\n[IMPORTANT] Acquired runtime is STILL ONLINE and retained for debugging (sessionId: ${live.id}, hardware: ${hw}). DO NOT stop this runtime or snipe a new one! Debug/fix in place and re-run using this sessionId.\n`,
      )
    : '\n';
  const message = t('请诊断并修复这次 Colab 训练失败：', 'Please diagnose and fix this Colab training failure: ') +
    (job.name || job.id) + ' (' + job.id + ')' + retentionLine +
    (job.error ? t('错误摘要：', 'Error: ') + job.error + '\n' : '') + text.slice(-6000);
  if (!window.sidecar?.conversationId || !window.sidecar.agent?.sendMessage) return copy(message);
  await window.sidecar.agent.sendMessage(message);
  toast(t('已发送至当前对话', 'Sent to conversation'));
}

function jobLog(job, live) {
  const text = job.logTail || job.error || '';
  const defaultOpen = openLogs.has(job.id) || Boolean(live && job.status === 'failed' && text);
  const log = el('pre', { class: 'wb-log mono' }, text || t('暂无日志输出', 'No log output'));
  const details = el('details', { class: 'wb-logs', open: defaultOpen },
    el('summary', {}, 'train.log'), log);
  function restoreScroll() {
    if (!details.open || !details.isConnected) return;
    log.scrollTop = openLogs.get(job.id) ?? log.scrollHeight;
  }
  details.ontoggle = () => {
    if (!details.isConnected) return;
    if (details.open) {
      if (!openLogs.has(job.id)) openLogs.set(job.id, null);
      restoreScroll();
    } else openLogs.delete(job.id);
  };
  if (details.open) requestAnimationFrame(restoreScroll);
  log.onscroll = () => {
    if (details.open && details.isConnected) {
      const pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
      openLogs.set(job.id, pinned ? null : log.scrollTop);
    }
  };
  return box('wb-log-section', details,
    box('wb-log-actions', tool(t('复制日志', 'Copy log'), 'copy', () => copy(text)),
      job.status === 'failed' ? tool(t('发送日志到会话让 Agent 修复', 'Send log to Agent to fix'), 'send', () => sendFailureToAgent(job, live)) : null));
}

function statusText(status) {
  const labels = {
    queued: ['排队中', 'Queued'], acquiring: ['抢卡中', 'Acquiring'], preparing: ['准备环境', 'Preparing'],
    running: ['训练中', 'Training'], downloading: ['拉取产物', 'Downloading'], stopping: ['释放中', 'Stopping'],
    completed: ['已完成', 'Completed'], failed: ['失败', 'Failed'], cancelled: ['已中断', 'Interrupted'],
    retained: ['已保留调试', 'Kept for debug'], skipped: ['已跳过', 'Skipped'], pending: ['待执行', 'Pending'],
  };
  return labels[status] ? t(...labels[status]) : status;
}

function stepsList(steps, now, job, live) {
  const names = {
    acquire: t('获取实例', 'Acquire runtime'),
    prepare: t('环境准备', 'Prepare environment'),
    train: t('执行训练', 'Run training'),
    download: t('拉取产物', 'Pull artifacts'),
    stop: t('成功后释放', 'Release on success'),
  };
  return box('wb-steps', steps.map(step => {
    const isRetainedStop = step.name === 'stop' && (
      step.status === 'retained' ||
      (live && (job.status === 'failed' || job.status === 'cancelled') && step.status !== 'completed')
    );
    const effectiveStatus = isRetainedStop ? 'retained' : step.status;
    const stepLabel = step.name === 'stop'
      ? (isRetainedStop
          ? t('实例保护', 'Runtime lock')
          : step.status === 'completed'
            ? t('释放实例', 'Release runtime')
            : t('成功后释放', 'Release on success'))
      : (names[step.name] || step.name);
    const glyph = {
      completed: 'check', failed: 'x', running: 'activity',
      cancelled: 'x', retained: 'shield-check',
    }[effectiveStatus] || 'clock-3';
    return box('wb-step wb-' + effectiveStatus, icon(glyph, 14), el('span', {}, stepLabel),
      el('span', { class: 'small' }, statusText(effectiveStatus)),
      note(step.startedAt ? duration(((step.endedAt || now) - step.startedAt) / 1000) : '–'));
  }));
}

function telemetryChips(hw, running) {
  if (!hw) return null;
  const items = [];
  if (running && Number.isFinite(hw.gpuUtilPct)) items.push(pill('GPU ' + hw.gpuUtilPct + '%', hw.gpuUtilPct >= 70 ? 'green' : 'blue'));
  if (Number.isFinite(hw.vramTotalMb) && hw.vramTotalMb > 0) {
    const totalGb = (hw.vramTotalMb / 1024).toFixed(0);
    const label = Number.isFinite(hw.vramUsedMb) && running
      ? t('显存 ', 'VRAM ') + (hw.vramUsedMb / 1024).toFixed(1) + '/' + totalGb + ' GB'
      : totalGb + ' GB VRAM';
    items.push(pill(label, ''));
  }
  if (running && Number.isFinite(hw.ramUsedMb) && Number.isFinite(hw.ramTotalMb) && hw.ramTotalMb > 0) {
    items.push(pill('RAM ' + (hw.ramUsedMb / 1024).toFixed(0) + '/' + (hw.ramTotalMb / 1024).toFixed(0) + ' GB', ''));
  }
  if (running && Number.isFinite(hw.gpuTempC)) items.push(pill(hw.gpuTempC + '°C', ''));
  return items.length ? row(...items) : null;
}

function debugPanel(job, live, hardware) {
  if (job.status !== 'failed' && job.status !== 'cancelled') return null;
  if (live) {
    return box('wb-debug-card wb-debug-live',
      head(
        row(icon('shield-check', 15), el('strong', {}, t('实例已锁定保留 · 免重新抢卡', 'GPU Retained · Ready for Debug'))),
        pill(hardware || live.accelerator || 'GPU', 'green'),
      ),
      el('p', { class: 'small' }, t(
        '该实例当前仍在线且处于保活保护中。您可以直接进入终端排错、让 Agent 修改代码/依赖，或基于原配置直接在此实例复跑。',
        'This runtime remains online under keepalive protection. Debug in console, ask the Agent to patch code/packages, or re-run directly on this GPU.',
      )),
      box('wb-debug-actions',
        btn(t('让 Agent 修复并复跑', 'Ask Agent to fix & re-run'), 'bot', () => sendFailureToAgent(job, live), 'primary'),
        btn(t('在此实例改参复跑', 'Re-run on this GPU'), 'rotate-cw', () => openTraining({ ...job, sessionId: live.id }), 'ghost'),
        btn(t('进入终端调试', 'Debug in console'), 'square-terminal', () => state.navigate?.('console', live.id), 'ghost')));
  }
  return box('wb-debug-card',
    row(
      btn(t('发送报错给 Agent 修复', 'Ask Agent to diagnose'), 'bot', () => sendFailureToAgent(job, null), 'ghost'),
      btn(t('复用配置新建任务', 'Clone & re-submit'), 'rotate-cw', () => openTraining(job), 'ghost')));
}

function groupJobsByMachine(rawJobs) {
  const map = new Map();
  for (const job of rawJobs) {
    const key = job.sessionId ? 'session:' + job.sessionId : 'pending:' + job.id;
    let entry = map.get(key);
    if (!entry) {
      entry = { key, sessionId: job.sessionId || null, runs: [] };
      map.set(key, entry);
    }
    entry.runs.push(job);
  }
  const groups = [];
  for (const entry of map.values()) {
    entry.runs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const runs = entry.runs;
    const activeRun = runs.find(r => !finished(r)) || null;
    const latestRun = activeRun || runs[runs.length - 1];
    const live = entry.sessionId ? session(entry.sessionId) : null;
    const startCandidates = [
      live?.createdAt,
      ...runs.map(r => r.sessionCreatedAt),
      ...runs.map(r => r.createdAt),
    ].filter(Number.isFinite);
    const startAt = startCandidates.length ? Math.min(...startCandidates) : latestRun.createdAt;
    const stoppedRecord = [...runs].reverse().find(r => Number.isFinite(r.sessionStoppedAt));
    const endAt = (live || activeRun)
      ? null
      : (stoppedRecord?.sessionStoppedAt ||
         Math.max(...runs.map(r => r.endedAt || r.updatedAt || r.createdAt || 0)));
    const verifiedStopped = !live && runs.some(r => r.stopResult?.verifiedClean);
    const category = activeRun
      ? 'active'
      : latestRun.status === 'completed'
        ? 'completed'
        : 'debug';
    const sortTs = Math.max(...runs.map(r => r.updatedAt || r.endedAt || r.createdAt || 0));
    groups.push({
      ...entry,
      runs,
      activeRun,
      latestRun,
      live,
      startAt,
      endAt,
      verifiedStopped,
      category,
      sortTs,
    });
  }
  groups.sort((a, b) =>
    Number(Boolean(b.activeRun)) - Number(Boolean(a.activeRun)) ||
    Number(Boolean(b.live)) - Number(Boolean(a.live)) ||
    b.sortTs - a.sortTs);
  return groups;
}

function resolveSelectedRun(group) {
  const prevCount = seenRunCounts.get(group.key) || 0;
  if (group.runs.length !== prevCount) {
    seenRunCounts.set(group.key, group.runs.length);
    if (prevCount > 0) selectedRuns.set(group.key, group.latestRun.id);
  }
  const wantedId = selectedRuns.get(group.key);
  const found = wantedId ? group.runs.find(r => r.id === wantedId) : null;
  return found || group.latestRun;
}

function runDropdown(group, selectedJob, now) {
  const { runs, latestRun } = group;
  if (runs.length <= 1) return null;
  ensureRunMenuListeners();
  const selectedIdx = runs.indexOf(selectedJob);
  const isOpen = openRunMenuKey === group.key;
  const isHistorical = selectedJob.id !== latestRun.id;

  const trigger = el('button', {
    type: 'button',
    class: 'wb-run-trigger' + (isOpen ? ' open' : '') + (isHistorical ? ' historical' : ''),
    'aria-expanded': String(isOpen),
    onclick: e => {
      e.stopPropagation();
      openRunMenuKey = isOpen ? null : group.key;
      render();
    },
  },
    el('span', {}, t(`第 ${selectedIdx + 1} / ${runs.length} 轮`, `Run ${selectedIdx + 1}/${runs.length}`)),
    icon('chevron-down', 13));

  const menu = isOpen ? box('wb-run-menu',
    ...[...runs].map((run, idx) => ({ run, idx })).reverse().map(({ run, idx }) => {
      const isSel = run.id === selectedJob.id;
      const isRunActive = !finished(run);
      const pullAbort = trainOkPullFailed(run);
      const stateCls = isRunActive
        ? 'is-running'
        : run.status === 'completed'
          ? 'is-ok'
          : pullAbort
            ? 'is-warn'
            : 'is-fail';
      const glyph = isRunActive ? 'activity' : run.status === 'completed' ? 'check' : pullAbort ? 'circle-alert' : 'x';
      const statusLabel = pullAbort ? t('拉取中断', 'Pull aborted') : statusText(run.status);
      const runEnd = finished(run) ? (run.endedAt || run.updatedAt) : null;
      const runDur = duration(((runEnd || now) - run.createdAt) / 1000);
      return el('button', {
        type: 'button',
        class: `wb-run-option ${stateCls}${isSel ? ' selected' : ''}`,
        onclick: e => {
          e.stopPropagation();
          selectedRuns.set(group.key, run.id);
          openRunMenuKey = null;
          render();
        },
      },
        box('wb-opt-top',
          row(icon(glyph, 13),
            el('strong', {}, t(`第 ${idx + 1} 轮`, `#${idx + 1}`)),
            el('span', { class: 'wb-opt-name' }, run.name || run.id.slice(0, 8))),
          el('span', { class: 'wb-opt-status' }, statusLabel)),
        el('div', { class: 'wb-opt-meta' }, `${fullLocalTime(run.createdAt)} · ${runDur}`));
    })) : null;

  return box('wb-run-dropdown', trigger, menu);
}

function machineCard(group) {
  const { runs, activeRun, latestRun, live, startAt, endAt, verifiedStopped } = group;
  const job = resolveSelectedRun(group);
  const selectedIdx = runs.indexOf(job);
  const isLatest = job.id === latestRun.id;
  const done = finished(job);
  const machineDone = !activeRun;
  const hwObj = live?.hardware || latestRun.hardware || job.hardware;
  const hardware = hwObj?.gpuName || latestRun.accelerator || live?.accelerator || job.accelerator;
  const owner = userName(latestRun.accountId || live?.accountId || job.accountId);
  const now = Date.now(), eta = job.autoEta || {};
  const pct = Math.round(Math.min(1, Math.max(0, job.progress || 0)) * 1000) / 10;
  const remaining = eta.estimatedEndAt ? (eta.estimatedEndAt - now) / 1000 : eta.remainingSeconds;

  const jobPullAbort = trainOkPullFailed(job);
  const retainedLive = Boolean(live && isLatest && !activeRun && (job.status === 'failed' || job.status === 'cancelled'));
  const badgeText = !done
    ? statusText(job.status)
    : job.status === 'completed'
      ? statusText('completed')
      : jobPullAbort
        ? t('训练完成 · 拉取中断', 'Train OK · Pull aborted')
        : retainedLive
          ? (job.status === 'cancelled' ? t('已中断 · 实例保留中', 'Stopped · GPU kept') : t('待调试 · 实例保留中', 'Debug · GPU kept'))
          : statusText(job.status);
  const tint = !done
    ? 'blue'
    : job.status === 'completed'
      ? 'green'
      : (retainedLive || jobPullAbort)
        ? 'amber'
        : job.status === 'failed'
          ? 'red'
          : '';

  const metrics = [
    ['Epoch', job.epoch, job.totalEpochs], ['Step', job.step, job.totalSteps],
    ['Loss', job.loss], ['LR', job.lr],
  ];
  const hasMetrics = metrics.some(([, v]) => Number.isFinite(v));
  const validEta = !done && Number.isFinite(remaining) && remaining > 0;
  const showProgress = pct > 0 || validEta || job.status === 'completed';
  const showMetrics = hasMetrics;

  const auto = activeRun ? toggle(t('成功后自动释放（失败保留）', 'Release on success (keep on fail)'), !!activeRun.autoStop, autoStop =>
    mutate('jobs/update', { jobId: activeRun.id, autoStop })) : null;
  if (auto) auto.querySelector('input').disabled = activeRun.status === 'stopping' || !!activeRun.cancelRequested;

  const interruptBtn = activeRun ? btn(t('中断进程（保留实例）', 'Stop process (keep GPU)'), 'square', async () => {
    if (!await confirmAction(t(
      '仅终止当前训练进程并保留已抢到的 GPU 实例供调试或修改代码，确认中断吗？',
      'Stop only the training process and keep the acquired GPU online for debugging?',
    ))) return;
    await mutate('jobs/cancel', { jobId: activeRun.id, stopRuntime: false });
  }, 'danger') : null;
  if (interruptBtn) interruptBtn.disabled = activeRun.status === 'stopping' || !!activeRun.cancelRequested;

  const finishedRuns = runs.filter(finished);
  const removeBtn = machineDone && finishedRuns.length ? btn(t('移除记录', 'Remove'), 'trash-2', async () => {
    const promptText = runs.length > 1
      ? t(`移除该实例的全部 ${finishedRuns.length} 轮训练/调试记录（不会影响在线实例）：${latestRun.name || latestRun.id}?`,
          `Remove all ${finishedRuns.length} run records for this runtime (live VMs unaffected): ${latestRun.name || latestRun.id}?`)
      : t('移除此条历史任务记录（不会影响在线实例）：', 'Remove job record (live VMs unaffected): ') + (latestRun.name || latestRun.id) + '?';
    if (!await confirmAction(promptText)) return;
    for (const r of finishedRuns) {
      await api('jobs/remove', { jobId: r.id });
      openLogs.delete(r.id);
    }
    selectedRuns.delete(group.key);
    seenRunCounts.delete(group.key);
    if (openRunMenuKey === group.key) openRunMenuKey = null;
    await refresh();
  }, 'ghost') : null;

  const releaseLiveBtn = (machineDone && live)
    ? btn(t('释放此实例', 'Release GPU'), 'power', async () => {
        if (!await confirmAction(t('确认结束调试/训练并释放实例 ', 'Finish and release runtime ') + describe(live) + '?')) return;
        await mutate('runtimes/stop', { sessionId: live.id });
      }, latestRun.status === 'completed' ? 'danger' : 'ghost')
    : null;

  const footerStatus = verifiedStopped
    ? row(icon('circle-check', 14), note(t('实例已安全释放 (0.00 CU/hr)', 'Runtime released (0.00 CU/hr)')))
    : live
      ? row(icon('shield-check', 14), note(t('实例在线保留中（30m 无操作兜底释放）', 'Runtime online & protected (30m idle safety net)')))
      : note(t('实例已离线', 'Runtime offline'));

  const runEndAt = done ? (job.endedAt || job.updatedAt) : null;
  const runSpanSec = ((runEndAt || now) - job.createdAt) / 1000;
  const timeTip = runs.length > 1
    ? t(`实例总周期：${fullLocalRange(startAt, endAt)}（共 ${runs.length} 轮）`, `VM span: ${fullLocalRange(startAt, endAt)} (${runs.length} runs)`)
    : undefined;

  const rawErr = job.error || job.connectionError;
  const errorBox = rawErr
    ? box(jobPullAbort || !isLatest ? 'wb-error wb-error-soft' : 'wb-error',
        jobPullAbort
          ? t(`远端训练已完成 (exitCode = 0)，仅拉取产物中断：${rawErr}`, `Remote training succeeded (exitCode = 0); artifact pull interrupted: ${rawErr}`)
          : (!isLatest
              ? t(`[第 ${selectedIdx + 1} 轮历史调试记录] `, `[Run #${selectedIdx + 1} debug log] `) + rawErr
              : rawErr))
    : null;

  return box('card stack wb-job' + (retainedLive ? ' wb-job-retained' : ''),
    box('wb-header-group',
      head(title(job.name || job.id), pill(badgeText, tint)),
      head(note([hardware, owner].filter(Boolean).join(' · ')),
        row(icon('clock-3', 13), note(duration(runSpanSec)))),
      head(el('span', { class: 'small muted wb-date-text', ...(timeTip ? { title: timeTip } : {}) }, fullLocalRange(job.createdAt, runEndAt)),
        runDropdown(group, job, now))),
    isLatest ? telemetryChips(hwObj, Boolean(activeRun)) : null,
    showProgress ? box('wb-progress',
      head(el('strong', {}, pct + '%'), validEta ?
        row(note(t('预计剩余 ', 'Remaining ') + duration(remaining)),
          eta.estimatedEndAt && eta.estimatedEndAt > now ? note(t('· 约 ', '· ~') + clock(eta.estimatedEndAt)) : null) : null),
      el('progress', { value: pct, max: 100, 'aria-label': t('训练进度', 'Training progress') })) : null,
    showMetrics ? box('wb-metrics', metrics.map(([caption, value, total]) =>
      box('', note(caption), el('strong', {}, digits(value) + (total ? '/' + total : ''))))) : null,
    box('wb-training', lossChart(job.lossHistory || []), stepsList(job.steps || [], now, job, live)),
    errorBox,
    isLatest && machineDone ? debugPanel(latestRun, live, hardware) : null,
    jobLog(job, live),
    head(machineDone ? footerStatus : auto, machineDone ? row(releaseLiveBtn, removeBtn) : interruptBtn));
}

function jobsView() {
  const rawJobs = state.data.jobs || [];
  const allGroups = groupJobsByMachine(rawJobs);
  const activeCount = allGroups.filter(g => g.category === 'active').length;
  const debugCount = allGroups.filter(g => g.category === 'debug').length;
  const completedCount = allGroups.filter(g => g.category === 'completed').length;
  const finishedRecords = rawJobs.filter(j => finished(j) &&
    !rawJobs.some(other => other.sessionId && other.sessionId === j.sessionId && !finished(other)));
  if (jobFilter === 'active' && !activeCount) jobFilter = 'all';

  const visibleGroups = allGroups.filter(g => {
    if (jobFilter === 'active') return g.category === 'active';
    if (jobFilter === 'debug') return g.category === 'debug';
    if (jobFilter === 'completed') return g.category === 'completed';
    return true;
  });

  const idleReady = (state.data.sessions || []).filter(s =>
    s.status === 'ready' && !rawJobs.some(j => j.sessionId === s.id && !finished(j)));

  const filters = allGroups.length ? box('wb-filters',
    ...[
      ['all', t('全部实例', 'All VMs'), allGroups.length],
      ['active', t('进行中', 'Active'), activeCount],
      ['debug', t('待调试 / 未完成', 'Debug / Failed'), debugCount],
      ['completed', t('已完成', 'Completed'), completedCount],
    ].map(([id, label, count]) => el('button', {
      type: 'button',
      class: 'wb-filter' + (jobFilter === id ? ' active' : ''),
      onclick: () => { jobFilter = id; render(); },
    }, label, el('span', { class: 'wb-filter-count' }, String(count))))) : null;

  const finishedGroupCount = allGroups.filter(g => !g.activeRun).length;
  const clearHistoryBtn = finishedGroupCount > 1 && finishedRecords.length > 0 ? btn(
    t('清理历史卡片', 'Clear history'),
    'trash-2',
    async () => {
      if (!await confirmAction(t(
        `确认清理 ${finishedGroupCount} 张已结束实例卡片（共 ${finishedRecords.length} 轮记录）吗？（不会停止或释放任何在线 GPU 实例）`,
        `Clear ${finishedGroupCount} finished VM cards (${finishedRecords.length} run records)? (No online GPU runtime will be stopped)`,
      ))) return;
      for (const j of finishedRecords) {
        await api('jobs/remove', { jobId: j.id });
        openLogs.delete(j.id);
      }
      selectedRuns.clear();
      seenRunCounts.clear();
      await refresh();
      toast(t('历史任务记录已清理', 'History cleared'));
    },
    'ghost',
  ) : null;

  const protectionBanner = idleReady.length
    ? box('wb-policy-banner wb-policy-live',
        ...idleReady.map(s => head(
          row(icon('shield-check', 16),
            el('strong', {}, t('在线就绪实例（已锁定保护）：', 'Protected Ready GPU: ') + describe(s)),
            s.hardware?.vramTotalMb ? pill((s.hardware.vramTotalMb / 1024).toFixed(0) + ' GB VRAM', 'green') : null),
          row(
            btn(t('在此实例启动训练', 'Run job on this GPU'), 'play', () => openTraining({ sessionId: s.id }), 'primary'),
            btn(t('终端调试', 'Console'), 'square-terminal', () => state.navigate?.('console', s.id), 'ghost')))))
    : box('wb-policy-banner',
        row(icon('shield-check', 15),
          el('span', {},
            el('strong', {}, t('单实例全流程卡片与锁卡保护：', 'Unified VM Card & GPU Lock: ')),
            t('同一实例从获取到销毁前的所有调试/复跑共用一张记录卡片；训练成功完成（exitCode = 0）前禁止自动销毁实例。',
              'All debug and retry runs on an acquired VM share a single lifecycle card until the VM is released; GPUs are never auto-destroyed on failure.'))));

  const countCaption = rawJobs.length > allGroups.length
    ? `${allGroups.length} ${t('台实例', 'VMs')} (${rawJobs.length} ${t('轮', 'runs')})`
    : String(allGroups.length);

  return box('stack wb-root',
    head(
      row(title(t('训练记录', 'Training Records') + ' · ' + countCaption), filters),
      row(clearHistoryBtn, btn(t('新建训练任务', 'New training job'), 'plus', () => openTraining(), 'primary')),
    ),
    protectionBanner,
    visibleGroups.length
      ? box('wb-grid', visibleGroups.map(machineCard))
      : empty('list-checks', allGroups.length ? t('当前筛选下暂无记录', 'No records match this filter') : t('暂无训练任务', 'No training jobs')));
}

let selectedSession, pendingInitialDir = '';
const consoles = new Map();

export function selectSession(id, initialDir = '') {
  selectedSession = id;
  if (initialDir) pendingInitialDir = initialDir;
}

function notebookOutput(result) {
  const fragment = document.createDocumentFragment();
  function text(value, error = false) {
    if (Array.isArray(value)) value = value.join('');
    if (value) fragment.append(el('pre', { class: 'mono' + (error ? ' wb-trace' : '') },
      String(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')));
  }
  let hasError = false;
  for (const output of result.outputs || []) {
    if (output.output_type === 'error') {
      hasError = true;
      text(output.traceback?.join('\n') || output.ename + ': ' + output.evalue, true);
    } else if (output.output_type === 'stream') text(output.text, output.name === 'stderr');
    else {
      const mime = ['image/png', 'image/jpeg'].find(key => output.data?.[key]);
      if (!mime) text(output.data?.['text/plain']);
      else {
        const image = output.data[mime];
        fragment.append(el('img', { alt: t('输出图像', 'Output image'),
          src: 'data:' + mime + ';base64,' + (Array.isArray(image) ? image.join('') : image) }));
      }
    }
  }
  if (!fragment.childNodes.length) text(result.text);
  if (result.error && !hasError) text(result.error.traceback?.join('\n') ||
    result.error.evalue || String(result.error), true);
  return fragment;
}

function updateOutput(model) {
  const { output, execute, badge, notebook } = model.nodes;
  const busy = !!model.runId;
  const kernel = session(model.id)?.kernelState;
  const hasJob = !!model.id && state.data.jobs.some(j => j.sessionId === model.id && !['failed', 'completed', 'cancelled'].includes(j.status));
  const running = busy || kernel === 'busy';
  const idle = kernel === 'idle';
  badge.replaceChildren(pill(
    running ? t('内核忙碌', 'Kernel busy') :
    hasJob ? t('训练中 · 终端可用', 'Job active · Console free') :
    idle ? t('终端空闲', 'Console ready') : t('内核待确认', 'Kernel unknown'),
    running ? 'amber' : (hasJob || idle) ? 'green' : ''
  ));
  execute.disabled = notebook.disabled = !model.id || busy;
  const pinned = output.scrollTop + output.clientHeight >= output.scrollHeight - 5;
  const content = notebookOutput(model.output);
  if (content.childNodes.length) output.replaceChildren(content);
  else output.replaceChildren(note(busy ? t('执行中…', 'Running…') :
    model.hasRun ? t('执行完成，无输出', 'Completed without output') : t('暂无输出', 'No output')));
  if (pinned) output.scrollTop = output.scrollHeight;
}

async function runConsole(model, payload, notebook = false) {
  if (!model.id || model.runId) return;
  const runId = crypto.randomUUID(), sessionId = model.id;
  model.runId = runId;
  model.output = {};
  model.hasRun = true;
  updateOutput(model);
  let timer;
  async function stream() {
    if (model.runId !== runId) return;
    try {
      const data = await api('console/output', { runId });
      if (model.runId === runId && data.outputs?.length) {
        model.output = data;
        updateOutput(model);
      }
    } catch { /* Execution request reports final errors and authoritative outputs. */ }
    if (model.runId === runId) timer = setTimeout(stream, 700);
  }
  if (!notebook) timer = setTimeout(stream, 500);
  try {
    const result = await api(notebook ? 'console/run-notebook' : 'console/exec', { ...payload, sessionId, runId });
    model.output = notebook ? {
      text: t('已执行单元格：', 'Executed cells: ') + result.executed + '\n' + result.outputPath, error: result.error,
    } : result;
  } catch (e) {
    model.output = { error: e.message };
  } finally {
    model.runId = null;
    clearTimeout(timer);
    updateOutput(model);
    loadHistory(model);
    refresh().catch(fail);
  }
}

function openNotebook(model) {
  const source = input(join(baseDir(), 'train.ipynb'));
  const dest = input(t('默认：原文件名_output.ipynb', 'Default: name_output.ipynb'));
  drawer(t('执行 Notebook', 'Run notebook'), box('stack',
    field(t('本地 Notebook', 'Local notebook'), source),
    field(t('输出路径', 'Output path'), dest)), t('执行', 'Run'), () => {
    const inputPath = source.value.trim();
    if (!inputPath.toLowerCase().endsWith('.ipynb')) throw Error(t('请选择 .ipynb 文件', 'Expected an .ipynb file'));
    if (dest.value.trim() === inputPath) throw Error(t('输出路径与输入路径相同', 'Choose a different output path'));
    runConsole(model, { inputPath, outputPath: dest.value.trim() || undefined }, true).catch(fail);
  });
}

function fillEditor(model, code, mode = 'python') {
  model.nodes.mode.value = model.mode = mode;
  model.nodes.editor.value = model.draft = code;
  model.nodes.editor.focus();
}

function renderHistory(model) {
  const { history } = model.nodes;
  const items = model.history || [];
  history.replaceChildren(...(items.length ? items.slice().reverse().map(entry => {
    const control = el('button', { type: 'button', class: 'wb-history-item', title: entry.code,
      onclick: () => fillEditor(model, entry.code) },
    note(clock(entry.ts)), el('span', { class: 'mono' }, entry.code), icon('chevron-right', 14));
    if (entry.error) control.classList.add('wb-trace');
    return control;
  }) : [note(t('暂无执行记录', 'No history'))]));
}

async function loadHistory(model) {
  if (!model.id) return;
  const request = ++model.historyVersion;
  try {
    const history = await api('console/history', { sessionId: model.id });
    if (model.historyVersion !== request) return;
    model.history = history;
    renderHistory(model);
  } catch (e) { fail(e); }
}

function byteCount(n) {
  if (!Number.isFinite(n)) return '–';
  const i = Math.min(4, Math.floor(Math.log2(Math.max(n, 1)) / 10));
  return (n / (1024 ** i)).toFixed(i ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

async function loadFiles(model, remotePath) {
  const request = ++model.fileVersion;
  model.fileError = null;
  model.loading = true;
  renderFiles(model);
  try {
    const listing = await api('files/list', { sessionId: model.id, remotePath });
    if (model.fileVersion !== request) return;
    model.dir = remotePath;
    model.pathDraft = remotePath;
    model.entries = (listing.content || []).slice().sort((a, b) =>
      Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
  } catch (error) {
    if (model.fileVersion === request) model.fileError = error.message;
  } finally {
    if (model.fileVersion === request) {
      model.loading = false;
      renderFiles(model);
    }
  }
}

function transferFile(model, name) {
  const upload = name == null;
  const local = input(t('文件或目录路径', 'File or directory'), upload ? baseDir() : join(baseDir(), name));
  const remote = input('/content', join(model.dir, name || ''));
  if (upload) {
    local.onchange = () => {
      if (remote.value === join(model.dir, '')) remote.value = join(model.dir, local.value.replace(/\/+$/, '').split('/').at(-1));
    };
  } else remote.readOnly = true;
  const submit = upload ? t('上传', 'Upload') : t('下载', 'Download');
  drawer(upload ? t('上传文件或目录', 'Upload file or folder') : t('下载文件或目录', 'Download file or folder'),
    box('stack', field(t('本地路径', 'Local path'), local), field(t('云端路径', 'Remote path'), remote)), submit, async () => {
      const localPath = local.value.trim(), remotePath = remote.value.trim();
      if (!localPath || !remotePath || remotePath.endsWith('/')) {
        throw Error(t('请填写完整的文件或目录路径', 'Enter full file or directory paths'));
      }
      await api(upload ? 'files/upload' : 'files/download', { sessionId: model.id, remotePath, localPath });
      toast(upload ? t('已上传', 'Uploaded') : t('下载完成', 'Downloaded'));
      if (upload) await loadFiles(model, model.dir);
    });
}

function renderFiles(model) {
  const { dir, entries, nodes } = model;
  const parts = dir.split('/').filter(Boolean);
  const crumb = parts.map((name, i) => {
    const path = '/' + parts.slice(0, i + 1).join('/');
    return [i ? icon('chevron-right', 13) : icon('folder-open', 15),
      el('button', { type: 'button', class: 'wb-link', onclick: () => loadFiles(model, path) }, name)];
  });
  nodes.crumb.replaceChildren(...crumb.flat());
  nodes.path.value = model.pathDraft || dir;
  nodes.up.disabled = !model.id || parts.length <= 1;
  const files = nodes.files;
  files.replaceChildren();
  if (model.loading) files.append(note(t('加载中…', 'Loading…')));
  else if (model.fileError) files.append(box('wb-error', model.fileError));
  else if (!entries?.length) files.append(note(model.id ? t('空目录', 'Empty directory') : t('未连接实例', 'No runtime connected')));
  else for (const item of entries) {
    const folder = item.type === 'directory';
    const remotePath = join(dir, item.name);
    const label = el(folder ? 'button' : 'span', {
      class: 'wb-file-label' + (folder ? ' wb-link' : ''), title: item.name,
    }, item.name);
    if (folder) label.onclick = () => loadFiles(model, remotePath);
    files.append(box('wb-file', icon(folder ? 'folder' : 'file', 15), label, note(byteCount(item.size)),
      row(tool(t('复制路径', 'Copy path'), 'copy', () => copy(remotePath)),
        tool(t('下载', 'Download'), 'download', () => transferFile(model, item.name)),
        tool(t('删除', 'Delete'), 'trash-2', async () => {
          if (!await confirmAction(t('删除云端文件或目录：', 'Delete remote file or directory: ') + remotePath + '?')) return;
          await api('files/delete', { sessionId: model.id, remotePath });
          await loadFiles(model, dir);
        }))));
  }
}

function fileBrowser(model) {
  const path = input('/content');
  path.setAttribute('aria-label', t('云端目录', 'Remote directory'));
  const load = () => loadFiles(model, path.value.trim().replace(/\/+$/, '') || '/content');
  path.oninput = () => { model.pathDraft = path.value; };
  path.onkeydown = e => { if (e.key === 'Enter') load(); };
  const reload = tool(t('刷新目录', 'Refresh directory'), 'refresh-cw', load);
  const up = tool(t('上级目录', 'Parent directory'), 'arrow-up', () =>
    loadFiles(model, model.dir.split('/').slice(0, -1).join('/')));
  const picker = el('input', { type: 'file', hidden: true });
  const quick = btn(t('选择文件', 'Choose file'), 'file', () => picker.click());
  quick.title = t('快速上传，最大 20 MB', 'Quick upload, up to 20 MB');
  picker.onchange = async () => {
    const file = picker.files[0];
    if (!file) return;
    const dir = model.dir;
    quick.disabled = true;
    try {
      if (file.size > 20 * 1024 ** 2) throw Error(t('文件超过 20 MB，请使用路径上传', 'Over 20 MB. Use path upload.'));
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      await api('files/quick-upload', { sessionId: model.id, remotePath: join(dir, file.name), base64 });
      toast(t('已上传', 'Uploaded'));
      if (model.dir === dir) await loadFiles(model, dir);
    } catch (e) { fail(e); }
    finally { quick.disabled = false; picker.value = ''; }
  };
  const upload = btn(t('路径上传', 'Upload path'), 'upload', () => transferFile(model));
  const crumb = row(), files = box('wb-files');
  const driveReady = Boolean(session(model.id)?.drive?.mounted || session(model.id)?.hardware?.driveMounted);
  const quickDirs = model.id ? row(
    el('button', {
      type: 'button',
      class: 'wb-filter' + (model.dir === '/content' ? ' active' : ''),
      onclick: () => loadFiles(model, '/content'),
    }, icon('folder', 13), '/content'),
    driveReady ? el('button', {
      type: 'button',
      class: 'wb-filter' + (model.dir.startsWith('/content/drive') ? ' active' : ''),
      onclick: () => loadFiles(model, '/content/drive'),
    }, icon('hard-drive', 13), 'Google Drive') : null,
  ) : null;
  if (!model.id) for (const control of [path, reload, quick, upload]) control.disabled = true;
  Object.assign(model.nodes, { crumb, files, path, up });
  renderFiles(model);
  if (model.id && !model.fileVersion) loadFiles(model, model.dir);
  return box('card stack wb-browser', head(row(title(t('云端文件', 'Cloud files')), quickDirs), row(quick, upload)), picker,
    crumb, box('wb-path', up, path, reload), files);
}

function consoleView() {
  const sessions = state.data.sessions || [];
  const active = session(selectedSession) || sessions[0];
  const id = selectedSession = active?.id || '';
  for (const key of consoles.keys()) if (key && !session(key)) consoles.delete(key);
  if (!consoles.has(id)) consoles.set(id, {
    id, draft: '', mode: 'python', output: {}, dir: pendingInitialDir || '/content', historyVersion: 0, fileVersion: 0,
  });
  const model = consoles.get(id);
  if (pendingInitialDir && model.dir !== pendingInitialDir) {
    model.dir = pendingInitialDir;
    model.pathDraft = '';
    model.fileVersion = 0;
  }
  pendingInitialDir = '';
  const target = el('select', { disabled: !id, 'aria-label': t('选择实例', 'Select runtime') },
    id ? sessions.map(s => option(s.id, describe(s))) : option('', t('暂无实例', 'No runtimes')));
  target.value = id;
  target.onchange = () => { selectSession(target.value); render(); };
  const badge = box('wb-kernel');
  const editor = el('textarea', { rows: 7, spellcheck: false, value: model.draft, class: 'mono wb-editor',
    'aria-label': t('代码编辑器', 'Code editor'), placeholder: 'print("Hello, Colab")' });
  editor.oninput = () => { model.draft = editor.value; };
  const mode = el('select', { class: 'wb-mode', 'aria-label': t('执行模式', 'Execution mode') },
    option('python', 'Python'), option('shell', 'Shell'), option('bash', '%%bash'));
  mode.value = model.mode;
  mode.onchange = () => { model.mode = mode.value; };
  const execute = btn(t('运行', 'Run'), 'play', async () => {
    const source = editor.value;
    if (!source.trim()) return editor.focus();
    const payload = mode.value === 'python' || /^\s*%%bash\b/.test(source) ? { code: source } :
      mode.value === 'bash' ? { bash: source } :
        { code: source.split('\n').map(line => line.trim() && !line.trim().startsWith('!') ? '!' + line : line).join('\n') };
    await runConsole(model, payload);
  }, 'primary');
  execute.title = 'Ctrl / Cmd + Enter';
  editor.onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      execute.click();
    }
  };
  const interrupt = tool(t('中断执行', 'Interrupt kernel'), 'square', async () => {
    await api('console/interrupt', { sessionId: id });
    toast(t('已请求中断', 'Interrupt requested'));
  }, 'danger');
  const restart = tool(t('重启内核', 'Restart kernel'), 'rotate-ccw', async () => {
    if (!await confirmAction(t('重启内核将清空当前内存，继续吗？', 'Restart kernel and clear memory?'))) return;
    await api('console/restart-kernel', { sessionId: id });
    model.output = {};
    model.hasRun = false;
    updateOutput(model);
    toast(t('内核已重启', 'Kernel restarted'));
  });
  interrupt.disabled = restart.disabled = !id;
  const notebook = btn('Notebook', 'notebook', () => openNotebook(model));
  const output = box('wb-output'), history = box('wb-history');
  const clear = tool(t('清空历史', 'Clear history'), 'trash-2', async () => {
    if (!await confirmAction(t('清空此实例的执行历史？', 'Clear history for this runtime?'))) return;
    await api('console/clear-history', { sessionId: id });
    model.historyVersion++;
    model.history = [];
    renderHistory(model);
  });
  clear.disabled = !id;
  model.nodes = { badge, editor, mode, execute, notebook, output, history };
  const snippets = [
    ['nvidia-smi', '!nvidia-smi'],
    ['CUDA', 'import torch\nprint(torch.__version__, torch.version.cuda)\nprint(torch.cuda.is_available())'],
    [t('内存', 'Memory'), '!free -h\n!df -h /content'],
    [t('进程', 'Processes'), '!ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -20'],
  ];
  updateOutput(model);
  renderHistory(model);
  if (id && !model.historyVersion) loadHistory(model);
  return box('stack wb-root',
    box('wb-target', target, id ? badge : null),
    box('wb-grid wb-console-grid',
      box('card stack wb-console',
        head(title(t('控制台', 'Console')), row(mode, interrupt, restart)),
        box('wb-snippets', snippets.map(([name, code]) => el('button', {
          type: 'button', onclick: () => fillEditor(model, code), title: code,
        }, name))),
        editor, head(notebook, execute),
        head(title(t('输出', 'Output')), tool(t('复制输出', 'Copy output'), 'copy', () => copy(output.innerText))),
        output, head(title(t('执行历史', 'History')), clear), history),
      fileBrowser(model)));
}

const identities = new Map();

function secretEditor(hf, entry) {
  const name = input(hf ? t('令牌名称', 'Token name') : t('显示名称', 'Display name'), entry?.name);
  const key = input('WANDB_API_KEY', entry?.key);
  const value = el('input', {
    type: 'password', autocomplete: 'new-password', spellcheck: false,
    placeholder: entry ? t('留空则不修改', 'Leave blank to keep existing value') :
      hf ? 'hf_…' : t('密钥值', 'Secret value'),
  });
  const inject = toggle(hf ? t('设为当前令牌', 'Set as active token') : t('自动注入', 'Auto-inject'),
    entry?.autoInject ?? (hf && !state.data.vault.some(row => row.category === 'huggingface' && row.autoInject)));
  const transfer = toggle('HF Transfer', !!entry?.hfTransfer);
  const subject = hf ? 'Hugging Face Token' : t('环境密钥', 'Environment secret');
  const body = box('stack wb-form', field(t('名称', 'Name'), name),
    hf ? null : field(t('环境变量', 'Variable name'), key), field(hf ? 'Token' : t('密钥值', 'Secret value'), value),
    inject, hf ? transfer : null);
  const dialog = drawer((entry ? t('编辑 ', 'Edit ') : t('添加 ', 'Add ')) + subject, body, t('保存', 'Save'), async () => {
    const variable = key.value.trim();
    if (!hf && !/^[A-Za-z_]\w*$/.test(variable)) throw Error(t('环境变量名无效', 'Invalid variable name'));
    if (!value.value && !entry) throw Error(t('密钥值不能为空', 'A secret value is required'));
    const category = hf ? 'huggingface' : variable === 'WANDB_API_KEY' ? 'wandb' : 'env';
    const data = {
      category, id: entry?.id, name: name.value.trim() || (hf ? 'Hugging Face' : variable),
      key: hf ? 'HF_TOKEN' : variable, autoInject: checked(inject), hfTransfer: hf && checked(transfer),
    };
    if (value.value) {
      data.value = value.value;
      identities.delete(entry?.id);
    }
    await mutate('vault/upsert', data);
    value.value = '';
  });
  dialog.addEventListener('close', () => { value.value = ''; }, { once: true });
}

function secretCard(entry) {
  const hf = entry.category === 'huggingface';
  const update = patch => mutate('vault/upsert', { id: entry.id, ...patch });
  const active = toggle(hf ? t('当前令牌', 'Active token') : t('自动注入', 'Auto-inject'),
    !!entry.autoInject, autoInject => update({ autoInject }));
  const remove = tool(t('删除密钥', 'Delete secret'), 'trash-2', async () => {
    if (!await confirmAction(t('删除密钥：', 'Delete secret: ') + entry.name + '?')) return;
    identities.delete(entry.id);
    await mutate('vault/delete', { id: entry.id });
  });
  const edit = tool(t('编辑密钥', 'Edit secret'), 'pencil', () => secretEditor(hf, entry));
  const verify = btn(t('验证', 'Verify'), 'shield-check', async () => {
    const identity = await api('vault/verify-hf', { id: entry.id });
    identities.set(entry.id, identity);
    await refresh();
    render();
    toast(t('已验证：', 'Verified: ') + identity.username);
  });
  const identity = identities.get(entry.id);
  const username = entry.verifiedIdentity || identity?.username;
  const orgs = identity?.username === username ? identity?.orgs : null;
  return box('card stack wb-secret',
    head(row(icon('key-round'), title(entry.name)), row(edit, remove)),
    box('wb-mask mono', el('span', {}, entry.key), el('span', {}, '••••••••')),
    hf ? head(username ? row(pill('@' + username, 'green'), orgs?.length ? note(orgs.join(' · ')) : null) :
      note(t('未验证', 'Not verified')), verify) : null,
    head(active, hf ? toggle('HF Transfer', !!entry.hfTransfer, hfTransfer => update({ hfTransfer })) : null));
}

function vaultView() {
  const sync = state.data.sessions.length > 0 && head(
    row(icon('key-round'), title(t('自动注入', 'Auto-inject')), pill(state.data.vault.filter(v => v.autoInject).length)),
    btn(t('同步到在线实例', 'Sync to active VMs'), 'refresh-cw', async () => {
      const { injectedSessions, keys } = await api('runtimes/inject-vault', {});
      if (injectedSessions) toast(t('已同步到 ' + injectedSessions + ' 个实例', 'VMs synced: ' + injectedSessions));
      else if (!keys.length && state.data.sessions.some(s => s.status === 'ready')) toast(t('没有可同步的密钥', 'No keys to sync'));
      else toast(t('没有就绪的实例', 'No VMs ready'));
    }, 'blue-btn'));
  function section(hf) {
    const items = state.data.vault.filter(entry => (entry.category === 'huggingface') === hf);
    return box('stack wb-group',
      head(title(hf ? 'Hugging Face' : t('环境密钥', 'Environment secrets')),
        btn(hf ? t('添加令牌', 'Add token') : t('添加密钥', 'Add secret'), 'plus', () => secretEditor(hf), hf ? 'primary' : '')),
      items.length ? box('wb-grid', items.map(secretCard)) :
        empty(hf ? 'shield-check' : 'key-round', hf ? t('暂无 Hugging Face 令牌', 'No Hugging Face tokens') :
          t('暂无环境密钥', 'No environment secrets')));
  }
  return box('stack wb-root wb-vault', sync, section(true), section(false));
}

export function renderWorkbench(tab) {
  switch (tab) {
    case 'jobs': return jobsView();
    case 'console': return consoleView();
    case 'vault': return vaultView();
    default: throw Error('Unknown workbench tab');
  }
}
