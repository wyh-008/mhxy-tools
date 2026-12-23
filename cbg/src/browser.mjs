/**
 * 调试浏览器自举 + 登录态检查
 *
 * 背景：藏宝阁查询接口需要登录 cookie。取 cookie 的唯一途径是接管一个
 * 「带远程调试端口（CDP）且已登录藏宝阁」的浏览器。用户机器上常常没有
 * 这样的窗口（普通 Chrome 不开调试端口，检测结果就是"没有登录窗口"）。
 *
 * 这里做的事：
 *   1) 先探测 17312/17311/9222… 有没有现成的 CDP 浏览器；
 *   2) 没有就用**独立 profile** 启动一个 Chrome/Edge 并带上 --remote-debugging-port，
 *      直接打开藏宝阁搜索页 —— 没登录时该页会跳到将军令/扫码登录页，
 *      用户在这个窗口里登录一次即可（登录态保存在 data/chrome-profile 里，下次直接复用）；
 *   3) 提供登录态探测，界面据此提示"请登录"。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectPort, attach, evaluate, openTab, pickBrowser } from './cdp.mjs';

export const CBG_URL = 'https://xyq.cbg.163.com/cgi-bin/xyq_overall_search.py?act=show_search_role_form';
/** 扫码登录页：实测新版统一登录页会渲染二维码（将军令扫码 / 手机号 / 密码三 Tab） */
export const LOGIN_URL = 'https://xyq-web.cbg.163.com/web/show_login';
export const LOGIN_URL_FALLBACK = 'https://xyq.cbg.163.com/cgi-bin/login.py?act=show_login';
/** 本工具专用调试端口（独立 profile，不碰用户日常 Chrome / 平台自己的浏览器） */
export const LAUNCH_PORT = 17313;

const EXE_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
];

function findExe() {
  for (const p of EXE_CANDIDATES) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* next */ }
  }
  return null;
}

/** 启动一个带调试端口的独立浏览器（不干扰用户日常 Chrome） */
export function launchBrowser({ port = LAUNCH_PORT, dataDir, url = LOGIN_URL } = {}) {
  const exe = findExe();
  if (!exe) {
    const e = new Error('本机没找到 Chrome/Edge，无法自动打开登录窗口。请安装 Chrome 后重试。');
    e.code = 'NO_BROWSER';
    throw e;
  }
  const profile = dataDir || path.resolve(process.cwd(), 'data', 'chrome-profile');
  try { fs.mkdirSync(profile, { recursive: true }); } catch { /* 忽略 */ }
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--remote-allow-origins=*',
    url,
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return { exe, port, profile, pid: child.pid };
}

/** 确保有一个可用的 CDP 浏览器：有就复用，没有就启动 */
export async function ensureBrowser({ port = LAUNCH_PORT, dataDir, waitMs = 25000, force = false } = {}) {
  if (!force) {
    const found = await pickBrowser();
    if (found) return { ok: true, port: found.port, browser: found.browser, loggedIn: found.loggedIn, launched: false };
  }
  let info;
  try { info = launchBrowser({ port, dataDir }); }
  catch (e) { return { ok: false, error: e.message, code: e.code || 'LAUNCH_FAIL' }; }

  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await new Promise(r => setTimeout(r, 700));
    const found = await detectPort([port]);
    if (found) {
      await new Promise(r => setTimeout(r, 1500));  // 等页面加载出登录页/列表页
      return { ok: true, port: found.port, browser: found.browser, launched: true, exe: info.exe, profile: info.profile };
    }
  }
  return { ok: false, code: 'LAUNCH_TIMEOUT', error: `已启动浏览器但 ${waitMs / 1000}s 内调试端口 ${port} 未就绪`, exe: info.exe, profile: info.profile };
}

/** 读当前浏览器的藏宝阁登录态（cookie 层面，仅作辅助信息） */
export async function loginState(port = null) {
  const p = port ? { port } : await pickBrowser();
  if (!p) return { ok: false, code: 'NO_BROWSER', loggedIn: false, error: '没有带调试端口的浏览器' };
  let s = null;
  try {
    s = await attach(p.port, { preferCbg: true });
    await s.send('Network.enable');
    const ck = await s.send('Network.getCookies', {
      urls: ['https://xyq.cbg.163.com/', 'https://xyq-web.cbg.163.com/', 'https://cbg.163.com/'],
    });
    const cookies = ck.result?.cookies || [];
    const names = cookies.map(c => c.name);
    // 以「会话类 cookie 是否存在」为判据（NTES_SESS / P_INFO / S_INFO / is_user_login…），
    // 权威判定交给 probeLoggedIn()（真实请求一次接口）。
    const flag = cookies.find(c => c.name === 'is_user_login');
    const hasSession = cookies.some(c => /^(NTES_SESS|NTES_PASSPORT|P_INFO|S_INFO|is_user_login|CBG_LOGIN_USER|login)$/i.test(c.name));
    const loggedIn = (!!flag && flag.value === '1') || hasSession;
    let title = '';
    try { title = await evaluate(s.send, 'document.title', { awaitPromise: false, timeoutMs: 5000 }); } catch { /* 忽略 */ }
    return {
      ok: true, port: p.port, browser: p.browser, loggedIn, cookieCount: cookies.length,
      cookieNames: names.slice(0, 12), hasLoginFlag: !!flag, title, pageUrl: s.pageUrl,
    };
  } catch (e) {
    return { ok: false, port: p.port, loggedIn: false, error: e.message };
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/**
 * 权威登录态探测：在浏览器页面上下文里真实请求一次藏宝阁接口（只 1 个请求），
 * 拿到 status 才是真正的「能不能取数」。结果缓存 60 秒，避免频繁发请求。
 */
let _probe = { at: 0, port: null, result: null };
/**
 * 登录态探测（权威）：直接用 node 直连真实接口，status=1 即已登录。
 * 之前用「浏览器页面内 fetch」判断，会因为跨子域/时序问题误报未登录，
 * 而且页面探测成功也代表不了 node 取数成功（两者 cookie 组装不同）。
 * 只有在 node 侧判定失败时才回落到页面探测，用于拿到更详细的状态文案。
 */
export async function probeLoggedIn(opts = {}) {
  const { force = false, ttlMs = 60000 } = opts;
  let r = null;
  try {
    const { probeLogin } = await import('./api.mjs');
    r = await probeLogin({ force, ttlMs });
  } catch (e) {
    r = { ok: false, loggedIn: false, code: 'PROBE_ERR', error: e.message };
  }
  if (r.loggedIn) {
    return { ok: true, loggedIn: true, status: 1, via: 'api', cached: !!r.cached, error: null };
  }
  if (r.code === 'GUARD_COOLING') return { ok: true, loggedIn: false, via: 'guard', code: r.code, error: r.error };
  // 回落：页面内探测（可能拿到 MIBAO/CAPTCHA 等更精确提示）
  const byPage = await probeLoggedInByPage({ port: opts.port || null, force, ttlMs }).catch(() => null);
  if (byPage && byPage.loggedIn) {
    return { ...byPage, via: 'page', warn: '页面探测通过但 node 直连失败，请重启浏览器后再试' };
  }
  return {
    ok: true, loggedIn: false, via: 'api', status: r.status ?? null,
    msg: r.msg || byPage?.msg || '', code: r.code || byPage?.code || '',
    error: r.error || byPage?.error || '未登录',
  };
}

export async function probeLoggedInByPage({ port = null, force = false, ttlMs = 60000 } = {}) {
  if (!force && _probe.result && Date.now() - _probe.at < ttlMs && (!port || _probe.port === port)) {
    return { ..._probe.result, cached: true };
  }
  const p = port ? { port } : await pickBrowser();
  if (!p) return { ok: false, loggedIn: false, code: 'NO_BROWSER', error: '没有带调试端口的浏览器' };
  let s = null;
  let tab = null;
  try {
    // 关键：接口在 xyq.cbg.163.com 域，登录 cookie 可能只写在这个域下。
    // 若在 xyq-web.cbg.163.com 页面里 fetch 会被当成跨子域请求而丢 cookie，
    // 造成"明明登录了却说未登录"。所以这里固定新开一个 xyq.cbg.163.com 域的标签页再请求。
    let usedTab = false;
    try {
      tab = await openTab(p.port, 'https://xyq.cbg.163.com/');
      usedTab = true;
      await new Promise(r => setTimeout(r, 2200));
    } catch { tab = null; }
    s = await attach(p.port, usedTab ? { urlMatch: /^https:\/\/xyq\.cbg\.163\.com\// } : { preferCbg: true });
    if (!usedTab) await new Promise(r => setTimeout(r, 800));
    const expr = `(async () => {
      try {
        const u = 'https://xyq.cbg.163.com/cgi-bin/recommend.py?act=recommd_by_role&search_type=overall_search_role&count=15&page=1&server_id=459';
        const r = await fetch(u, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'include' });
        const t = await r.text();
        let j = null; try { j = JSON.parse(t); } catch (e) {}
        if (!j) return { http: r.status, parse: false, head: t.slice(0, 160) };
        return { http: r.status, parse: true, status: j.status, msg: j.msg || '', code: j.status_code || '', total: j.total || 0 };
      } catch (e) { return { error: String(e && e.message || e) }; }
    })()`;
    const r = await evaluate(s.send, expr, { awaitPromise: true, timeoutMs: 25000 });
    const loggedIn = !!(r && r.parse && Number(r.status) === 1);
    const result = {
      ok: true, port: p.port, browser: p.browser, loggedIn,
      status: r?.status ?? null, msg: r?.msg || r?.error || '', code: r?.code || '', http: r?.http || null,
      error: loggedIn ? null : (r?.msg || r?.code || r?.error || '接口未返回成功'),
    };
    _probe = { at: Date.now(), port: p.port, result };
    return result;
  } catch (e) {
    return { ok: false, loggedIn: false, port: p.port, error: e.message };
  } finally {
    try { s && s.close(); } catch { /* 忽略 */ }
    if (tab && tab.id) {
      try { await fetch(`http://127.0.0.1:${p.port}/json/close/${tab.id}`); } catch { /* 忽略 */ }
    }
  }
}

/** 新开标签页到扫码登录页（不动用户已有页面） */
export async function gotoLoginPage(port = null) {
  const p = port ? { port } : await detectPort();
  if (!p) return { ok: false, error: '没有带调试端口的浏览器' };
  try {
    const tab = await openTab(p.port, LOGIN_URL);
    return { ok: true, port: p.port, tabId: tab.id, url: LOGIN_URL };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
