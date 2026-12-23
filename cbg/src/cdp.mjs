/**
 * CDP 小工具：连接本机已启动的受控浏览器（Edge/Chrome），
 * 用于在「已登录藏宝阁」的页面上下文里取 cookie、置请求、解 desc。
 */
// 17313 是本工具专用 profile 的端口，优先使用（登录态独立、不污染平台自己的浏览器）
const DEFAULT_PORTS = [17313, 17312, 17311, 17310, 17314, 9222, 9223];

export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`);
  return r.json();
}

/** 在浏览器里新开一个标签页（不动用户已有的页面）。新版 Chrome 要求用 PUT */
export async function openTab(port, url) {
  const r = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!r.ok) throw new Error('新开标签页失败: HTTP ' + r.status);
  return r.json();
}

/**
 * 在所有候选端口里挑一个「最适合取数」的浏览器：
 * 优先「已登录藏宝阁（有会话 cookie）」的，其次本工具专用端口 17313，最后任意可用。
 */
export async function pickBrowser(explicit = null) {
  const ports = explicit ? [Number(explicit)] : DEFAULT_PORTS;
  const found = [];
  for (const p of ports) {
    try {
      const v = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1200) });
      if (v.ok) {
        const j = await v.json();
        if (/Chrome|Edg/i.test(j.Browser || '')) found.push({ port: p, browser: j.Browser });
      }
    } catch { /* next */ }
  }
  if (!found.length) return null;
  // 检查每个端口的登录 cookie
  for (const f of found) {
    try {
      const ck = await readLoginCookies(f.port);
      if (ck.loggedIn) return { ...f, loggedIn: true, cookieCount: ck.count };
    } catch { /* next */ }
  }
  const own = found.find(f => f.port === 17313);
  return { ...(own || found[0]), loggedIn: false };
}

/** 只读 cookie（轻量，不评估页面脚本）：判断是否已登录藏宝阁 */
export async function readLoginCookies(port) {
  let s;
  try {
    s = await attach(port, { preferCbg: true });
    await s.send('Network.enable');
    const ck = await s.send('Network.getCookies', {
      urls: [
        'https://xyq.cbg.163.com/',
        'https://xyq-web.cbg.163.com/',
        'https://cbg.163.com/',
      ],
    });
    const cookies = ck.result?.cookies || [];
    const names = cookies.map(c => c.name);
    const has = n => cookies.some(c => c.name === n && String(c.value).length > 0);
    // 真正的登录会话 cookie（藏宝阁登录成功后必有其一）
    const loggedIn = ['NTES_SESS', 'NTES_PASSPORT', 'P_INFO', 'S_INFO', 'CBG_LOGIN_USER', 'login']
      .some(has) || (cookies.some(c => c.name === 'is_user_login' && c.value === '1'));
    return { count: cookies.length, names, loggedIn, cookies };
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

export async function detectPort(explicit) {
  const ports = !explicit ? DEFAULT_PORTS : (Array.isArray(explicit) ? explicit : [explicit]);
  for (const p of ports) {
    try {
      const v = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1200) });
      if (v.ok) {
        const j = await v.json();
        if (/Chrome|Edg/i.test(j.Browser || '')) return { port: p, browser: j.Browser };
      }
    } catch { /* try next */ }
  }
  return null;
}

/** 关掉一个标签页（清理多余登录页，避免多张二维码互相干扰） */
export async function closeTarget(port, targetId) {
  try { await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`); return true; } catch { return false; }
}

export async function attach(port, { preferCbg = true, urlMatch = null, targetId = null } = {}) {
  const list = await listTargets(port);
  const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('浏览器里没有可用页面标签');
  let page = null;
  // 锁定标签优先：同一张二维码只在它自己的页面里轮询，连错页面会出现
  // "扫码了但永远等不到状态变化"（踩坑 2026-11-26：5 个 show_login 标签并存）
  if (targetId) page = pages.find(t => t.id === targetId) || null;
  if (!page && urlMatch) {
    const re = urlMatch instanceof RegExp ? urlMatch : new RegExp(String(urlMatch));
    page = pages.find(t => re.test(t.url));
  }
  if (!page) page = (preferCbg && pages.find(t => /cbg\.163\.com/.test(t.url))) || pages[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('CDP WebSocket 连接失败')));
  });
  const send = (method, params = {}, timeoutMs = 60000) => new Promise((res, rej) => {
    const mid = ++id;
    const timer = setTimeout(() => { pending.delete(mid); rej(new Error(`${method} 超时`)); }, timeoutMs);
    pending.set(mid, m => { clearTimeout(timer); res(m); });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send, pageUrl: page.url, targetId: page.id, close: () => ws.close() };
}

export async function evaluate(send, expression, { awaitPromise = true, timeoutMs = 60000 } = {}) {  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, timeoutMs);
  if (r.result && r.result.exceptionDetails) {
    const d = r.result.exceptionDetails;
    throw new Error('页面脚本异常: ' + (d.exception?.description || d.text));
  }
  return r.result?.result?.value;
}

export async function gotoCbgSearchPage(send, port) {
  await send('Page.enable');
  await send('Page.navigate', { url: 'https://xyq.cbg.163.com/cgi-bin/xyq_overall_search.py?act=show_search_role_form' });
  await new Promise(r => setTimeout(r, 4500));
}

export async function hasLoginState(send) {
  return evaluate(send, `(function(){
    return (document.cookie.indexOf('is_user_login=1')>=0) || (window.LoginInfo && LoginInfo.login==1) || false;
  })()`, { awaitPromise: false });
}
