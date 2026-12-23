/**
 * 藏宝阁查询接口直连层（无浏览器取数，只借用浏览器里的登录 cookie）
 *
 * 实测结论（2026-11）：
 *  - 接口 recommend.py?act=recommd_by_role&search_type=overall_search_role
 *  - 每页恒 15 条（count/num_per_page/size/per_page/limit 全部无效）
 *  - 服务端筛选可用：server_id（单服或逗号多服）、level_min/level_max（角色等级）、price_min/price_max（单位：分）
 *  - total_pages 是真实页数；等于 100 时代表"顶格"，需按价格再切片才能取全
 *  - is_last_page 可提前结束
 *  - 【2026-12-24 实测】列表接口已不再返回 large_equip_desc（法宝描述字段整个消失），
 *    列表里也没有任何法宝维度；法宝/灵宝层数只能从角色详情 equip_desc 解码得到（见 fetchEquipDesc）
 *  - 吞吐：并发 6~8 最优，约 1.1~1.2 请求/秒（服务端限流），并发再高无收益
 */
import https from 'node:https';
import http from 'node:http';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPort, attach, pickBrowser } from './cdp.mjs';
import { ensureBrowser, loginState } from './browser.mjs';
import * as guard from './guard.mjs';
import * as session from './session.mjs';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

export const PAGE_SIZE = 15;
// CBG_BASE 仅用于本地自测（mock 服务），生产始终走藏宝阁官方地址
const BASE = process.env.CBG_BASE || 'https://xyq.cbg.163.com/cgi-bin/recommend.py';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const REFERER = 'https://xyq.cbg.163.com/cgi-bin/xyq_overall_search.py?act=show_search_role_form';

/* ---------------- cookie：优先用本地凭证，其次从已登录浏览器里取 ---------------- */
let _cookie = '';
let _cookieAt = 0;
let _cookiePort = null;
let _cookieSource = '';   // memory | disk | browser

function applyCookie(value, source) {
  _cookie = value;
  _cookieAt = Date.now();
  _cookieSource = source;
}

/**
 * 取 cookie。优先级：内存(10 分钟内) → **本地凭证文件** → CDP 浏览器。
 *
 * 关键改动（解决"关掉界面又要重新登录"）：从浏览器取到的 cookie 立刻落盘到
 * data/session.json，下次启动直接用它，既不需要浏览器开着，也不需要重新扫码。
 * launch=false 时绝不主动弹浏览器窗口 —— 只有用户点「登录」按钮才会弹。
 */
export async function refreshCookie({ cdp = null, force = false, launch = false, preferBrowser = false, save = true } = {}) {
  if (!preferBrowser && !force && _cookie && Date.now() - _cookieAt < 10 * 60 * 1000) return _cookie;

  // 1) 本地凭证：关掉浏览器 / 重启本工具 / 重启电脑后都还能用
  if (!preferBrowser) {
    const st = session.loadSession();
    if (st && st.cookie) {
      applyCookie(st.cookie, 'disk');
      _cookiePort = null;
      return _cookie;
    }
  }

  // 2) 从已登录的浏览器（CDP）里读
  let port = cdp || null;
  if (!port) {
    const found = await pickBrowser();
    if (found) port = found.port;
  }
  if (!port) {
    if (!launch) {
      const e = new Error('还没有本地登录凭证，也没有可读取登录态的浏览器。请点右上角「未登录」徽章扫码登录一次（登录一次后会保存到本机，之后不用再登录）。');
      e.code = 'NEED_LOGIN';
      throw e;
    }
    const b = await ensureBrowser({ dataDir: path.join(DATA_DIR, 'chrome-profile') });
    if (!b.ok) {
      const e = new Error('登录窗口启动失败：' + (b.error || b.code));
      e.code = 'LAUNCH_FAIL';
      throw e;
    }
    port = b.port;
  }

  let header = '';
  const s = await attach(port, { preferCbg: true });
  try {
    await s.send('Network.enable');
    const ck = await s.send('Network.getCookies', {
      urls: ['https://xyq.cbg.163.com/', 'https://xyq-web.cbg.163.com/', 'https://cbg.163.com/', 'https://163.com/'],
    });
    header = buildCookieHeader(ck.result?.cookies || [], API_HOST);
  } finally { s.close(); }

  if (!header) {
    const e = new Error('浏览器里没有藏宝阁的任何 cookie，请先在登录窗口里扫码登录一次');
    e.code = 'NEED_LOGIN';
    throw e;
  }
  applyCookie(header, 'browser');
  _cookiePort = { port };
  // save=false：只放进内存（扫码登录过程中的匿名 cookie 不能落盘，否则会把本机原有的有效凭证覆盖掉）。
  // 登录确认通过后由 persistSession() 显式落盘。
  if (save) session.saveSession(header, { source: 'browser' });   // ← 落盘：下次免登录
  return _cookie;
}

/** 把当前内存里的 cookie 落盘 —— 只在登录确认通过后调用（避免匿名态 cookie 覆盖本机有效凭证） */
export function persistSession() {
  if (!_cookie) return false;
  session.saveSession(_cookie, { source: 'browser' });
  return true;
}

/** 凭证被服务端判失效：清内存（并默认连本地凭证一起清），下次重新取 */
export function invalidateCookie({ dropDisk = true } = {}) {
  _cookie = ''; _cookieAt = 0; _cookieSource = ''; _cookiePort = null;
  if (dropDisk) session.clearSession();
  try { _probe = { at: 0, result: null }; } catch { /* 忽略 */ }
}

/** 界面「退出登录 / 清除本地凭证」 */
export function clearLogin() {
  invalidateCookie({ dropDisk: true });
  return session.sessionInfo();
}

/** 取数接口所在的 host（Cookie 必须按这个 host 做域匹配） */
const API_HOST = (() => { try { return new URL(BASE).hostname; } catch { return 'xyq.cbg.163.com'; } })();

/**
 * 组装 Cookie 请求头（**必须按目标 host 做域匹配**）。
 *
 * 根因（2026-11-30 实测定位，就是"扫码成功却一直报登录过期"的真凶）：
 * 以前的做法是「同名 cookie 取 domain 更长者」，但 .xyq-web.cbg.163.com 与 .xyq.cbg.163.com
 * 是**两个互不相干的 cookie 域**，前者对 xyq.cbg.163.com 的请求根本不生效。
 * 结果 sid / cbg_qrcode / reco_sid / last_login_* 取到了 xyq-web 的值，
 * 浏览器里明明已登录（页面显示「我的藏宝阁 / 我是买家」），导出的 cookie 却永远
 * SESSION_TIMEOUT（服务端 msg「登录过期」）→ 界面卡在扫码登录。
 * 实测对照（同一份浏览器 cookie）：
 *   旧逻辑 → {"status":2,"status_code":"SESSION_TIMEOUT","msg":"登录过期"}
 *   按 host 匹配 → {"status":1,"equip_list":[...]}   ✅
 *
 * 规则：只保留 domain 能匹配目标 host 的 cookie（含父域 .cbg.163.com / .163.com），
 * 同名时域更具体的优先（浏览器同名规则）。
 */
function cookieHeaderFor(cookies, host = API_HOST) {
  const h = String(host || '').toLowerCase();
  const match = cookies.filter(c => {
    const d = String(c.domain || '').toLowerCase().replace(/^\./, '');
    if (!d) return false;
    return h === d || h.endsWith('.' + d);
  });
  const map = new Map();
  for (const c of match.slice().sort((a, b) => String(a.domain).length - String(b.domain).length)) {
    map.set(c.name, c.value);
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function buildCookieHeader(cookies, host) {
  return cookieHeaderFor(cookies, host || API_HOST);
}
/** 供登录流程/自测复用：按目标 host 组装 cookie 头 */
export function buildCookieForHost(cookies, host) {
  return cookieHeaderFor(cookies, host || API_HOST);
}

/* ---------------- 登录态权威探测（node 直连 1 个请求） ---------------- */
let _probe = { at: 0, result: null };

/**
 * 直接用真实取数路径（node 直连接口）判断能不能取数。
 * 浏览器页面内 fetch 会因跨子域/时序问题误报「未登录」，这里以服务端 status 为准。
 * 结果缓存 60 秒；熔断冷却期内直接返回未登录，不发请求。
 */
export async function probeLogin({ force = false, ttlMs = 60000 } = {}) {
  if (!force && _probe.result && Date.now() - _probe.at < ttlMs) return { ..._probe.result, cached: true };
  const t = guard.tripped ? guard.tripped() : null;
  if (t && t.active) {
    return { ok: true, loggedIn: false, code: 'GUARD_COOLING', error: '账号保护冷却中，暂不探测（不会向藏宝阁发请求）' };
  }
  const url = buildUrl({ page: 1, serverIds: [459] });
  const AUTH_FAIL = /^(SESSION_TIMEOUT|MIBAO_AUTH|LOGIN_REQUIRED|NOT_LOGIN|NO_LOGIN)$/i;
  const attempt = async () => {
    try {
      // save:false —— 探测用的 cookie 可能是登录窗口的匿名态，不能拿去覆盖本机凭证；
      // 只有探测确认「已登录」时才显式 persistSession() 落盘。
      await refreshCookie({ save: false });
    } catch (e) {
      return { ok: false, loggedIn: false, code: e.code || 'NO_COOKIE', error: e.message, via: 'cookie' };
    }
    const r = await request(url, { sockets: 1 });
    const j = r.json || {};
    const loggedIn = r.status === 200 && Number(j.status) === 1;
    if (loggedIn) { try { persistSession(); } catch { /* 忽略 */ } }
    return {
      ok: true, loggedIn, http: r.status,
      status: j.status ?? null, msg: j.msg || '', code: j.status_code || '',
      error: loggedIn ? null : (j.msg || j.status_code || '接口未返回成功'),
      via: _cookieSource || 'memory',
    };
  };
  try {
    let res = await attempt();
    // 用的是本地凭证却判过期 → 清掉它，再尝试从浏览器重取一次
    // （浏览器没开就静默跳过，绝不主动弹窗）
    if (!res.loggedIn && AUTH_FAIL.test(String(res.code || ''))) {
      // 只有"来源是本机凭证"才清理凭证文件。来源是浏览器（可能是登录窗口还没扫码的匿名态）时
      // 绝不能删盘：否则开窗静默确认一次就能把本机已有的有效凭证删掉（踩坑 2026-11-30）。
      if (res.via === 'disk') {
        invalidateCookie({ dropDisk: true });
        try {
          // save:false —— 从浏览器重取的也可能是"还没扫码的匿名态"cookie，
          // 不能直接落盘（否则等于用匿名 cookie 覆盖掉本机凭证）；确认登录成功才 persistSession()
          await refreshCookie({ preferBrowser: true, save: false });
          res = await attempt();
          if (res.loggedIn) persistSession();
        } catch { /* 没有可用浏览器，保持未登录态 */ }
      } else {
        invalidateCookie({ dropDisk: false });
      }
    }
    // 只有明确成功才缓存；失败下次重新探测
    _probe = { at: res.loggedIn ? Date.now() : 0, result: res };
    return res;
  } catch (e) {
    const r = { ok: false, loggedIn: false, code: 'PROBE_FAIL', error: e.message };
    _probe = { at: 0, result: r };
    return r;
  }
}

export function cookieInfo() {
  return {
    hasCookie: !!_cookie,
    source: _cookieSource || null,          // disk / browser / memory
    ageSec: _cookie ? Math.round((Date.now() - _cookieAt) / 1000) : null,
    port: _cookiePort,
    stored: session.sessionInfo(),
  };
}

export { session };

/* ---------------- HTTP 连接池 ---------------- */
const agents = new Map();
function agentFor(sockets, isHttp = false) {
  const key = sockets + (isHttp ? 'h' : 's');
  let a = agents.get(key);
  if (!a) {
    const Ctor = isHttp ? http.Agent : https.Agent;
    a = new Ctor({ keepAlive: true, maxSockets: sockets, maxFreeSockets: sockets, keepAliveMsecs: 15000 });
    agents.set(key, a);
  }
  return a;
}

function request(url, { sockets = 8, timeoutMs = 40000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttp = u.protocol === 'http:';
    const mod = isHttp ? http : https;
    const t0 = Date.now();
    const r = mod.request({
      hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'GET',
      headers: {
        cookie: _cookie, 'user-agent': UA, referer: REFERER,
        'x-requested-with': 'XMLHttpRequest',
        accept: 'application/json, text/javascript, */*; q=0.01',
        'accept-encoding': 'gzip, deflate',
      },
      agent: agentFor(sockets, isHttp),
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = res.headers['content-encoding'];
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
        } catch { /* 保持原样 */ }
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, text, json, ms: Date.now() - t0, url });
      });
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs, () => r.destroy(new Error('请求超时')));
    r.end();
  });
}

/* ---------------- 全局熔断 + 稳态限速（已下沉到 guard.mjs） ----------------
 * 风控比速度重要：所有请求都必须先过 guard.acquire()，
 * 一旦服务端返回风控信号立即熔断，并把冷却期写盘（重启也不会立刻再打）。
 * 这里的 setRate/resetTrip/tripped 只是转发，保持旧调用点兼容。
 */
export function setRate(perSec) { return guard.setRate(perSec); }
export function tripped() { return guard.tripped(); }
export function resetTrip() { guard.resetTrip(); }
export { guardStatus } from './guard.mjs';

/* ---------------- 并发闸门（硬上限见 guard.SAFE.maxConcurrency） ---------------- */
export function createPool(limit = guard.SAFE.maxConcurrency) {
  const cap = guard.safeConcurrency(limit);
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= cap || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/* ---------------- 单次查询 ---------------- */
/**
 * @param {object} q
 *  serverIds: number[]|null   服务器 id 列表（null = 全服）
 *  levelMin/levelMax         角色等级区间
 *  priceMin/priceMax         价格区间（单位：分）
 *  page                      页码（1 起）
 *  orderBy                   排序，如 'price ASC'
 */
export function buildUrl(q) {
  const p = new URLSearchParams();
  p.set('act', 'recommd_by_role');
  p.set('search_type', 'overall_search_role');
  p.set('recommend_status', '1');
  p.set('view_loc', 'overall_search');
  p.set('count', String(PAGE_SIZE));
  p.set('page', String(q.page || 1));
  if (q.serverIds?.length) p.set('server_id', q.serverIds.join(','));
  if (q.levelMin != null && q.levelMin !== '') p.set('level_min', String(q.levelMin));
  if (q.levelMax != null && q.levelMax !== '') p.set('level_max', String(q.levelMax));
  if (q.priceMin != null && q.priceMin !== '') p.set('price_min', String(Math.max(0, Math.round(q.priceMin))));
  if (q.priceMax != null && q.priceMax !== '') p.set('price_max', String(Math.round(q.priceMax)));
  if (q.orderBy) p.set('order_by', q.orderBy);
  return `${BASE}?${p.toString()}`;
}

export async function query(q, { sockets = guard.SAFE.maxConcurrency, retry = 2, pool = null } = {}) {
  const url = buildUrl(q);
  const run = async () => {
    let lastErr = null;
    for (let i = 0; i <= retry; i++) {
      let acquired = false;
      try {
        await guard.acquire();          // 熔断检查 + 请求预算 + 令牌桶限速
        acquired = true;
        const r = await request(url, { sockets: guard.safeConcurrency(sockets) });
        if (r.status === 401 || r.status === 403) {
          guard.onRisk('auth', '接口拒绝（HTTP ' + r.status + '）', 'HTTP_' + r.status);
          const e = new Error('接口拒绝（HTTP ' + r.status + '），可能登录态失效'); e.fatal = true; throw e;
        }
        if (!r.json) { throw new Error('返回不是 JSON：' + r.text.slice(0, 120)); }
        const j = r.json;
        if (j.status !== 1) {
          const msg = String(j.msg || '');
          const code = String(j.status_code || '');
          const mk = (m) => { const e = new Error(m); e.fatal = true; e.code = code || String(j.status); e.tripped = true; return e; };
          if (/冻结|异常|保护/.test(msg)) {
            guard.onRisk('freeze', '藏宝阁提示「' + msg + '」，请求已全部停止（冷却期内不会再发请求）', code || 'FROZEN');
            throw mk('藏宝阁提示「' + msg + '」：请求已全部停止，冷却期结束后再试');
          }
          if (/CAPTCHA|验证码/.test(msg + code) || j.status === 3) {
            guard.onRisk('captcha', '触发藏宝阁验证码风控（冷却期内不再发请求）', code || 'CAPTCHA');
            throw mk('触发藏宝阁验证码风控：请在浏览器里打开藏宝阁搜索页，手工过一次验证码再重试');
          }
          if (/SESSION_TIMEOUT|登陆过期|登录过期/.test(msg + code) || j.status === 2) {
            guard.onRisk('auth', '登录态过期', code || 'SESSION_TIMEOUT');
            throw mk('登录态过期：请在浏览器里重新登录藏宝阁（将军令/扫码）');
          }
          if (/MIBAO|将军令|绑定/.test(msg + code) || j.status === 5) {
            guard.onRisk('auth', '需要强化验证', code || 'MIBAO_AUTH');
            throw mk('藏宝阁要求强化验证（' + (msg || code) + '）：请在浏览器里重新登录一次藏宝阁，然后重试');
          }
          // 其余非 1 状态一律按错误抛出，绝不静默当"无结果"
          guard.onRisk('other', 'status=' + j.status + ' ' + (code || '') + ' ' + msg, code || String(j.status));
          throw mk('接口返回异常 status=' + j.status + ' ' + (code || '') + ' ' + msg);
        }
        guard.onSuccess(r.ms);
        return {
          ok: true,
          list: j.equip_list || [],
          totalPages: Number(j.total_pages || 0),
          isLast: !!j.is_last_page || (j.equip_list || []).length < PAGE_SIZE,
          numPerPage: Number(j.num_per_page || PAGE_SIZE),
          ms: r.ms,
          raw: j,
        };
      } catch (e) {
        if (e.fatal) throw e;
        if (acquired) guard.onFail('network', e.message);   // 超时/网络类失败 → 自适应降速，连续 3 次即熔断
        lastErr = e;
        await new Promise(r => setTimeout(r, 400 * (i + 1)));
      }
    }
    throw lastErr;
  };
  return pool ? pool(run) : run();
}

/* ---------------- 法宝/灵宝描述：只能从「角色详情」取 ----------------
 * 2026-12-22 起藏宝阁列表接口 recommend.py 不再返回 large_equip_desc（法宝/灵宝描述字段整个消失），
 * 列表里也就没有任何法宝维度可用。唯一还带法宝数据的是角色详情的 equip_desc：
 *   GET /cgi/api/get_equip_desc?client_type=web&serverid=<sid>&eid=<eid>  →  { version, equip_desc }
 * equip_desc 形如 "@<key>@<base64>"，是藏宝阁前端 window.decode_desc 的加密格式（实测 2026-12-24）：
 *   base64 解出后 eval 成一个字符串 d，再按 key 逐字符 XOR 回来 → 明文（含 "fabao":([pos:(["cDesc":..,"iType":..])]) 块）
 */
const DESC_URL_BASE = (() => {
  try { return new URL(BASE).origin + '/cgi/api/get_equip_desc'; } catch { return 'https://xyq.cbg.163.com/cgi/api/get_equip_desc'; }
})();

/** 移植藏宝阁前端 window.decode_desc：把 "@key@base64" 密文还原成明文（非法输入原样返回） */
export function decodeDesc(raw) {
  let t = String(raw || '').trim();
  if (!/^@[\s\S]*@$/.test(t)) return t;
  t = t.replace(/^@|@$/g, '');
  let key = '';
  const at = t.indexOf('@');
  if (at > 0) { key = t.slice(0, at); t = t.slice(at + 1); }
  if (!key) return '';
  let payload;
  try {
    const txt = Buffer.from(t, 'base64').toString('latin1');   // 浏览器 atob 等价：按字节取值，不按 utf8 解
    payload = new Function('return (' + txt + ')')();
  } catch { return ''; }
  if (payload && typeof payload === 'object' && typeof payload.d === 'string') payload = payload.d;
  if (typeof payload !== 'string') return '';
  let out = '';
  for (let i = 0; i < payload.length; i++) {
    out += String.fromCharCode(payload.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  }
  return out;
}

/**
 * 取单个角色的详情描述（含法宝/灵宝/修炼境界）。
 * 同样走 guard（限速 + 请求预算 + 熔断），错误语义与 query() 对齐：登录失效/风控一律 fatal。
 * @returns {Promise<string>} 解码后的明文（解析失败返回空串）
 */
export async function fetchEquipDesc({ serverId, eid }, { retry = 1 } = {}) {
  const url = `${DESC_URL_BASE}?client_type=web&serverid=${encodeURIComponent(serverId)}&eid=${encodeURIComponent(eid)}`;
  let lastErr = null;
  for (let i = 0; i <= retry; i++) {
    let acquired = false;
    try {
      await guard.acquireDetail();     // 快车道（独立速率/并发，熔断与预算仍与主通道共用）
      acquired = true;
      const t0 = Date.now();
      // 必须跟随跳转：接口会 307 到静态 CDN（cbg-xyq-desc.res.netease.com/.../equipdesc/<eid>.json?key1=..&key2=..）
      // 关键（2026-12-25 实测）：**故意不带 cookie** —— 该接口免登录也能 307（3/3），
      // 不带凭证就让这条链路与登录账号彻底解耦，不会被当成账号级高频访问。
      const res = await fetch(url, {
        redirect: 'follow',
        headers: {
          'user-agent': UA, referer: REFERER,
          accept: 'application/json, text/javascript, */*; q=0.01',
          'accept-encoding': 'gzip, deflate, br',
          'x-requested-with': 'XMLHttpRequest',
        },
      });
      const text = await res.text();
      if (res.status === 401 || res.status === 403) {
        const e = new Error('详情接口拒绝（HTTP ' + res.status + '），可能登录态失效');
        guard.onRisk('auth', '接口拒绝（HTTP ' + res.status + '）', 'HTTP_' + res.status);
        e.fatal = true; throw e;
      }
      let j = null;
      try { j = JSON.parse(text); } catch { /* 非 JSON */ }
      if (!j) throw new Error('详情返回不是 JSON（HTTP ' + res.status + '，' + text.length + ' 字节）');
      if (j.status != null && Number(j.status) !== 1) {
        const msg = String(j.msg || '') + ' ' + String(j.status_code || '');
        const e = new Error('详情接口返回异常 status=' + j.status + ' ' + msg.trim());
        if (/SESSION_TIMEOUT|登陆过期|登录过期/.test(msg) || Number(j.status) === 2) {
          guard.onRisk('auth', '登录态过期', j.status_code || 'SESSION_TIMEOUT');
          e.fatal = true;
        }
        throw e;
      }
      guard.detailSuccess(Date.now() - t0);
      return decodeDesc(j.equip_desc || '');
    } catch (e) {
      if (e.fatal) throw e;
      if (acquired) guard.detailFail();
      lastErr = e;
      await new Promise(res => setTimeout(res, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

/* ---------------- 记录归一化 ---------------- */
export function normalize(it, cfg) {
  return {
    eid: it.eid,
    gameOrdersn: it.game_ordersn || it.equip_sn || '',
    price: Number(it.price || 0) / 100,               // 元
    level: Number(it.equip_level || it.level || 0),   // 角色等级
    area: it.area_name || '',
    server: it.server_name || '',
    serverId: Number(it.serverid || 0),
    onsaleAt: it.selling_time || it.first_onsale_time || '',
    onsaleDesc: it.selling_time_ago_desc || '',
    score: Number(it.score || 0),
    user: it.seller_nickname || '',
    school: it.school || '',
    fabaos: parseFabaos(it.large_equip_desc || '', cfg),
    raw: it,
  };
}

/** 从 large_equip_desc 的 "fabao":( ... ) 块解析法宝列表 */
export function parseFabaos(large, cfg) {
  if (!large) return [];
  const key = large.indexOf('"fabao":(');
  if (key < 0) return [];
  const start = large.indexOf('(', key);
  let depth = 0, end = -1;
  for (let i = start; i < large.length; i++) {
    const c = large[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return [];
  const block = large.slice(start, end + 1);
  const out = [];
  const entry = /(\d+):\(\[/g;
  let m;
  const starts = [];
  while ((m = entry.exec(block))) starts.push({ pos: Number(m[1]), at: m.index });
  for (let i = 0; i < starts.length; i++) {
    const seg = block.slice(starts[i].at, i + 1 < starts.length ? starts[i + 1].at : block.length);
    const dm = /"cDesc":"((?:[^"\\]|\\.)*)"/.exec(seg);
    const tm = /"iType":(\d+)/.exec(seg);
    if (!dm || !tm) continue;
    const desc = dm[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const type = Number(tm[1]);
    const lv = /第#?\w?(\d+)#Y层/.exec(desc) || /修炼境界：第[^0-9]*(\d+)/.exec(desc);
    out.push({
      pos: starts[i].pos,
      type,
      name: cfg?.fabao?.[type]?.name || cfg?.lingbao?.[type]?.name || `法宝#${type}`,
      level: lv ? Number(lv[1]) : null,
      desc,
    });
  }
  return out;
}

/** 角色搜索页地址（给用户点开核对） */
export function detailUrl(r) {
  const sid = r.serverId || 0;
  return `https://xyq.cbg.163.com/equip?s=${sid}&eid=${encodeURIComponent(r.eid)}&view_loc=overall_search&o`;
}
