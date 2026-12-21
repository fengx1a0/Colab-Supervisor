const browserLang = globalThis.window?.navigator?.language;
export const state = {
  data:{accounts:[],sessions:[],jobs:[],vault:[],settings:{},sniper:{},watchdogStatus:{},prices:{}},
  lang:localStorage.getItem('language') || (browserLang ? (/^zh\b/i.test(browserLang) ? 'zh' : 'en') : 'zh'),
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
export function toast(text,kind='') {
  const n = el('div',{class:'toast '+kind},text);
  document.getElementById('notifications').append(n);
  setTimeout(()=>n.remove(),4800);
}

export async function api(action,params={}) {
  const request = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await request('/api/panel',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,params})
  });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || 'HTTP '+res.status);
  return value;
}
export const render = () => state.render();
export const refresh = (force=false) => state.refresh(force);
export async function mutate(action, params={}) {
  const value = await api(action,params);
  await refresh(/^(accounts\/(import-colab-cli|oauth-complete)|runtimes\/(create|stop|stop-all))$/.test(action));
  return value;
}

export function closeDrawer() { document.getElementById('drawer')?.close(); }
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
  panel.addEventListener('close',()=>panel.remove(),{once:true});
  document.body.append(panel);
  panel.showModal();
  return panel;
}
export function confirmAction(text) {
  return new Promise(resolve => {
    const dialog = el('dialog',{class:'confirm'},
      el('h2',{},t('确认操作','Confirm action')),el('p',{},text),
      el('div',{class:'actions'},btn(t('取消','Cancel'),null,()=>dialog.close()),
        btn(t('确认','Confirm'),'check',()=>dialog.close('yes'),'danger')));
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
    document.body.append(dialog);
    dialog.showModal();
  });
}
