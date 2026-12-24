function readLocal(key) {
  if (typeof document === 'undefined') return null;
  try { return globalThis.localStorage?.getItem?.(key) ?? null; } catch { return null; }
}

const browserLang = globalThis.window?.navigator?.language;
const bootData = globalThis.__CB_BOOT_DATA__;
export const state = {
  data: {
    dormant: true, accounts: [], sessions: [], jobs: [], vault: [], settings: {}, sniper: {}, watchdogStatus: {}, prices: {},
    ...(bootData && typeof bootData === 'object' ? bootData : {}),
  },
  lang:readLocal('language') || (browserLang ? (/^zh\b/i.test(browserLang) ? 'zh' : 'en') : 'zh'),
  tab:'pool', workspace:''
};
export const t = (zh,en) => state.lang === 'en' ? en : zh;
export function el(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const child of kids.flat(Infinity)) {
    if (child != null && child !== false) node.append(child);
  }
  for (const [k,value] of Object.entries(attrs || {})) {
    if (value == null) continue;
    if (k === 'class') node.className = value;
    else if (k === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (k === 'dataset') Object.assign(node.dataset,value);
    else if (k.startsWith('on') && typeof value === 'function') {
      node.addEventListener(k.slice(2), async e => {
        try { await value(e); } catch (error) { toast(error.message,'red'); }
      });
    } else if (k in node && k !== 'list' && k !== 'form') node[k] = value;
    else node.setAttribute(k,String(value));
  }
  return node;
}

export function icon(name,size=16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use = document.createElementNS(svg.namespaceURI,'use');
  const local = typeof document !== 'undefined' && document.getElementById(name);
  use.setAttribute('href', (local ? '#' : '/icons.svg#') + name);
  svg.append(use);
  svg.setAttribute('width',size);
  svg.setAttribute('height',size);
  svg.setAttribute('class','icon');
  svg.setAttribute('aria-hidden','true');
  return svg;
}

export function btn(label,name,fn,kind='') {
  const button = el('button',{type:'button',class:'btn '+kind,onclick:async e=>{
    if (!fn || button.ariaBusy === 'true') return;
    button.ariaBusy = 'true';
    try { await fn(e); }
    finally { button.ariaBusy = 'false'; }
  }},name && icon(name),label);
  return button;
}
export function iconBtn(label,name,fn,kind='ghost') {
  const b = btn('',name,fn,kind+' icon-btn');
  b.title = label;
  b.setAttribute('aria-label',label);
  return b;
}
export const pill = (label,kind='') => el('span',{class:'pill '+kind},label);
export const field = (label,control) => el('label',{class:'field'},el('span',{},label),control);
export function toggle(label,checked,onchange) {
  const input = el('input',{type:'checkbox',role:'switch',checked, onchange:async () => {
    try { await onchange?.(input.checked); }
    catch (e) { input.checked = !input.checked; throw e; }
  }});
  return el('label',{class:'toggle'},input,el('span',{},label));
}

export function drawerModeTabs(activeId, items) {
  return el('div', { class: 'drawer-seg', role: 'tablist' },
    items.map(({ id, label, iconName, onSelect }) => el('button', {
      type: 'button',
      role: 'tab',
      class: 'drawer-seg-btn' + (id === activeId ? ' active' : ''),
      'aria-selected': String(id === activeId),
      onclick: () => { if (id !== activeId) onSelect?.(); },
    }, iconName && icon(iconName, 13), el('span', {}, label))));
}

const activeToasts = new Map();
export function syncToastHost(closingDialog = null) {
  if (typeof document === 'undefined') return null;
  const box = document.getElementById('notifications');
  if (!box) return null;
  const openDialogs = document.querySelectorAll
    ? [...document.querySelectorAll('dialog[open]')].filter(d => d !== closingDialog)
    : [];
  const host = openDialogs.at(-1) || document.body;
  if (host && box.parentElement !== host) host.append(box);
  return box;
}
export function toast(text, kind = '', opts = {}) {
  if (typeof document === 'undefined') return;
  const box = syncToastHost();
  if (!box) return;
  const dedupKey = opts?.dedupKey || `${kind}:${text}`;
  const durationMs = Number(opts?.durationMs) > 0
    ? Number(opts.durationMs)
    : (kind === 'red' || kind === 'amber' ? 3500 : 2400);

  const existing = activeToasts.get(dedupKey);
  if (existing && existing.node.isConnected) {
    clearTimeout(existing.timer);
    existing.node.className = 'toast' + (kind ? ' ' + kind : '');
    existing.node.textContent = text;
    existing.timer = setTimeout(() => {
      activeToasts.delete(dedupKey);
      existing.node.remove();
    }, durationMs);
    return;
  }

  while (box.children.length >= 2) {
    const oldest = box.firstElementChild;
    if (!oldest) break;
    for (const [k, entry] of activeToasts) {
      if (entry.node === oldest) {
        clearTimeout(entry.timer);
        activeToasts.delete(k);
        break;
      }
    }
    oldest.remove();
  }

  const n = el('div', { class: 'toast' + (kind ? ' ' + kind : '') }, text);
  box.append(n);
  const timer = setTimeout(() => {
    activeToasts.delete(dedupKey);
    n.remove();
  }, durationMs);
  activeToasts.set(dedupKey, { node: n, timer });
}

export async function api(action,params={},opts={}) {
  const request = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await request('/api/panel',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action,params}),
    ...(opts?.signal ? {signal:opts.signal} : {}),
  });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || 'HTTP '+res.status);
  return value;
}
export const render = () => state.render();
export const refresh = (force=false) => state.refresh(force);
export async function mutate(action, params={}) {
  const value = await api(action,params);
  await refresh(/^(accounts\/(import-colab-cli|oauth-complete)|runtimes\/(create|adopt|stop|stop-all))$/.test(action));
  return value;
}

export async function openExternalUrl(rawUrl) {
  const clean = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!/^https?:\/\//i.test(clean)) throw new Error('Invalid URL');
  if (typeof window !== 'undefined' && typeof window.sidecar?.ui?.openExternal === 'function') {
    window.sidecar.ui.openExternal(clean);
    return;
  }
  try {
    await api('ui/open-external', { url: clean });
    return;
  } catch {}
  if (typeof window !== 'undefined') window.open(clean, '_blank', 'noopener,noreferrer');
}

export async function copyToClipboard(text) {
  const str = String(text ?? '');
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = str;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  area.remove();
  return ok;
}

export function closeDrawer() {
  if (typeof document === 'undefined') return;
  const list = document.querySelectorAll ? [...document.querySelectorAll('dialog#drawer')] : [];
  if (list.length) {
    for (const d of list) {
      syncToastHost(d);
      try { if (d.open) d.close(); } catch {}
      d.remove();
    }
    return;
  }
  const single = document.getElementById('drawer');
  if (single) {
    syncToastHost(single);
    try { if (single.open) single.close(); } catch {}
    single.remove();
  }
}
export function drawer(title,body,submitLabel,onSubmit) {
  closeDrawer();
  const panel = el('dialog',{id:'drawer', 'aria-label':title});
  const cancel = btn(t('取消','Cancel'),null,closeDrawer);
  const submit = btn(submitLabel,null,null,'primary');
  submit.type = 'submit';
  const form = el('form',{onsubmit:async e=>{
    e.preventDefault();
    if (submit.disabled || !onSubmit) return;
    submit.disabled = true;
    try {
      if (await onSubmit(e) !== false) panel.close();
    } finally { submit.disabled = false; }
  }},
    el('div',{class:'drawer-head between'},el('h2',{},title),iconBtn(t('关闭','Close'),'x',closeDrawer)),
    el('div',{class:'drawer-body stack'},body),
    submitLabel && el('div',{class:'drawer-foot actions'},cancel,submit));
  panel.append(form);
  panel.addEventListener('click',e => { if (e.target === panel) panel.close(); });
  panel.addEventListener('close',()=>{ syncToastHost(panel); panel.remove(); },{once:true});
  document.body.append(panel);
  panel.showModal();
  syncToastHost();
  return panel;
}
export function confirmAction(text) {
  return new Promise(resolve => {
    const dialog = el('dialog',{class:'confirm'},
      el('h2',{},t('确认操作','Confirm action')),el('p',{},text),
      el('div',{class:'actions'},btn(t('取消','Cancel'),null,()=>dialog.close()),
        btn(t('确认','Confirm'),'check',()=>dialog.close('yes'),'danger')));
    dialog.onclose = () => { syncToastHost(dialog); dialog.remove(); resolve(dialog.returnValue === 'yes'); };
    document.body.append(dialog);
    dialog.showModal();
    syncToastHost();
  });
}
