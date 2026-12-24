import {
  state, t, el, icon, btn, iconBtn, api, mutate, refresh, render, toast, field, toggle,
  drawer, drawerModeTabs, confirmAction, pill,
} from './ui.js';
import { specLabel, rate, normalizeSpecToken } from './forms.js';

const box = (cls, ...children) => el('div', { class: cls }, ...children);
const row = (...items) => box('row wb-row', ...items);
const head = (...items) => box('between wb-head', ...items);
const title = text => el('strong', { class: 'title' }, text);
const note = text => el('span', { class: 'small muted' }, text);
const option = (value, label) => el('option', { value }, label);
const input = (placeholder, value = '') => el('input', { placeholder, value, spellcheck: false });
const empty = (name, text) => box('wb-empty', icon(name, 16), el('span', {}, text));
const checked = label => label.querySelector('input').checked;
const account = id => state.data.accounts?.find(a => a.id === id);
const session = id => state.data.sessions?.find(s => s.id === id);
const userName = id => account(id)?.alias || account(id)?.email || id?.slice(0, 8);
const baseDir = () => state.workspace || state.data.downloadDir || '';
const join = (dir, leaf) => dir ? dir.replace(/\/+$/, '') + '/' + leaf : leaf;
export function sessionSpecLabel(s) {
  const acc = normalizeSpecToken(s?.accelerator);
  if (acc === 'A100') {
    const is80 = Number.isFinite(s?.hardware?.vramTotalMb) ? s.hardware.vramTotalMb >= 70 * 1024 : Boolean(s?.highMem);
    return specLabel(is80 ? 'A100_80G' : 'A100_40G');
  }
  return specLabel(acc);
}
const describe = s => [sessionSpecLabel(s), userName(s.accountId), s.name || s.endpoint || s.id].filter(Boolean).join(' · ');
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
  toast(t('已复制', 'Copied'), '', { dedupKey: 'copy' });
}

function duration(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  const n = Math.max(0, Math.round(seconds));
  const two = value => String(value).padStart(2, '0');
  const h = Math.floor(n / 3600), m = Math.floor(n / 60) % 60, s = n % 60;
  return h > 0 ? [h, m, s].map(two).join(':') : [m, s].map(two).join(':');
}

function fullDuration(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  const n = Math.max(0, Math.round(seconds));
  const two = value => String(value).padStart(2, '0');
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(two).join(':');
}

function compactPhaseDur(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return Math.max(0, Math.round(seconds)) + 's';
  return duration(seconds);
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

function shortRunTime(ts) {
  if (!Number.isFinite(ts)) return '–';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ==========================================================================
 * Structured train.log Cleaning, Classification & Root-Cause Engine
 * ========================================================================== */

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const TRACEBACK_HEAD_RE = /^\s*Traceback \(most recent call last\):/;
const CHAINED_TB_RE = /^\s*(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\s*$/;
const STACK_FRAME_RE = /^\s*File "[^"]+", line \d+/;
const EXCEPTION_LINE_RE = /^\s*(?:[A-Za-z_][\w.]*(?:Error|Exception|Fault)|KeyboardInterrupt|SystemExit)(?::|\s|$)/;
const FATAL_ERROR_RE = /\b(?:CUDA out of memory|OutOfMemoryError|CUDA error|NCCL error|CUBLAS_STATUS\w*|Segmentation fault|core dumped|ERR!)\b/i;
const EXIT_ERROR_RE = /\b(?:exit(?:ed)?(?:\s+with)?\s+code\s+[1-9]\d*|returncode\s*[=:]\s*[1-9]\d*)\b/i;
const LOG_ERROR_PREFIX_RE = /(?:^|\s)(?:\[ERROR\]|ERROR:|CRITICAL:|FATAL:)/;
const WARN_RE = /\b(?:WARNING|WARN|[A-Z][A-Za-z0-9_]*Warning)\b/;
const PROGRESS_RE = /\b\d{1,3}%\|[^|\r\n]*\||\[\d{1,3}:\d{2}(?::\d{2})?<[\d?:]+,\s*[\d.?]+\s*(?:it\/s|s\/it|ex\/s|samples\/s|B\/s|kB\/s|MB\/s|GB\/s)\]|\b\d{1,3}%\s+\|[\u2580-\u259f#=-]+\|/i;
const NOISE_RE = /^\s*(?:Requirement already satisfied:|Collecting \S+|Using cached \S+|Downloading \S+|Installing collected packages:|Successfully installed |Already up to date\.|Looking in indexes:|Obtaining \S+|Preparing metadata |Building wheel for |Created wheel for |Stored in directory:)/;
const METRIC_MILESTONE_RE = /\b(?:Saved checkpoint|Saving checkpoint|Saving model|Best model|Eval(?:uation)? results?)\b/i;
const METRIC_KV_RE = /\b(?:epoch|step|iter|global_step|loss|train_loss|val_loss|eval_loss|lr|learning_rate|perplexity|ppl|tok\/s|tokens\/s|TFLOPS)\b[\s=:/]+[-+]?\d/i;
const NORMAL_LOG_HEAD_RE = /^(?:\[\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}[T ]|\d{2}:\d{2}:\d{2}\b|(?:INFO|DEBUG|TRACE)\b|\[(?:INFO|DEBUG)\]|>>>|\$\s|\+\s)/;
const WRAPPER_EXC_RE = /\b(?:CalledProcessError|ChildFailedError|SubprocessError|SystemExit)\b/;

function stripAnsiAndBackspaces(raw) {
  const noAnsi = String(raw || '').replace(ANSI_RE, '');
  if (!noAnsi.includes('\x08')) return noAnsi;
  const out = [];
  for (let i = 0; i < noAnsi.length; i++) {
    const ch = noAnsi[i];
    if (ch === '\x08') {
      if (out.length > 0 && out[out.length - 1] !== '\n' && out[out.length - 1] !== '\r') {
        out.pop();
      }
    } else {
      out.push(ch);
    }
  }
  return out.join('');
}

function resolveCrText(rawLine) {
  const nonEmpty = String(rawLine || '').split('\r').filter(s => s.trim().length > 0);
  return {
    text: nonEmpty.length ? nonEmpty[nonEmpty.length - 1].replace(/\s+$/, '') : '',
    overwrites: Math.max(0, nonEmpty.length - 1),
  };
}

function nextNonEmptyIsChained(rawLines, fromIdx) {
  for (let j = fromIdx + 1; j <= Math.min(rawLines.length - 1, fromIdx + 2); j++) {
    const peek = resolveCrText(rawLines[j]).text;
    if (!peek.trim()) continue;
    return CHAINED_TB_RE.test(peek) || TRACEBACK_HEAD_RE.test(peek);
  }
  return false;
}

export function extractErrorHeadline(parsedLines, fallbackError = '') {
  const entries = Array.isArray(parsedLines)
    ? parsedLines.map((item, idx) => typeof item === 'string'
        ? { num: idx + 1, text: item.trim(), kind: 'error' }
        : item)
    : [];

  const candidates = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = entries[i];
    const trimmed = String(line?.text || '').trim();
    if (!trimmed) continue;
    if (TRACEBACK_HEAD_RE.test(trimmed) || CHAINED_TB_RE.test(trimmed) || STACK_FRAME_RE.test(line.text || '')) continue;
    if (/^[~^]+$/.test(trimmed)) continue;
    if (/^Training exited with code \d+$/i.test(trimmed)) continue;

    const isConcreteExc = EXCEPTION_LINE_RE.test(trimmed) || FATAL_ERROR_RE.test(trimmed) || /^\s*Killed\b/.test(trimmed);
    if (isConcreteExc || line.kind === 'error') {
      candidates.push({ num: line.num, text: trimmed, concrete: isConcreteExc, wrapper: WRAPPER_EXC_RE.test(trimmed) });
      if (candidates.length >= 12) break;
    }
  }

  let best = candidates.find(c => c.concrete && !c.wrapper)
    || candidates.find(c => c.concrete)
    || candidates.find(c => !c.wrapper)
    || candidates[0]
    || null;

  let text = best?.text || '';
  if (!text && fallbackError) {
    const fb = stripAnsiAndBackspaces(fallbackError).trim();
    const m = /^Training exited with code (\d+)$/i.exec(fb);
    if (m) {
      const tailInfo = [...entries].reverse().find(l => l.text && l.text.trim() && l.kind !== 'noise' && l.kind !== 'progress');
      text = tailInfo ? tailInfo.text.trim() : `Exit code ${m[1]}`;
    } else {
      text = fb;
    }
  }
  return text.length > 180 ? text.slice(0, 177) + '…' : text;
}

export function parseStructuredLog(rawText, jobError = '') {
  const cleaned = stripAnsiAndBackspaces(rawText);
  if (!cleaned && !jobError) {
    return {
      lines: [], compactItems: [], issueItems: [],
      errorLineCount: 0, warnLineCount: 0, errorBlockCount: 0, issueCount: 0,
      headline: '', primaryErrorLine: null,
    };
  }

  const rawLines = cleaned ? cleaned.split('\n') : [];
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const lines = [];
  let tbState = 'none';
  let excTailCount = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const { text, overwrites } = resolveCrText(rawLines[i]);
    const trimmed = text.trim();
    let kind = 'info';

    if (TRACEBACK_HEAD_RE.test(text) || CHAINED_TB_RE.test(text)) {
      tbState = 'frames';
      excTailCount = 0;
      kind = 'error';
    } else if (tbState === 'frames') {
      if (!trimmed) {
        if (nextNonEmptyIsChained(rawLines, i)) kind = 'error';
        else tbState = 'none';
      } else if (/^\s+\S/.test(text)) {
        kind = 'error';
      } else if (EXCEPTION_LINE_RE.test(trimmed) || FATAL_ERROR_RE.test(trimmed)) {
        kind = 'error';
        tbState = 'exc_tail';
        excTailCount = 0;
      } else {
        tbState = 'none';
      }
    } else if (tbState === 'exc_tail') {
      if (!trimmed) {
        if (nextNonEmptyIsChained(rawLines, i)) {
          kind = 'error';
          tbState = 'frames';
        } else {
          tbState = 'none';
        }
      } else if (EXCEPTION_LINE_RE.test(trimmed) || FATAL_ERROR_RE.test(trimmed)) {
        kind = 'error';
        excTailCount = 0;
      } else if (
        excTailCount < 4 &&
        !WARN_RE.test(text) && !PROGRESS_RE.test(text) && !NOISE_RE.test(text) &&
        !METRIC_MILESTONE_RE.test(text) && !METRIC_KV_RE.test(text) &&
        !NORMAL_LOG_HEAD_RE.test(trimmed)
      ) {
        kind = 'error';
        excTailCount++;
      } else {
        tbState = 'none';
      }
    }

    if (kind === 'info' && trimmed) {
      if (STACK_FRAME_RE.test(text) || EXCEPTION_LINE_RE.test(trimmed) || FATAL_ERROR_RE.test(trimmed) ||
          /^\s*Killed\b/.test(text) || EXIT_ERROR_RE.test(trimmed) || LOG_ERROR_PREFIX_RE.test(text)) {
        kind = 'error';
        if (EXCEPTION_LINE_RE.test(trimmed)) {
          tbState = 'exc_tail';
          excTailCount = 0;
        }
      } else if (WARN_RE.test(text)) {
        kind = 'warn';
      } else if (PROGRESS_RE.test(text)) {
        kind = 'progress';
      } else if (NOISE_RE.test(text)) {
        kind = 'noise';
      } else if (METRIC_MILESTONE_RE.test(text) || METRIC_KV_RE.test(text)) {
        kind = 'metric';
      }
    }

    lines.push({ num: i + 1, text, kind, overwrites });
  }

  let errorLineCount = 0, warnLineCount = 0, errorBlockCount = 0, issueCount = 0;
  let prevError = false, prevIssue = false;
  for (const l of lines) {
    const isErr = l.kind === 'error';
    const isIss = isErr || l.kind === 'warn';
    if (isErr) {
      errorLineCount++;
      if (!prevError) errorBlockCount++;
    } else if (l.kind === 'warn') {
      warnLineCount++;
    }
    if (isIss && !prevIssue) issueCount++;
    prevError = isErr;
    prevIssue = isIss;
  }

  // Build compact items: collapse consecutive progress lines to latest + fold >= 5 consecutive noise lines
  const compactItems = [];
  const foldAnchors = new Map();
  let idx = 0;
  let prevBlank = false;
  while (idx < lines.length) {
    const cur = lines[idx];
    if (cur.kind === 'progress') {
      let end = idx;
      let totalUpdates = cur.overwrites || 0;
      while (end + 1 < lines.length && lines[end + 1].kind === 'progress') {
        end++;
        totalUpdates += 1 + (lines[end].overwrites || 0);
      }
      const kept = lines[end];
      compactItems.push({ type: 'line', line: kept, repeatCount: totalUpdates });
      prevBlank = false;
      idx = end + 1;
      continue;
    }
    if (cur.kind === 'noise') {
      let end = idx;
      while (end + 1 < lines.length && lines[end + 1].kind === 'noise') end++;
      const count = end - idx + 1;
      if (count >= 5) {
        // Key by end-line content anchor rather than cur.num so 32KB sliding-window head trims never collapse an open fold
        const endSig = lines[end].text.trim().slice(0, 64);
        const occ = (foldAnchors.get(endSig) || 0) + 1;
        foldAnchors.set(endSig, occ);
        compactItems.push({
          type: 'fold',
          foldId: `noise:${occ}:${endSig}`,
          count,
          lines: lines.slice(idx, end + 1),
        });
      } else {
        for (let k = idx; k <= end; k++) {
          compactItems.push({ type: 'line', line: lines[k], repeatCount: lines[k].overwrites || 0 });
        }
      }
      prevBlank = false;
      idx = end + 1;
      continue;
    }
    if (!cur.text.trim()) {
      if (!prevBlank) {
        compactItems.push({ type: 'line', line: cur, repeatCount: 0 });
        prevBlank = true;
      }
      idx++;
      continue;
    }
    prevBlank = false;
    compactItems.push({ type: 'line', line: cur, repeatCount: cur.overwrites || 0 });
    idx++;
  }

  // Build issue-only items (error/warn lines + +-1 line context)
  const keepIdx = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind === 'error' || lines[i].kind === 'warn') {
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < lines.length) keepIdx.add(i + 1);
    }
  }
  const sortedKeep = [...keepIdx].sort((a, b) => a - b);
  const issueItems = [];
  let lastKept = -1;
  for (const k of sortedKeep) {
    if (lastKept !== -1 && k - lastKept > 1) {
      issueItems.push({ type: 'gap', skipped: k - lastKept - 1 });
    }
    issueItems.push({ type: 'line', line: lines[k], repeatCount: lines[k].overwrites || 0 });
    lastKept = k;
  }

  const headline = extractErrorHeadline(lines, jobError);
  let primaryErrorLine = null;
  if (headline) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].text.trim() === headline || (lines[i].kind === 'error' && lines[i].text.includes(headline.slice(0, 32)))) {
        primaryErrorLine = lines[i].num;
        break;
      }
    }
  }
  if (!primaryErrorLine) {
    const lastErr = [...lines].reverse().find(l => l.kind === 'error');
    if (lastErr) primaryErrorLine = lastErr.num;
  }

  return {
    lines,
    compactItems,
    issueItems,
    errorLineCount,
    warnLineCount,
    errorBlockCount,
    issueCount,
    headline,
    primaryErrorLine,
  };
}

/* ==========================================================================
 * Training Job Submission Drawer (openTraining)
 * ========================================================================== */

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
  function resetWith(items = []) {
    pairs.clear();
    list.replaceChildren();
    for (const item of items) if (item?.localPath && item?.remotePath) add(item, false);
  }
  resetWith(initial);
  return {
    node: box('wb-transfer',
      head(el('strong', {}, upload ? t('上传文件 / 目录', 'Upload files / folders') :
        t('回传训练产物', 'Download artifacts')), btn(t('添加', 'Add'), 'plus', () => add(), 'ghost')), list),
    resetWith,
    read: () => Array.from(pairs.values(), ({ local, remote }) => {
      const localPath = local.value.trim(), remotePath = remote.value.trim();
      if (!localPath || !remotePath) throw Error(t('请填写本地与云端路径', 'Both local and remote paths are required'));
      return { localPath, remotePath };
    }),
  };
}

function sessionMatchesPresetSpec(s, specToken) {
  if (!specToken || !s) return true;
  const sAcc = normalizeSpecToken(s.accelerator);
  const want = normalizeSpecToken(specToken);
  if (want === 'A100_80G') {
    return sAcc === 'A100' &&
      (Number.isFinite(s.hardware?.vramTotalMb) ? s.hardware.vramTotalMb >= 70 * 1024 : Boolean(s.highMem));
  }
  if (want === 'A100_40G') {
    return sAcc === 'A100' &&
      !(Number.isFinite(s.hardware?.vramTotalMb) ? s.hardware.vramTotalMb >= 70 * 1024 : Boolean(s.highMem));
  }
  return sAcc === want;
}

export function openTraining(preset) {
  const isJobObj = Boolean(preset && typeof preset === 'object' && ('status' in preset || 'spec' in preset));
  const presetJob = isJobObj ? preset : (preset?.lastRun || null);
  const spec = presetJob?.spec || {};

  const modeBar = drawerModeTabs('job', [
    { id: 'allocate', label: t('分配算力实例', 'Allocate VM'), iconName: 'zap', onSelect: () => state.openCreate?.(preset?.accelerator) },
    { id: 'job', label: t('提交后台任务', 'Submit job'), iconName: 'play' },
  ]);

  const readySessions = (state.data.sessions || []).filter(s => s.status === 'ready');
  const activeAcct = (state.data.accounts || []).find(a => a.isActive);
  const isSessionBusyNow = sid => Boolean((state.data.jobs || []).some(j => j.sessionId === sid && !finished(j)));
  const requestedSid = preset?.sessionId || presetJob?.sessionId || '';
  const onActiveAcct = s => !activeAcct || s.accountId === activeAcct.id;
  const defaultIdle = preset?.accelerator
    ? (readySessions.find(s => onActiveAcct(s) && !isSessionBusyNow(s.id) && sessionMatchesPresetSpec(s, preset.accelerator))?.id || '')
    : (readySessions.find(s => onActiveAcct(s) && !isSessionBusyNow(s.id))?.id || '');
  const preferredSessionId = (requestedSid && readySessions.some(s => s.id === requestedSid))
    ? requestedSid
    : defaultIdle;

  const target = el('select', {},
    readySessions.map(s => option(
      s.id,
      (isSessionBusyNow(s.id)
        ? t('● 在线实例 (当前运行中)：', '● Live VM (busy): ')
        : t('⚡ 复用在线实例：', '⚡ Reuse live VM: ')) + describe(s),
    )),
    option('', t('🔍 自动抢占新实例（并发 + 兜底）', '🔍 Acquire new runtime')));
  target.value = preferredSessionId;

  const allocation = state.allocationFields('job', preset?.accelerator);
  const allocationBox = el('fieldset', { class: 'wb-allocation' }, allocation.node);

  const name = input(t('可选，默认取脚本名', 'Optional job name'), isJobObj && presetJob?.name ? presetJob.name : '');
  const uploads = transfers(true, spec.uploadPaths || []);
  const downloads = transfers(false, spec.downloadPaths || (isJobObj ? presetJob?.downloadPaths : []) || []);
  const useScript = Boolean(spec.scriptPath && !spec.command);
  const mode = el('select', { class: 'wb-entry-mode' },
    option('command', t('Shell 命令', 'Shell command')),
    option('script', t('本地 Python 脚本', 'Local .py script')));
  mode.value = useScript ? 'script' : 'command';

  const script = input(join(baseDir(), 'train.py'), isJobObj ? (spec.scriptPath || '') : '');
  const command = el('textarea', { rows: 3, spellcheck: false, class: 'mono', placeholder: 'python3 -u /content/train.py --epochs 10' });
  command.value = isJobObj ? (spec.command || '') : '';
  const syncMode = () => { script.hidden = mode.value !== 'script'; command.hidden = !script.hidden; };
  mode.onchange = syncMode;
  syncMode();

  const packages = input('torch, transformers, accelerate', isJobObj ? (spec.packages || []).join(', ') : '');
  const requirements = input(join(baseDir(), 'requirements.txt'), isJobObj ? (spec.requirementsPath || '') : '');
  const estimate = el('input', { type: 'number', min: 1, placeholder: '60', value: isJobObj ? (presetJob?.estimatedMinutes || '') : '' });
  const initTargetSess = target.value ? session(target.value) : null;
  const initPinned = Boolean(initTargetSess?.pinKeepAlive && (!(Number(initTargetSess.pinUntil) > 0) || Date.now() < Number(initTargetSess.pinUntil)));
  let pinKeep;
  const autoStop = toggle(
    t('执行成功 (exit 0) 后自动释放实例', 'Auto-release VM on clean exit (0)'),
    presetJob?.autoStop ?? !initPinned,
    val => {
      if (val && pinKeep) pinKeep.querySelector('input').checked = false;
    },
  );
  pinKeep = toggle(
    t('跑完后锁定持续保活（豁免 1h 闲置自动销毁）', 'Pin keepalive after run (exempt from 1h idle stop)'),
    initPinned,
    val => {
      if (val) autoStop.querySelector('input').checked = false;
    },
  );
  const onFailure = toggle(
    t('非 0 退出时仍尝试回传已生成产物', 'Pull partial artifacts on non-zero exit'),
    presetJob?.downloadOnFailure ?? false,
    () => {},
  );

  const hasSyncPreset = Boolean(
    isJobObj && (
      spec.packages?.length || spec.requirementsPath ||
      spec.uploadPaths?.length || spec.downloadPaths?.length || presetJob?.downloadPaths?.length
    )
  );
  const syncDetails = el('details', { class: 'wb-sync-details', ...(hasSyncPreset ? { open: true } : {}) },
    el('summary', {}, t('依赖安装与文件同步（可选）', 'Packages & file sync (optional)')),
    box('stack',
      box('fields',
        field(t('依赖包 (uv / pip)', 'Packages (uv / pip)'), packages),
        field('requirements.txt', requirements)),
      uploads.node,
      downloads.node,
      box('fields',
        field(t('预计时长（分钟）', 'Est. minutes'), estimate),
        box('row', onFailure))));

  const findLastRunForTarget = () => {
    const sid = target.value;
    if (!sid) return presetJob;
    return [...(state.data.jobs || [])].reverse().find(j => j.sessionId === sid) || presetJob;
  };

  const loadPrevBtn = btn(t('载入上轮命令', 'Load last command'), 'rotate-ccw', () => {
    const prev = findLastRunForTarget();
    if (!prev) return;
    const pSpec = prev.spec || {};
    if (pSpec.scriptPath && !pSpec.command) {
      mode.value = 'script';
      script.value = pSpec.scriptPath;
    } else if (pSpec.command) {
      mode.value = 'command';
      command.value = pSpec.command;
    } else {
      command.focus();
      toast(t('上轮记录未保存命令文本，请直接输入新命令', 'Previous record did not store command text'), 'amber');
      return;
    }
    syncMode();
    if (!name.value.trim() && prev.name) name.value = prev.name;
    if (!packages.value.trim() && pSpec.packages?.length) packages.value = pSpec.packages.join(', ');
    if (!requirements.value.trim() && pSpec.requirementsPath) requirements.value = pSpec.requirementsPath;
    if (pSpec.uploadPaths?.length) uploads.resetWith(pSpec.uploadPaths);
    if (pSpec.downloadPaths?.length || prev.downloadPaths?.length) {
      downloads.resetWith(pSpec.downloadPaths || prev.downloadPaths);
    }
    if (pSpec.packages?.length || pSpec.requirementsPath || pSpec.uploadPaths?.length || pSpec.downloadPaths?.length) {
      syncDetails.open = true;
    }
    toast(t('已载入上轮命令配置', 'Loaded previous run command'));
  }, 'ghost wb-load-prev');

  const syncTarget = () => {
    allocationBox.hidden = allocationBox.disabled = !!target.value;
    loadPrevBtn.hidden = !findLastRunForTarget();
  };
  target.onchange = syncTarget;
  syncTarget();

  const entryHeader = box('between wb-entry-head',
    el('span', { class: 'wb-field-title' }, t('执行入口', 'Command / script')),
    row(loadPrevBtn, mode));

  const form = box('stack wb-form',
    modeBar,
    box('fields',
      field(t('目标算力实例', 'Target runtime'), target),
      field(t('任务名称', 'Job name'), name)),
    allocationBox,
    box('wb-entry-group stack', entryHeader, command, script),
    syncDetails,
    autoStop,
    pinKeep);

  drawer(t('提交后台训练任务', 'Submit training job'),
    form, t('提交运行', 'Run job'), async () => {
      const entry = mode.value === 'script' ? script.value.trim() : command.value.trim();
      if (!entry) throw Error(t('请填写执行命令或脚本路径', 'Provide a command or script path'));
      if (!estimate.checkValidity()) throw Error(t('预计时长必须是正整数', 'Estimated minutes must be a positive integer'));
      if (target.value) {
        if (!session(target.value)) throw Error(t('实例已离线，请重新选择', 'Runtime no longer online'));
        if (isSessionBusyNow(target.value)) {
          throw Error(t('该实例当前已有运行中任务，请先等待完成或中断当前命令', 'Runtime already has an active command running'));
        }
      }
      const prev = findLastRunForTarget();
      const prevSpec = prev?.spec || spec;
      const job = {
        ...(target.value ? { sessionId: target.value } : { ...allocation.read(), reuse: false }),
        name: name.value.trim() || undefined,
        [mode.value === 'script' ? 'scriptPath' : 'command']: entry,
        ...(prevSpec.args?.length && mode.value === 'script' && entry === prevSpec.scriptPath ? { args: prevSpec.args } : {}),
        ...(prevSpec.cwd ? { cwd: prevSpec.cwd } : {}),
        requirementsPath: requirements.value.trim() || undefined,
        packages: packages.value.split(/[,\s，]+/).filter(Boolean),
        estimatedMinutes: estimate.value ? Number(estimate.value) : undefined,
        uploadPaths: uploads.read(),
        downloadPaths: downloads.read(),
        autoStop: checked(autoStop),
        ...(checked(pinKeep) ? { pinKeepAlive: true } : {}),
        stopOnFailure: false,
        downloadOnFailure: checked(onFailure),
      };
      if (job.sessionId) {
        if (!session(job.sessionId)) throw Error(t('实例已离线，请重新选择', 'Runtime no longer online'));
      } else {
        if (!state.data.accounts.some(a => !a.frozen && (a.isActive || job.multiAccountRace))) {
          throw Error(t('请先连接并选择可用账号', 'Select an available account first'));
        }
        if (!await confirmAction(t('提交任务并按队列申请计费实例：', 'Submit job and allocate billed compute: ') +
          job.specs.map(specLabel).join(' → ') + '?')) return false;
      }
      await mutate('jobs/submit', job);
      if (state.tab !== 'jobs') state.navigate?.('jobs');
      toast(t('任务已启动', 'Job started'));
    });
}

/* ==========================================================================
 * Loss Chart, Phase Track, Structured Log Viewer & Workflow Cards
 * ========================================================================== */

function svg(name, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function lossChart(history) {
  const points = (history || []).filter(p => Number.isFinite(p.loss));
  if (!points.length) return null;
  const values = points.flatMap(p => [p.loss, p.valLoss]).filter(Number.isFinite);
  const low = Math.min(...values), high = Math.max(...values);
  const x = i => points.length > 1 ? 5 + (i / (points.length - 1)) * 390 : 200;
  const plot = svg('svg', { viewBox: '0 0 400 78', preserveAspectRatio: 'none', role: 'img',
    'aria-label': t('训练损失曲线', 'Training loss curve'), tabindex: 0 });
  for (const line of [10, 40, 70]) {
    plot.append(svg('line', { x1: 0, x2: 400, y1: line, y2: line, stroke: 'var(--cb-line)', 'stroke-dasharray': '4 4' }));
  }
  const yMapped = n => high === low ? 40 : 70 - (n - low) / (high - low) * 60;
  function series(key, color) {
    const coords = points.map((p, i) => Number.isFinite(p[key]) ? [x(i), yMapped(p[key])] : null).filter(Boolean);
    if (!coords.length) return;
    plot.append(svg('polyline', { points: coords.join(' '), fill: 'none', stroke: color, 'stroke-width': 2,
      'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }),
    svg('circle', { cx: coords.at(-1)[0], cy: coords.at(-1)[1], r: 0.2,
      fill: color, stroke: color, 'stroke-width': 5, 'vector-effect': 'non-scaling-stroke' }));
  }
  series('loss', 'var(--cb-blue)');
  series('valLoss', 'var(--cb-green-dot)');
  const guide = svg('line', { y1: 1, y2: 77, stroke: 'var(--cb-muted)', 'stroke-dasharray': '3 3', opacity: 0 });
  const dot = svg('circle', { r: 0.2, fill: 'var(--cb-blue)', stroke: 'var(--cb-blue)', opacity: 0,
    'stroke-width': 7, 'vector-effect': 'non-scaling-stroke' });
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
    dot.setAttribute('cy', yMapped(p.loss));
    guide.setAttribute('opacity', '1');
    dot.setAttribute('opacity', '1');
  }
  function reset() {
    guide.setAttribute('opacity', '0');
    dot.setAttribute('opacity', '0');
    detail.textContent = t('最低 ', 'Min ') + digits(min) + ' · ' + t('最新 ', 'Last ') + digits(points.at(-1).loss);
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
  return box('chart-box wb-chart', head(row(el('span', { class: 'wb-train' }, 'Loss'),
    points.some(p => p.valLoss != null) ? el('span', { class: 'wb-val' }, 'Val') : null), detail),
    plot);
}

const logViewStates = new Map();
const pendingViewportMounts = new Set();
const pendingDropdownMounts = new Map();
const dropdownScrollTops = new Map();
const selectedRuns = new Map();
const seenRunCounts = new Map();
const expandedArchives = new Set();
let openDropdownGroupKey = null;
let dropdownListenersBound = false;

function closeOpenDropdownDom() {
  if (!openDropdownGroupKey) return;
  openDropdownGroupKey = null;
  if (typeof document === 'undefined') return;
  for (const wrap of document.querySelectorAll?.('.run-selector-wrap.open') || []) {
    wrap.classList.remove('open');
    const trig = wrap.querySelector?.('.run-trigger');
    if (trig) trig.setAttribute('aria-expanded', 'false');
    wrap.querySelector?.('.run-dropdown')?.remove();
    wrap.closest?.('.has-open-dd')?.classList.remove('has-open-dd');
  }
}

function ensureDropdownListeners() {
  if (dropdownListenersBound || typeof document === 'undefined') return;
  dropdownListenersBound = true;
  document.addEventListener('pointerdown', e => {
    if (!openDropdownGroupKey) return;
    const hitWrap = e.target?.closest?.('.run-selector-wrap');
    if (hitWrap && hitWrap.dataset?.groupKey === openDropdownGroupKey) return;
    closeOpenDropdownDom();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && openDropdownGroupKey) {
      closeOpenDropdownDom();
    }
  });
}

const trainOkPullFailed = job =>
  job?.status === 'failed' && job?.exitCode === 0 && Boolean(job?.downloadError);

export function flushWorkbenchMount() {
  for (const [gKey, listEl] of pendingDropdownMounts) {
    if (listEl && listEl.isConnected && dropdownScrollTops.has(gKey)) {
      listEl.scrollTop = dropdownScrollTops.get(gKey) || 0;
    }
  }
  pendingDropdownMounts.clear();

  for (const vs of pendingViewportMounts) {
    const vp = vs.viewportEl;
    if (vp && vp.isConnected) {
      if (vs.pendingJumpLine != null) {
        let targetRow = vp.querySelector(`[data-line="${vs.pendingJumpLine}"]`);
        if (!targetRow && vs.highlightedText) {
          targetRow = [...(vp.children || [])].find(r => r.dataset?.lineText === vs.highlightedText) || null;
        }
        vs.pendingJumpLine = null;
        if (targetRow) {
          const rowOffset = Number(targetRow.offsetTop) || 0;
          const vpOffset = Number(vp.offsetTop) || 0;
          const vpH = Number(vp.clientHeight) || 0;
          const rowH = Number(targetRow.clientHeight) || 18;
          const relTop = targetRow.offsetParent === vp ? rowOffset : Math.max(0, rowOffset - vpOffset);
          vp.scrollTop = Math.max(0, Math.round(relTop - Math.max(0, (vpH - rowH) / 2)));
          vs.scrollTop = vp.scrollTop;
        }
      } else if (vs.pinnedBottom) {
        vp.scrollTop = vp.scrollHeight || 0;
        vs.scrollTop = vp.scrollTop;
      } else {
        vp.scrollTop = vs.scrollTop || 0;
      }
    }
    vs.restoringScroll = false;
  }
  pendingViewportMounts.clear();
}

function getLogViewState(job, isLive) {
  let st = logViewStates.get(job.id);
  if (!st) {
    const autoOpen = Boolean(isLive && (!finished(job) || job.status === 'failed') && (job.logTail || job.error));
    st = {
      open: autoOpen,
      filter: 'compact',
      wrap: true,
      pinnedBottom: true,
      scrollTop: 0,
      pendingJumpLine: null,
      highlightedLine: null,
      highlightedText: '',
      expandedFolds: new Set(),
      viewportEl: null,
      contentSig: '',
      restoringScroll: false,
    };
    logViewStates.set(job.id, st);
  }
  return st;
}

function jumpToJobError(job, isLive, parsed) {
  const viewState = getLogViewState(job, isLive);
  viewState.open = true;
  if (parsed.issueCount > 0) viewState.filter = 'issues';
  const targetNum = parsed.primaryErrorLine || (parsed.lines.at(-1)?.num ?? null);
  const targetObj = targetNum ? parsed.lines.find(l => l.num === targetNum) : null;
  viewState.highlightedLine = targetNum;
  viewState.highlightedText = targetObj?.text || '';
  viewState.pendingJumpLine = targetNum;
  viewState.pinnedBottom = !targetNum;
  render();
}

function renderExitBanner(job, isLive, parsed) {
  const jobPullAbort = trainOkPullFailed(job);
  const showExitStrip = job.status === 'failed' && Boolean(parsed.headline || job.error || job.downloadError);
  if (!showExitStrip) return null;
  const exitLabel = jobPullAbort
    ? t('产物同步中断', 'Sync interrupted')
    : (job.exitCode != null ? `Exit ${job.exitCode}` : t('异常退出', 'Exited'));
  const exitHeadline = jobPullAbort
    ? (job.downloadError || parsed.headline)
    : (parsed.headline || job.error || '');

  return el('button', {
    type: 'button',
    class: 'exit-banner wb-exit-strip' + (jobPullAbort ? ' is-soft' : ''),
    title: t('点击展开日志并在容器内部定位到异常位置', 'Click to expand log and locate error'),
    onclick: () => jumpToJobError(job, isLive, parsed),
  },
    icon('circle-alert', 14),
    el('span', { class: 'exit-code-tag wb-exit-code mono' }, exitLabel),
    el('span', { class: 'exit-msg wb-exit-msg mono' }, exitHeadline),
    el('span', { class: 'wb-exit-jump' }, t('定位', 'Locate'), icon('chevron-down', 12)));
}

function structuredLogViewer(job, isLive, preParsed = null) {
  const raw = job.logTail || '';
  const parsed = preParsed || parseStructuredLog(raw, job.error || job.connectionError || '');
  const viewState = getLogViewState(job, isLive);

  // Keep highlightedLine synchronized if 32KB sliding window shifted line numbers
  if (viewState.highlightedText) {
    const currentLine = parsed.lines.find(l => l.num === viewState.highlightedLine && l.text === viewState.highlightedText)
      || [...parsed.lines].reverse().find(l => l.text === viewState.highlightedText);
    viewState.highlightedLine = currentLine ? currentLine.num : null;
  }

  if (viewState.filter === 'issues' && parsed.issueCount === 0) viewState.filter = 'compact';

  const activeItems = viewState.filter === 'full'
    ? parsed.lines.map(line => ({ type: 'line', line, repeatCount: line.overwrites || 0 }))
    : viewState.filter === 'issues'
      ? parsed.issueItems
      : parsed.compactItems;

  const plainCopyText = () => {
    const out = [];
    for (const item of activeItems) {
      if (item.type === 'line') out.push(item.line.text);
      else if (item.type === 'fold' && viewState.expandedFolds.has(item.foldId)) {
        for (const l of item.lines) out.push(l.text);
      }
    }
    return out.length ? out.join('\n') : (raw || job.error || '');
  };

  let viewport = null;
  if (viewState.open) {
    if (!viewState.viewportEl) {
      const vp = box('wb-log-viewport mono');
      vp.onscroll = () => {
        if (!vp.isConnected || viewState.restoringScroll) return;
        const atBottom = vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 10;
        viewState.pinnedBottom = atBottom;
        viewState.scrollTop = vp.scrollTop;
      };
      viewState.viewportEl = vp;
      viewState.contentSig = '';
    }
    viewport = viewState.viewportEl;
    viewState.restoringScroll = true;
    viewport.className = 'wb-log-viewport mono ' + (viewState.wrap ? 'is-wrap' : 'is-nowrap');

    const foldsSig = [...viewState.expandedFolds].sort().join('\x1f');
    const nextSig = [
      state.lang, finished(job) ? '1' : '0', viewState.filter, viewState.wrap ? 'w' : 'n',
      foldsSig, viewState.highlightedLine ?? '', raw.length,
      raw.slice(0, 64), raw.slice(-128), job.error || '',
    ].join('\x1e');

    if (viewState.contentSig !== nextSig) {
      viewState.contentSig = nextSig;
      const rows = [];
      for (const item of activeItems) {
        if (item.type === 'gap') {
          rows.push(box('wb-log-gap', `⋯ ${t(`省略 ${item.skipped} 行正常输出`, `${item.skipped} normal lines omitted`)} ⋯`));
          continue;
        }
        if (item.type === 'fold') {
          const foldOpen = viewState.expandedFolds.has(item.foldId);
          rows.push(el('button', {
            type: 'button',
            class: 'wb-log-fold',
            onclick: () => {
              if (foldOpen) viewState.expandedFolds.delete(item.foldId);
              else viewState.expandedFolds.add(item.foldId);
              render();
            },
          },
            icon(foldOpen ? 'chevron-down' : 'chevron-right', 12),
            foldOpen
              ? t(`收起 ${item.count} 行依赖安装日志`, `Hide ${item.count} package install lines`)
              : t(`已折叠 ${item.count} 行依赖安装日志`, `Collapsed ${item.count} package install lines`)));
          if (foldOpen) {
            for (const l of item.lines) {
              rows.push(renderLogRow(l, l.overwrites || 0, viewState));
            }
          }
          continue;
        }
        rows.push(renderLogRow(item.line, item.repeatCount, viewState));
      }
      viewport.replaceChildren(
        ...(rows.length
          ? rows
          : [box('wb-log-empty muted', !finished(job) ? t('等待进程输出…', 'Waiting for output…') : t('无日志输出', 'No log output'))]),
      );
    }
    pendingViewportMounts.add(viewState);
  }

  const filterPill = (id, label, isAlert = false) => el('button', {
    type: 'button',
    class: 'wb-log-pill' + (viewState.filter === id ? ' active' : '') + (isAlert && viewState.filter !== id ? ' is-alert' : ''),
    onclick: () => {
      viewState.filter = id;
      viewState.highlightedLine = null;
      viewState.highlightedText = '';
      viewState.pinnedBottom = id !== 'issues';
      render();
    },
  }, label);

  const toolbar = box('wb-log-bar between',
    el('button', {
      type: 'button',
      class: 'wb-log-toggle row',
      'aria-expanded': String(viewState.open),
      onclick: () => {
        viewState.open = !viewState.open;
        render();
      },
    },
      icon(viewState.open ? 'chevron-down' : 'chevron-right', 13),
      el('span', { class: 'mono wb-log-title' }, 'train.log'),
      el('span', { class: 'wb-log-count' }, parsed.lines.length + t(' 行', ' lines')),
      parsed.errorBlockCount > 0 && el('span', { class: 'wb-log-err-badge' },
        parsed.errorBlockCount + t(' 处异常', parsed.errorBlockCount > 1 ? ' errors' : ' error'))),
    viewState.open && row(
      box('wb-log-tabs',
        filterPill('compact', t('精简', 'Compact')),
        parsed.issueCount > 0 && filterPill('issues', `${t('异常', 'Issues')} (${parsed.issueCount})`, true),
        filterPill('full', t('全量', 'Full'))),
      box('wb-log-tools',
        el('button', {
          type: 'button',
          class: 'wb-log-mini' + (viewState.wrap ? ' active' : ''),
          title: t('切换自动换行', 'Toggle line wrap'),
          onclick: () => { viewState.wrap = !viewState.wrap; render(); },
        }, t('换行', 'Wrap')),
        el('button', {
          type: 'button',
          class: 'wb-log-mini',
          title: t('跳至最新底部输出', 'Jump to bottom'),
          onclick: () => {
            viewState.pinnedBottom = true;
            viewState.highlightedLine = null;
            viewState.highlightedText = '';
            if (viewport) {
              viewState.restoringScroll = true;
              viewport.scrollTop = viewport.scrollHeight;
              viewState.scrollTop = viewport.scrollTop;
              viewState.restoringScroll = false;
            }
          },
        }, icon('arrow-down', 12)),
        el('button', {
          type: 'button',
          class: 'wb-log-mini',
          title: t('复制当前日志（不含行号）', 'Copy clean log without line numbers'),
          onclick: () => copy(plainCopyText()),
        }, icon('copy', 12)))));

  return box('log-card wb-log-viewer' + (viewState.open ? ' open' : ''), toolbar, viewport);
}

function renderLogRow(line, repeatCount, viewState) {
  const focused = viewState.highlightedLine === line.num;
  return el('div', {
    class: `wb-log-row wb-line-${line.kind}${focused ? ' is-focused' : ''}`,
    dataset: { line: String(line.num), lineText: line.text },
  },
    el('span', { class: 'wb-ln', 'aria-hidden': 'true' }, String(line.num)),
    el('span', { class: 'wb-lt' }, line.text),
    repeatCount > 0 && el('span', { class: 'wb-log-repeat', 'aria-hidden': 'true',
      title: t(`原地刷新覆写 ${repeatCount} 次`, `In-place refreshed ${repeatCount} times`) }, `(↻${repeatCount})`));
}

export function splitGpuTitle(rawName, accelerator, vramTotalMb, highMem = false) {
  const DEFAULT_VRAM = {
    H100: '80 GB', A100_80G: '80 GB', G4: '96 GB', A100_40G: '40 GB',
    V6E1: '32 GB', L4: '24 GB', T4: '16 GB', V5E1: '16 GB', CPU: '',
  };
  const hasAccInput = accelerator != null && String(accelerator).trim() !== '';
  const normAcc = hasAccInput ? normalizeSpecToken(accelerator) : '';
  const trailingMatch = /^(.*?)\s*·\s*(\d+\s*GB)\s*$/i.exec(String(rawName || '').trim());
  let base = trailingMatch ? trailingMatch[1].trim() : String(rawName || '').trim();

  if (!base && normAcc === 'CPU') {
    const badge = highMem ? 'High-RAM' : 'x86_64';
    const fullTitle = 'Colab CPU VM · ' + badge;
    return {
      primary: 'Colab CPU VM',
      shortName: 'Colab CPU VM',
      vram: badge,
      vramBadge: badge,
      edition: highMem ? 'x86_64' : '',
      fullTitle,
    };
  }

  let vram = Number.isFinite(vramTotalMb) && vramTotalMb > 0
    ? Math.round(vramTotalMb / 1024) + ' GB'
    : (trailingMatch ? trailingMatch[2].replace(/\s+/g, ' ').toUpperCase() : '');

  if (!vram && base) {
    const emb = /(?:^|[\s-])(\d+)\s*GB\b/i.exec(base);
    if (emb) vram = emb[1] + ' GB';
  }
  if (!vram && normAcc) {
    if (normAcc === 'A100') vram = highMem ? '80 GB' : '40 GB';
    else vram = DEFAULT_VRAM[normAcc] || '';
  }

  let primary = '';
  let edition = '';

  if (base) {
    const edMatch = /\s+(Server Edition|Workstation Edition|Max-Q Design)\b/i.exec(base);
    if (edMatch) {
      edition = edMatch[1];
      const stripped = base.replace(edMatch[0], '').trim();
      primary = stripped.replace(/[- ]\d+\s*GB\b/i, '').trim() || stripped;
    } else if (/^NVIDIA\s+A100[- ]SXM4(?:[- ]\d+\s*GB)?$/i.test(base)) {
      primary = 'NVIDIA A100';
      edition = 'SXM4';
    } else if (/^NVIDIA\s+H100\s+\d+\s*GB\s+HBM3$/i.test(base)) {
      primary = 'NVIDIA H100';
      edition = 'HBM3';
    } else {
      primary = base.replace(/[- ]\d+\s*GB\b/i, '').trim() || base;
    }
  } else {
    if (!normAcc) {
      primary = t('正在申请算力实例', 'Allocating compute');
    } else if (normAcc === 'G4') {
      primary = 'NVIDIA RTX PRO 6000 Blackwell';
      edition = 'Server Edition';
    } else if (normAcc === 'V6E1') {
      primary = 'Google TPU v6e-1';
      edition = 'Trillium';
    } else if (normAcc === 'V5E1') {
      primary = 'Google TPU v5e-1';
      edition = 'Cloud TPU';
    } else if (normAcc === 'H100') {
      primary = 'NVIDIA H100';
      edition = 'HBM3';
    } else if (normAcc.startsWith('A100')) {
      primary = 'NVIDIA A100';
      edition = 'SXM4';
    } else {
      primary = 'NVIDIA ' + specLabel(normAcc);
    }
  }

  const baseFull = base || [primary, edition].filter(Boolean).join(' ');
  const hasVramInBase = Boolean(vram && /\b\d+\s*GB\b/i.test(baseFull));
  const fullTitle = [baseFull, vram && !hasVramInBase ? vram : ''].filter(Boolean).join(' · ');
  return { primary, shortName: primary, vram, vramBadge: vram, edition, fullTitle };
}

function shortBootStamp(ts) {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function instanceBurnRate(live, latestRun) {
  const acctId = live?.accountId || latestRun?.accountId;
  const acct = account(acctId);
  const rawAcc = live ? (live.accelerator || 'CPU') : (latestRun?.accelerator || (latestRun?.sessionId || latestRun?.endpoint ? 'CPU' : ''));
  const acc = rawAcc ? normalizeSpecToken(rawAcc) : '';
  const hm = Boolean(live?.highMem || (live?.hardware?.vramTotalMb >= 70000));
  const acctVmCount = acctId
    ? (state.data.sessions || []).filter(x => x.accountId === acctId).length +
      (state.data.watchdogStatus?.orphans || []).filter(o => o.accountId === acctId &&
        !(state.data.sessions || []).some(x => x.accountId === acctId && x.endpoint === o.endpoint)).length
    : 0;
  if (live && Number(acct?.lastCcu?.assignmentsCount) === 1 && acctVmCount <= 1 &&
      Number(acct.lastCcu.consumptionRateHourly) > 0) {
    return Number(acct.lastCcu.consumptionRateHourly);
  }
  return acc ? rate(acc, hm) : 0;
}

function phaseCrumbs(job, runIdx, now) {
  const steps = job.steps || [];
  if (!steps.length) return null;
  const findStep = name => steps.find(s => s.name === name);
  const stepDur = step => step?.startedAt ? compactPhaseDur(((step.endedAt || now) - step.startedAt) / 1000) : '';

  const acq = findStep('acquire');
  const prep = findStep('prepare');
  const trn = findStep('train');
  const dl = findStep('download');
  const acqSec = acq?.startedAt ? ((acq.endedAt || now) - acq.startedAt) / 1000 : 0;
  const isReused = Boolean(job.reusedSession) || runIdx > 0 || (acq?.status === 'completed' && acqSec <= 1.2);

  const items = [];
  if (isReused) {
    items.push({ cls: 'ph-reused', text: '⚡ ' + t('复用在线卡', 'Reused GPU') });
  } else if (acq) {
    const d = stepDur(acq);
    const prefix = acq.status === 'completed' ? '✓ ' : acq.status === 'running' ? '● ' : acq.status === 'failed' ? '× ' : '';
    items.push({
      cls: acq.status === 'completed' ? 'ph-done' : acq.status === 'running' ? 'ph-active' : acq.status === 'failed' ? 'ph-fail' : '',
      text: `${prefix}${t('抢卡', 'Snipe')}${d ? ` (${d})` : ''}`,
    });
  }

  if (prep) {
    const d = stepDur(prep);
    const prefix = prep.status === 'completed' ? '✓ ' : prep.status === 'running' ? '● ' : prep.status === 'failed' ? '× ' : '';
    items.push({
      cls: prep.status === 'completed' ? 'ph-done' : prep.status === 'running' ? 'ph-active' : prep.status === 'failed' ? 'ph-fail' : '',
      text: `${prefix}${t('环境', 'Env')}${d ? ` (${d})` : ''}`,
    });
  }

  if (trn) {
    const d = stepDur(trn);
    let label, cls = '';
    if (trn.status === 'running') {
      cls = 'ph-active';
      label = `● ${t('执行中', 'Running')}`;
    } else if (trn.status === 'completed') {
      cls = 'ph-done';
      label = `✓ ${t('执行', 'Run')}${d ? ` (${d})` : ''}`;
    } else if (trn.status === 'cancelled') {
      label = `⏹ ${t('已中断', 'Stopped')}${d ? ` (${d})` : ''}`;
    } else if (trn.status === 'failed') {
      cls = 'ph-fail';
      const codeStr = job.exitCode != null ? `Exit ${job.exitCode}` : t('异常退出', 'Exited');
      label = `× ${codeStr}${d ? ` (${d})` : ''}`;
    } else {
      label = t('执行', 'Run');
    }
    items.push({ cls, text: label });
  }

  if (dl || job.downloadPaths?.length) {
    const st = dl?.status || 'pending';
    const d = stepDur(dl);
    const prefix = st === 'completed' ? '✓ ' : st === 'running' ? '● ' : st === 'failed' ? '× ' : '';
    items.push({
      cls: st === 'completed' ? 'ph-done' : st === 'running' ? 'ph-active' : st === 'failed' ? 'ph-fail' : '',
      text: `${prefix}${t('产物同步', 'Sync')}${d ? ` (${d})` : ''}`,
    });
  }

  const nodes = [];
  items.forEach((it, i) => {
    if (i > 0) nodes.push(el('span', { class: 'ph-sep', 'aria-hidden': 'true' }, '›'));
    nodes.push(el('span', { class: it.cls }, it.text));
  });
  return el('span', { class: 'phase-crumbs wb-phase-track' }, ...nodes);
}

function runSelectorDropdown(group, selectedJob, now) {
  const { runs } = group;
  if (!runs.length || !selectedJob) return null;
  ensureDropdownListeners();

  const selectedIdx = runs.indexOf(selectedJob);
  const isOpen = openDropdownGroupKey === group.key;
  const isActive = !finished(selectedJob);
  const isFailed = selectedJob.status === 'failed';
  const isCancelled = selectedJob.status === 'cancelled';

  const dotColor = isFailed ? 'var(--cb-red)' : isCancelled ? 'var(--cb-muted)' : 'var(--cb-green-dot)';
  const hintLabel = runs.length > 1 ? t('历史轮次', 'History') : t('共 1 轮', '1 run');

  const trigger = el('button', {
    type: 'button',
    class: 'run-trigger wb-run-selector',
    'aria-expanded': String(isOpen),
    onclick: e => {
      e.stopPropagation();
      const currentlyOpen = openDropdownGroupKey === group.key;
      openDropdownGroupKey = currentlyOpen ? null : group.key;
      render();
    },
  },
    box('run-trigger-left',
      el('span', { class: 'dot' + (isActive ? ' pulse' : ''), style: { background: dotColor } }),
      el('span', { class: 'run-seq-badge' }, t(`第 ${selectedIdx + 1}/${runs.length} 轮`, `Run ${selectedIdx + 1}/${runs.length}`)),
      el('span', { class: 'run-name-text mono', title: selectedJob.name || selectedJob.id }, selectedJob.name || selectedJob.id)),
    box('run-trigger-right',
      el('span', { class: 'run-history-hint' }, hintLabel),
      el('span', { class: 'chevron-icon' }, icon('chevron-down', 14))));

  let dropdownNode = null;
  if (isOpen) {
    const listEl = box('run-dd-list',
      ...[...runs].map((run, idx) => ({ run, num: idx + 1 })).reverse().map(({ run, num }) => {
        const isSel = run.id === selectedJob.id;
        const runActive = !finished(run);
        const pullAbort = trainOkPullFailed(run);
        const runPct = Math.round(Math.min(1, Math.max(0, run.progress || 0)) * 100);
        let badgeText, badgeCls;
        if (runActive) {
          badgeCls = 'running';
          badgeText = run.status === 'preparing'
            ? t('环境准备中', 'Preparing')
            : run.status === 'downloading'
              ? t('同步产物中', 'Syncing')
              : run.status === 'acquiring' || run.status === 'queued'
                ? t('抢卡中', 'Acquiring')
                : t('运行中', 'Running') + (runPct > 0 ? ` ${runPct}%` : '');
        } else if (run.status === 'completed') {
          badgeCls = 'ok';
          badgeText = t('已完成', 'Completed');
        } else if (run.status === 'cancelled') {
          badgeCls = 'stop';
          badgeText = t('已中断', 'Stopped');
        } else if (pullAbort) {
          badgeCls = 'err';
          badgeText = t('同步中断', 'Sync err');
        } else {
          badgeCls = 'err';
          badgeText = run.exitCode != null ? `Exit ${run.exitCode}` : t('异常退出', 'Exited');
        }
        const runEnd = finished(run) ? (run.endedAt || run.updatedAt || now) : now;
        const runDur = duration(Math.max(0, (runEnd - run.createdAt) / 1000));
        const fullMetaTitle = `${fullLocalTime(run.createdAt)} ${t('开始', 'start')} · ${t('耗时 ', 'Duration ')}${runDur}`;
        return el('button', {
          type: 'button',
          class: 'run-dd-item' + (isSel ? ' selected' : ''),
          onclick: e => {
            e.stopPropagation();
            selectedRuns.set(group.key, run.id);
            openDropdownGroupKey = null;
            render();
          },
        },
          box('run-dd-main',
            el('span', { class: 'run-dd-num mono' }, '#' + num),
            box('run-dd-info',
              el('span', { class: 'run-dd-title mono', title: run.name || run.id }, run.name || run.id),
              el('span', { class: 'run-dd-meta mono', title: fullMetaTitle },
                el('span', { class: 'run-dd-ts' }, shortRunTime(run.createdAt)),
                el('span', { class: 'run-dd-dur' }, `· ${t('耗时 ', '')}${runDur}`)))),
          box('run-dd-right',
            el('span', { class: 'mini-status ' + badgeCls }, badgeText),
            isSel ? el('span', { class: 'run-dd-check' }, icon('check', 13)) : el('span', { class: 'run-dd-spacer' })));
      }));
    listEl.onscroll = () => {
      if (listEl.isConnected) dropdownScrollTops.set(group.key, listEl.scrollTop);
    };
    pendingDropdownMounts.set(group.key, listEl);

    dropdownNode = box('run-dropdown wb-run-dropdown-menu',
      box('run-dd-header between',
        el('span', {}, t(`当前实例执行轮次（共 ${runs.length} 轮）`, `Runs on this runtime (${runs.length})`)),
        el('span', {}, t('倒序排列', 'Newest first'))),
      listEl);
  }

  return el('div', {
    class: 'run-selector-wrap' + (isOpen ? ' open' : '') + (isFailed ? ' is-failed-run' : ''),
    dataset: { groupKey: group.key },
  },
    trigger,
    dropdownNode);
}

function resolveSelectedRun(group) {
  if (!group.runs.length) return null;
  const prevCount = seenRunCounts.get(group.key) || 0;
  if (group.runs.length !== prevCount) {
    seenRunCounts.set(group.key, group.runs.length);
    if (prevCount > 0) selectedRuns.set(group.key, group.latestRun.id);
  }
  const wantedId = selectedRuns.get(group.key);
  return (wantedId && group.runs.find(r => r.id === wantedId)) || group.latestRun;
}

function buildWorkflowGroups(rawJobs, sessions) {
  const liveMap = new Map((sessions || []).map(s => [s.id, s]));
  const bySession = new Map();
  const unassignedActive = [];
  const unassignedArchived = [];

  for (const job of rawJobs) {
    if (job.sessionId) {
      if (!bySession.has(job.sessionId)) bySession.set(job.sessionId, []);
      bySession.get(job.sessionId).push(job);
    } else if (!finished(job)) {
      unassignedActive.push(job);
    } else {
      unassignedArchived.push(job);
    }
  }

  const liveGroups = [];
  const archivedGroups = [];

  // 1. Queued / acquiring jobs not yet bound to a session
  for (const job of unassignedActive) {
    liveGroups.push({
      key: 'pending:' + job.id,
      sessionId: null,
      live: null,
      runs: [job],
      activeRun: job,
      latestRun: job,
      startAt: job.createdAt,
      endAt: null,
      sortTs: job.updatedAt || job.createdAt || 0,
    });
  }

  // 2. Currently online sessions (both active/historical job sessions and fresh idle VMs)
  for (const s of sessions || []) {
    const runs = (bySession.get(s.id) || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    bySession.delete(s.id);
    const activeRun = runs.find(r => !finished(r)) || null;
    const latestRun = activeRun || runs.at(-1) || null;
    const sortTs = Math.max(
      s.lastActivityAt || 0,
      s.createdAt || 0,
      ...runs.map(r => r.updatedAt || r.endedAt || r.createdAt || 0),
    );
    liveGroups.push({
      key: 'session:' + s.id,
      sessionId: s.id,
      live: s,
      runs,
      activeRun,
      latestRun,
      startAt: s.createdAt || runs[0]?.createdAt || Date.now(),
      endAt: null,
      sortTs,
    });
  }

  // 3. Offline / released sessions & unassigned historical jobs
  for (const [sid, rawRuns] of bySession.entries()) {
    const runs = rawRuns.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const activeRun = runs.find(r => !finished(r)) || null;
    const latestRun = activeRun || runs.at(-1);
    if (activeRun && !liveMap.has(sid)) {
      liveGroups.push({
        key: 'session:' + sid,
        sessionId: sid,
        live: null,
        runs,
        activeRun,
        latestRun,
        startAt: runs[0]?.sessionCreatedAt || runs[0]?.createdAt,
        endAt: null,
        sortTs: latestRun.updatedAt || latestRun.createdAt || 0,
      });
      continue;
    }
    const starts = runs.flatMap(r => [r.sessionCreatedAt, r.createdAt]).filter(Number.isFinite);
    const startAt = starts.length ? Math.min(...starts) : latestRun.createdAt;
    const stoppedRec = [...runs].reverse().find(r => Number.isFinite(r.sessionStoppedAt));
    const endAt = stoppedRec?.sessionStoppedAt ||
      Math.max(...runs.map(r => r.endedAt || r.updatedAt || r.createdAt || 0));
    const verifiedStopped = runs.some(r => r.stopResult?.verifiedClean || Number.isFinite(r.sessionStoppedAt));
    archivedGroups.push({
      key: 'session:' + sid,
      sessionId: sid,
      live: null,
      runs,
      activeRun: null,
      latestRun,
      startAt,
      endAt,
      verifiedStopped,
      sortTs: Math.max(...runs.map(r => r.updatedAt || r.endedAt || r.createdAt || 0)),
    });
  }

  for (const job of unassignedArchived) {
    archivedGroups.push({
      key: 'archived:' + job.id,
      sessionId: null,
      live: null,
      runs: [job],
      activeRun: null,
      latestRun: job,
      startAt: job.createdAt,
      endAt: job.endedAt || job.updatedAt || job.createdAt,
      verifiedStopped: true,
      sortTs: job.updatedAt || job.endedAt || job.createdAt || 0,
    });
  }

  liveGroups.sort((a, b) =>
    Number(Boolean(b.activeRun)) - Number(Boolean(a.activeRun)) ||
    Number(b.runs.length > 0) - Number(a.runs.length > 0) ||
    b.sortTs - a.sortTs);

  archivedGroups.sort((a, b) => b.sortTs - a.sortTs);
  return { liveGroups, archivedGroups };
}

function formatCompactStep(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 10000 && n % 1000 === 0) return (n / 1000) + 'k';
  return n.toLocaleString('en-US');
}

function renderAdaptiveExecPanel(job, selectedIdx, isLive, parsedLog, now) {
  if (!job) return null;
  const done = finished(job);
  const endTs = done ? (job.endedAt || job.updatedAt || now) : now;
  const spanSec = Math.max(0, (endTs - job.createdAt) / 1000);
  const crumbs = phaseCrumbs(job, selectedIdx, now);

  // Only treat as Deep Learning metrics when Loss, Epoch, LR, or lossHistory exists!
  // A script reporting only Step 1/4 without Loss/Epoch/LR renders the crisp Stage Progress block with ZERO empty "—" boxes!
  const chartNode = lossChart(job.lossHistory || []);
  const hasDlMetrics = Number.isFinite(job.loss) || Number.isFinite(job.epoch) ||
    Number.isFinite(job.lr) || Boolean(chartNode);

  let metricsGrid = null;
  if (hasDlMetrics) {
    const rawCells = [
      Number.isFinite(job.epoch)
        ? ['Epoch', digits(job.epoch) + (job.totalEpochs ? ' / ' + job.totalEpochs : ''), false]
        : null,
      Number.isFinite(job.step)
        ? ['Step', formatCompactStep(job.step) + (job.totalSteps ? ' / ' + formatCompactStep(job.totalSteps) : ''), false]
        : null,
      Number.isFinite(job.loss)
        ? ['Loss', digits(job.loss), true]
        : null,
      Number.isFinite(job.lr)
        ? ['LR', Number(job.lr).toExponential(1).replace('e+0', ''), false]
        : null,
    ].filter(Boolean);

    if (rawCells.length > 0) {
      metricsGrid = el('div', {
        class: `metrics-grid wb-metrics cols-${rawCells.length}`,
      }, rawCells.map(([lbl, val, accent]) => box('metric-box wb-metric-cell',
        el('div', { class: 'metric-label' }, lbl),
        el('div', { class: 'metric-val' + (accent ? ' is-accent' : ''), title: String(val) }, val))));
    }
  }

  if (!done) {
    const rawPct = Math.round(Math.min(1, Math.max(0, job.progress || 0)) * 1000) / 10;
    const eta = job.autoEta || {};
    const remaining = eta.estimatedEndAt ? (eta.estimatedEndAt - now) / 1000 : eta.remainingSeconds;
    const validEta = Number.isFinite(remaining) && remaining > 0;

    let stagePillText;
    if (Number.isFinite(job.epoch)) {
      stagePillText = 'Epoch ' + digits(job.epoch) + (job.totalEpochs ? '/' + job.totalEpochs : '');
    } else if (Number.isFinite(job.step)) {
      stagePillText = 'Step ' + job.step + (job.totalSteps ? ' / ' + job.totalSteps : '');
    } else if (job.status === 'preparing') {
      stagePillText = t('环境准备中', 'Preparing');
    } else if (job.status === 'downloading') {
      stagePillText = t('同步产物中', 'Syncing');
    } else if (job.status === 'acquiring' || job.status === 'queued') {
      stagePillText = t('申请算力中', 'Acquiring');
    } else {
      stagePillText = t('进程执行中', 'Executing');
    }

    return box('exec-panel',
      box('exec-top',
        box('exec-stage-title',
          rawPct > 0 && el('span', { class: 'exec-pct' }, rawPct + '%'),
          el('span', { class: 'exec-stage-pill', title: stagePillText }, stagePillText)),
        el('div', { class: 'exec-elapsed mono' },
          fullDuration(spanSec),
          validEta && el('span', {}, ` · ${t('剩余 ~', 'ETA ~')}${duration(remaining)}`))),
      box('progress-rail',
        el('div', {
          class: 'progress-fill' + (rawPct <= 0 ? ' indeterminate' : ''),
          style: rawPct > 0 ? { width: Math.max(2, rawPct) + '%' } : undefined,
        })),
      box('exec-meta-row',
        el('span', { class: 'exec-start-ts' },
          icon('clock-3', 12),
          `${fullLocalTime(job.createdAt)} ${t('开始', 'started')}`),
        crumbs),
      metricsGrid,
      chartNode);
  }

  // Completed / Exited / Interrupted state
  const exitBanner = renderExitBanner(job, isLive, parsedLog);
  return box('exec-panel',
    box('exec-meta-row',
      el('span', { class: 'exec-start-ts' },
        icon('clock-3', 12),
        `${fullLocalTime(job.createdAt)} ${t('开始', 'start')} · ${t('耗时 ', '')}${duration(spanSec)}`),
      crumbs),
    exitBanner,
    metricsGrid,
    chartNode);
}

function liveStatusCapsule(group) {
  const { activeRun, latestRun } = group;
  if (activeRun) {
    const pct = Math.round(Math.min(1, Math.max(0, activeRun.progress || 0)) * 1000) / 10;
    if (activeRun.status === 'queued' || activeRun.status === 'acquiring') {
      return el('span', { class: 'status-pill info' },
        el('span', { class: 'dot pulse', style: { background: 'var(--cb-blue)' } }),
        t('抢卡排队中', 'Acquiring'));
    }
    if (activeRun.status === 'preparing') {
      return el('span', { class: 'status-pill live' }, el('span', { class: 'dot pulse' }), t('环境准备中', 'Preparing'));
    }
    if (activeRun.status === 'downloading') {
      return el('span', { class: 'status-pill live' }, el('span', { class: 'dot pulse' }), t('同步产物中', 'Syncing'));
    }
    if (activeRun.status === 'stopping') {
      return el('span', { class: 'status-pill warn' },
        el('span', { class: 'dot', style: { background: 'var(--cb-amber)' } }),
        t('释放中', 'Releasing'));
    }
    return el('span', { class: 'status-pill live' },
      el('span', { class: 'dot pulse' }),
      t('运行中', 'Running') + (pct > 0 ? ` ${pct}%` : ''));
  }

  if (!latestRun || latestRun.status === 'completed') {
    return el('span', { class: 'status-pill live' },
      el('span', { class: 'dot' }),
      t('在线待命', 'Online · Idle'));
  }

  if (latestRun.status === 'cancelled') {
    return el('span', { class: 'status-pill warn' },
      el('span', { class: 'dot', style: { background: 'var(--cb-amber)' } }),
      t('在线 · 上轮已中断', 'Online · Last stopped'));
  }

  if (trainOkPullFailed(latestRun)) {
    return el('span', { class: 'status-pill warn' },
      el('span', { class: 'dot', style: { background: 'var(--cb-amber)' } }),
      t('在线 · 产物待重拉', 'Online · Sync incomplete'));
  }

  const exitTag = latestRun.exitCode != null
    ? t(`在线 · 上轮 Exit ${latestRun.exitCode}`, `Online · Last Exit ${latestRun.exitCode}`)
    : t('在线 · 上轮已退出', 'Online · Last exited');
  return el('span', { class: 'status-pill warn' },
    el('span', { class: 'dot', style: { background: 'var(--cb-amber)' } }),
    exitTag);
}

export function renderTwoTierInstanceHeader(group) {
  const { live, activeRun, latestRun } = group;
  const hw = live?.hardware || latestRun?.hardware || {};
  const rawAcc = live ? (live.accelerator || 'CPU') : (latestRun?.accelerator || (latestRun?.sessionId || latestRun?.endpoint ? 'CPU' : ''));
  const acc = rawAcc ? normalizeSpecToken(rawAcc) : '';
  const highMem = Boolean(live?.highMem || hw.vramTotalMb >= 70000);
  const isTpu = acc === 'V6E1' || acc === 'V5E1';
  const isCpu = acc === 'CPU' && !hw.gpuName;
  const isNonGpu = isCpu || isTpu;
  const gpu = splitGpuTitle(hw.gpuName, acc, hw.vramTotalMb, highMem);

  const owner = userName(live?.accountId || latestRun?.accountId);
  const bootAt = live?.createdAt || latestRun?.sessionCreatedAt;
  const queueHint = !live && Array.isArray(latestRun?.spec?.specs) && latestRun.spec.specs.length
    ? latestRun.spec.specs.slice(0, 3).map(specLabel).join(' / ') + (latestRun.spec.specs.length > 3 ? ' …' : '')
    : null;
  const leadMeta = [gpu.edition || queueHint, owner].filter(Boolean).join(' · ');
  const bootText = Number.isFinite(bootAt) ? t('开机 ', 'Up ') + shortBootStamp(bootAt) : '';
  const subParts = [leadMeta, bootText].filter(Boolean);

  const burnRate = instanceBurnRate(live, latestRun);
  const rawNode = live?.endpoint || group.sessionId || latestRun?.endpoint || '';
  const shortNode = rawNode ? rawNode.replace(/^m-s-/, '').slice(-6) : '';

  const hwChips = [];
  if (burnRate > 0) hwChips.push(el('span', { class: 'hw-chip rate' }, burnRate.toFixed(2) + ' CU/h'));
  if (!isNonGpu && Number.isFinite(hw.gpuUtilPct)) {
    const activeGpu = Boolean(activeRun) && hw.gpuUtilPct > 0;
    hwChips.push(el('span', { class: 'hw-chip' + (activeGpu ? ' gpu-active' : '') }, `GPU ${Math.round(hw.gpuUtilPct)}%`));
  }
  if (!isNonGpu && Number.isFinite(hw.vramTotalMb) && hw.vramTotalMb > 0) {
    const totalGb = Math.round(hw.vramTotalMb / 1024);
    const vramText = Number.isFinite(hw.vramUsedMb)
      ? `${t('显存 ', 'VRAM ')}${(hw.vramUsedMb / 1024).toFixed(1)}/${totalGb}G`
      : `${t('显存 ', 'VRAM ')}${totalGb}G`;
    hwChips.push(el('span', { class: 'hw-chip' }, vramText));
  }
  if (Number.isFinite(hw.cpuUtilPct)) {
    hwChips.push(el('span', { class: 'hw-chip' }, `CPU ${Math.round(hw.cpuUtilPct)}%`));
  }
  if ((isNonGpu || !(hw.vramTotalMb > 0)) && Number.isFinite(hw.ramTotalMb) && hw.ramTotalMb > 0) {
    const totalRamGb = (hw.ramTotalMb / 1024).toFixed(1);
    const ramText = Number.isFinite(hw.ramUsedMb)
      ? `RAM ${(hw.ramUsedMb / 1024).toFixed(1)}/${totalRamGb} GB`
      : `RAM ${totalRamGb} GB`;
    hwChips.push(el('span', { class: 'hw-chip' }, ramText));
  }
  if (!isNonGpu && Number.isFinite(hw.gpuTempC)) {
    hwChips.push(el('span', { class: 'hw-chip' }, `${Math.round(hw.gpuTempC)}°C`));
  }

  return box('wf-header',
    box('wf-head-top',
      box('wf-gpu-main',
        el('div', { class: 'wf-gpu-stamp' + (isTpu ? ' is-tpu' : '') }, icon(isTpu ? 'layers' : 'cpu', 17)),
        box('wf-gpu-titles',
          box('wf-gpu-primary-row',
            el('span', { class: 'wf-gpu-name', title: gpu.fullTitle }, gpu.primary),
            gpu.vram && el('span', { class: 'wf-vram-badge' }, gpu.vram)),
          subParts.length > 0 && el('div', { class: 'wf-gpu-sub', title: subParts.join(' · ') },
            leadMeta && el('span', { class: 'wf-sub-acct' }, leadMeta),
            bootText && el('span', { class: 'wf-sub-time' }, (leadMeta ? '· ' : '') + bootText)))),
      liveStatusCapsule(group)),
    (hwChips.length > 0 || shortNode) && box('wf-telemetry-strip',
      box('wf-hw-chips', ...hwChips),
      shortNode && el('span', { class: 'wf-node-tag mono', title: rawNode }, '#' + shortNode)));
}

function formatIdleMinutes(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000));
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}

function liveWorkflowCard(group) {
  const { live, runs, activeRun, latestRun } = group;
  const now = Date.now();
  const job = resolveSelectedRun(group);
  const selectedIdx = job ? runs.indexOf(job) : -1;
  const isPostExit = Boolean(!activeRun && latestRun && (latestRun.status === 'failed' || latestRun.status === 'cancelled'));
  const keepMins = Math.round((state.data.settings?.keepAliveSec || 240) / 60);

  let footerNoteText;
  if (activeRun) {
    if (!live) footerNoteText = t('正在排队申请算力实例', 'Queuing for compute runtime');
    else if (live.keepAlive === false) footerNoteText = t('实例在线 · 保活已关闭', 'Online · Keepalive off');
    else footerNoteText = t(`${keepMins}m 保活正常`, `${keepMins}m keepalive OK`);
  } else if (live) {
    const idleStr = formatIdleMinutes(now - (live.lastActivityAt || live.createdAt || now));
    const isPinned = Boolean(live.pinKeepAlive && (!(Number(live.pinUntil) > 0) || now < Number(live.pinUntil)));
    footerNoteText = isPinned
      ? t(`实例在线 · 已锁保活 · 空闲 ${idleStr}`, `Instance online · Pinned · Idle ${idleStr}`)
      : t(`实例在线 · 空闲 ${idleStr}`, `Instance online · Idle ${idleStr}`);
  } else {
    footerNoteText = '';
  }

  let footerActions;
  if (activeRun) {
    const stopBtn = btn(
      live ? t('中断当前命令', 'Stop command') : t('取消排队', 'Cancel'),
      'square',
      async () => {
        const msg = live
          ? t('仅中断当前运行命令，保留在线 GPU 实例继续使用，确认中断？', 'Stop only the current command and keep the GPU online?')
          : t('确认取消当前排队中的任务？', 'Cancel this queued job?');
        if (!await confirmAction(msg)) return;
        await mutate('jobs/cancel', { jobId: activeRun.id, stopRuntime: false });
      },
      'danger wb-btn-compact',
    );
    stopBtn.disabled = activeRun.status === 'stopping' || !!activeRun.cancelRequested;
    footerActions = box('wf-actions',
      live && btn(t('终端', 'Console'), 'terminal', () => state.navigate?.('console', live.id), 'wb-btn-compact'),
      stopBtn,
    );
  } else if (live) {
    footerActions = box('wf-actions',
      btn(t('终端', 'Console'), 'terminal', () => state.navigate?.('console', live.id), 'wb-btn-compact'),
      btn(t('运行新命令', 'Run command'), 'play', () => openTraining({ sessionId: live.id, lastRun: latestRun }), 'primary wb-btn-compact'),
    );
  }

  let bodyNode;
  if (!runs.length) {
    // Brand-new online idle runtime with 0 runs: clean single-line ready indicator, no dropdown or empty log viewer!
    bodyNode = box('wf-body',
      box('wf-idle-ready',
        icon('circle-check', 14),
        el('span', {}, t('实例已就绪，等待执行训练任务', 'Instance ready · waiting for training task'))));
  } else {
    const parsedLog = parseStructuredLog(job.logTail || '', job.error || job.connectionError || '');
    bodyNode = box('wf-body',
      runSelectorDropdown(group, job, now),
      renderAdaptiveExecPanel(job, selectedIdx, true, parsedLog, now),
      structuredLogViewer(job, true, parsedLog));
  }

  const cardCls = 'wf-card wb-job wb-live-wf' +
    (activeRun ? ' is-running' : isPostExit ? ' is-post-exit' : '') +
    (openDropdownGroupKey === group.key ? ' has-open-dd' : '');

  return el('article', { class: cardCls },
    renderTwoTierInstanceHeader(group),
    bodyNode,
    box('wf-footer wb-wf-foot',
      box('wf-guard-note',
        icon('shield-check', 13),
        el('span', {}, footerNoteText)),
      footerActions));
}

function archivedWorkflowCard(group) {
  const { runs, latestRun, startAt, endAt, verifiedStopped } = group;
  const isOpen = expandedArchives.has(group.key);
  const now = Date.now();
  const hw = latestRun?.hardware || {};
  const rawAcc = latestRun?.accelerator || (group.sessionId || latestRun?.endpoint ? 'CPU' : '');
  const acc = rawAcc ? normalizeSpecToken(rawAcc) : '';
  const gpu = splitGpuTitle(hw.gpuName, acc, hw.vramTotalMb, Boolean(latestRun?.highMem || hw.vramTotalMb >= 70000));
  const totalSec = Number.isFinite(startAt) && Number.isFinite(endAt)
    ? Math.max(0, (endAt - startAt) / 1000)
    : runs.reduce((acc, r) => acc + Math.max(0, ((r.endedAt || r.updatedAt || r.createdAt) - r.createdAt) / 1000), 0);

  const isDisconnected = !verifiedStopped && (
    latestRun?.failureKind === 'runtime_lost' ||
    /no longer active|disappeared|disconnected/i.test(latestRun?.error || '')
  );
  const isUnassigned = !group.sessionId && !latestRun?.endpoint;
  const archiveLabel = isUnassigned
    ? t('未分配', 'Unassigned')
    : isDisconnected
      ? t('已断连', 'Disconnected')
      : t('已释放', 'Released');
  const archiveCls = 'archive-pill' + (isDisconnected ? ' is-warn' : '');

  const latestLabel = latestRun?.name || latestRun?.id?.slice(0, 8) || '—';
  const statsText = `· ${t(`共 ${runs.length} 轮`, `${runs.length} run${runs.length > 1 ? 's' : ''}`)} · ${fullDuration(totalSec)}`;
  const subText = `${latestLabel} · ${t(`共 ${runs.length} 轮`, `${runs.length} run${runs.length > 1 ? 's' : ''}`)} · ${t('总耗时 ', 'Total ')}${fullDuration(totalSec)}`;

  const summaryRow = el('button', {
    type: 'button',
    class: 'archive-head-btn wb-archive-bar',
    'aria-expanded': String(isOpen),
    onclick: () => {
      if (isOpen) expandedArchives.delete(group.key);
      else expandedArchives.add(group.key);
      render();
    },
  },
    box('archive-left',
      icon(isOpen ? 'chevron-down' : 'chevron-right', 14),
      box('archive-info',
        el('div', { class: 'archive-gpu', title: gpu.fullTitle }, gpu.fullTitle),
        el('div', { class: 'archive-sub mono', title: subText },
          el('span', { class: 'archive-job-name' }, latestLabel),
          el('span', { class: 'archive-stats' }, statsText)))),
    el('span', { class: archiveCls }, archiveLabel));

  if (!isOpen) return box('archive-card wb-archive-card', summaryRow);

  const job = resolveSelectedRun(group);
  const selectedIdx = job ? runs.indexOf(job) : 0;
  const parsedLog = job ? parseStructuredLog(job.logTail || '', job.error || job.connectionError || '') : null;

  return box('archive-card wb-archive-card open' + (openDropdownGroupKey === group.key ? ' has-open-dd' : ''),
    summaryRow,
    box('wb-archive-body stack',
      runSelectorDropdown(group, job, now),
      job && renderAdaptiveExecPanel(job, selectedIdx, false, parsedLog, now),
      job && structuredLogViewer(job, false, parsedLog)));
}

function jobsView() {
  const rawJobs = state.data.jobs || [];
  const sessions = state.data.sessions || [];
  const { liveGroups, archivedGroups } = buildWorkflowGroups(rawJobs, sessions);

  const summaryParts = [];
  if (liveGroups.length) summaryParts.push(`${liveGroups.length} ${t('在线', 'live')}`);
  if (archivedGroups.length) summaryParts.push(`${archivedGroups.length} ${t('已归档', 'archived')}`);

  return box('stack wb-root',
    box('section-bar between',
      box('section-title row',
        icon('activity', 15),
        el('span', {}, t('在线实例工作流', 'Live Runtime Workflows'))),
      summaryParts.length ? el('span', { class: 'section-count' }, summaryParts.join(' · ')) : null,
    ),
    liveGroups.length
      ? box('wb-wf-list stack', liveGroups.map(liveWorkflowCard))
      : empty('server', t('暂无在线算力工作流 · 可从顶栏「抢卡 / 新建」分配实例或提交任务', 'No live runtime workflows · Use top "Allocate" to snipe a GPU or submit a job')),
    archivedGroups.length > 0 && box('archive-section wb-archive-section',
      box('section-bar between',
        box('section-title is-muted row',
          el('span', {}, t('已结束实例归档', 'Archived Sessions')),
          pill(archivedGroups.length))),
      box('wb-archive-list stack', archivedGroups.map(archivedWorkflowCard))));
}

/* ==========================================================================
 * Console & Cloud File Browser
 * ========================================================================== */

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
    hasJob ? t('任务运行中 · 终端可用', 'Job active · Console free') :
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
  const editor = el('textarea', { rows: 6, spellcheck: false, value: model.draft, class: 'mono wb-editor',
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
        output, head(title(t('终端执行记录', 'Console history')), clear), history),
      fileBrowser(model)));
}

/* ==========================================================================
 * Vault & Models
 * ========================================================================== */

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
    head(row(icon('key-round', 15), title(entry.name)), row(edit, remove)),
    box('wb-mask mono', el('span', {}, entry.key), el('span', {}, '••••••••')),
    hf ? head(username ? row(pill('@' + username, 'green'), orgs?.length ? note(orgs.join(' · ')) : null) :
      note(t('未验证', 'Not verified')), verify) : null,
    head(active, hf ? toggle('HF Transfer', !!entry.hfTransfer, hfTransfer => update({ hfTransfer })) : null));
}

function vaultView() {
  const sync = state.data.sessions.length > 0 && head(
    row(icon('shield-check', 15), note(t('本机 0600 加密存储 · 自动注入数：', 'Local 0600 vault · Auto-injected: ') + state.data.vault.filter(v => v.autoInject).length)),
    btn(t('同步到在线实例', 'Sync to active VMs'), 'refresh-cw', async () => {
      const { injectedSessions, keys } = await api('runtimes/inject-vault', {});
      if (injectedSessions) toast(t('已同步到 ' + injectedSessions + ' 个实例', 'VMs synced: ' + injectedSessions));
      else if (!keys.length && state.data.sessions.some(s => s.status === 'ready')) toast(t('没有可同步的密钥', 'No keys to sync'));
      else toast(t('没有就绪的实例', 'No VMs ready'));
    }, 'blue-btn wb-btn-compact'));
  function section(hf) {
    const items = state.data.vault.filter(entry => (entry.category === 'huggingface') === hf);
    return box('stack wb-group',
      head(title(hf ? 'Hugging Face' : t('环境密钥 (W&B / API Keys)', 'Environment secrets')),
        btn(hf ? t('添加令牌', 'Add token') : t('添加密钥', 'Add secret'), 'plus', () => secretEditor(hf), (hf ? 'primary' : '') + ' wb-btn-compact')),
      items.length ? box('wb-grid', items.map(secretCard)) :
        empty(hf ? 'shield-check' : 'key-round', hf ? t('未添加 Hugging Face 令牌', 'No Hugging Face tokens configured') :
          t('未添加自定义环境变量密钥', 'No custom environment secrets configured')));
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
