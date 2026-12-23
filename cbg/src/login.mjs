/**
 * 弹框扫码登录：后端托管一个"登录专用浏览器"，把二维码图片交给前端弹框显示，
 * 前端轮询登录结果，成功即落盘凭证并自动刷新界面。
 *
 * 为什么这么做：
 *   - 藏宝阁登录页会拦 iframe（不能直接 <iframe> 嵌进弹框），所以抓二维码图片给前端；
 *   - 登录必须发生在真实浏览器里（扫码回调会写 cookie 到该浏览器），这里用 headless Chrome 托管，
 *     用户看不到任何浏览器窗口；
 *   - 登录成功 → 立刻把 cookie 落盘到 data/session.json → 关掉登录浏览器。
 *     之后所有查询只靠本机凭证，不需要浏览器、不需要重复登录。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTab, attach, evaluate, listTargets, closeTarget } from './cdp.mjs';

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
export const LOGIN_PORT = 17320;
const PROFILE = path.join(DATA, 'login-profile');
export const LOGIN_PAGE = 'https://xyq-web.cbg.163.com/web/show_login';
/** headless 的默认 UA 会带 HeadlessChrome，网易侧能识别；统一伪装成正常 Chrome */
const REAL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';


const EXE_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
function findExe() {
  for (const p of EXE_CANDIDATES) { try { if (p && fs.existsSync(p)) return p; } catch { /* next */ } }
  return null;
}

/**
 * 只放"匿名态绝不会出现"的 cookie 名。
 * 踩坑（2026-11-25 实测）：未登录时这个 profile 里也已经有 NTES_SESS / urs_share_login_token /
 * urs_share_login_token_h5 / sid / cbg_qrcode / is_log_active_stat …，以前把 NTES_SESS 当登录信号，
 * 结果一进弹框就判"已检测到登录"，然后每 1.5 秒重复确认失败 → 界面永远卡在「正在确认…」。
 */
const STRONG_MARKERS = /^(is_user_login|URS_SSO_COOKIE|URS_SSO|CBG_LOGIN_USER|login_user|cbg_user|mail_urs|mail_user|NTES_PASSPORT|P_UID)$/i;
/** 匿名会话里本来就有的名字，绝不能当登录信号 */
const ANON_COOKIES = /^(NTES_SESS|NTES_YD_SESS|urs_share_login_token|urs_share_login_token_h5|sid|cbg_qrcode|is_log_active_stat|_flow_group_v2|fingerprint|trace_session_id|_external_mark|P_INFO|S_INFO|NTES_PT|serverid_share_login_token_h5|last_login_roleid|last_login_role_serverid|last_login_serverid|area_id|recommend_typeids|recommend_url)$/i;
/**
 * 登录成功时这些 cookie **名字不变、只有值会变**（NTES_SESS / urs_share_login_token 在扫码前就存在）。
 * 踩坑（2026-11-30）：以前只比对 cookie 名字，扫码确认后值变了也看不出来 →
 * 永远不触发确认 → 界面死停在「已扫码，请在手机上点击确认」。
 * 所以必须比对「名字 + 值」，值从游客态换成长会话值才算登录信号。
 */
const VALUE_WATCH = /^(NTES_SESS|NTES_PASSPORT|NTES_YD_SESS|URS_SSO_COOKIE|is_user_login|CBG_LOGIN_USER|login_user|mail_urs|P_UID|urs_share_login_token|urs_share_login_token_h5|sid)$/i;

/** 追加一行登录诊断日志（data/login-debug.log），卡住时能直接看出走到哪一步 */
function dlog(...args) {
  try {
    if (process.env.NO_LOGIN_LOG) return;
    const file = path.join(DATA, 'login-debug.log');
    const line = `[${new Date().toISOString()}] ` + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    try { const st = fs.statSync(file); if (st.size > 512 * 1024) fs.rmSync(file, { force: true }); } catch { /* 首次 */ }
    fs.appendFileSync(file, line + '\n');
  } catch { /* 日志失败不影响主流程 */ }
}

let S = null;   // { child, port, mode, tabId, qr, startedAt, baseNames, confirmTries, sawScanned, failAt, lastError }
/** 「迟迟没二维码就自动重开登录浏览器」的节流时间戳（模块级：换 S 之后也仍生效，避免反复重开） */
let _qrRestartAt = 0;
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * 收拾登录浏览器里的标签页，只留**一个**登录页并把它的 id 锁住。
 * 踩坑（2026-11-26）：以前 startLogin 会用 openTab 再开一个登录页，加上 profile 恢复的旧标签，
 * 累积出 5 个 show_login；抓码连的是其中一个、你看到的是另一个，两张二维码 uuid 不同 →
 * 手机扫了明明成功，本地那张的轮询状态永远不变，界面就"扫了没反应"。
 */
async function pickLoginTab(port) {
  try {
    const list = await listTargets(port);
    const pages = list.filter(t => t.type === 'page' && /^https?:/.test(t.url || ''));
    const loginTabs = pages.filter(t => /show_login/.test(t.url));
    const keep = loginTabs[loginTabs.length - 1] || null;
    if (!keep) return null;
    for (const t of pages) {
      if (t.id === keep.id) continue;
      if (/cbg\.163\.com/.test(t.url)) await closeTarget(port, t.id);   // 多余登录页/搜索页全关
    }
    return keep.id;
  } catch { return null; }
}

async function portUp(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    await sleep(120);
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return true; } catch { /* 等 */ }
  }
  return false;
}

async function readCookies(port, reuseSend = null) {
  let s = null;
  if (!reuseSend) {
    try { s = await attach(port, { preferCbg: true }); } catch { return []; }
  }
  const send = reuseSend || s.send;
  try {
    await send('Network.enable');
    const ck = await send('Network.getCookies', {
      urls: ['https://xyq.cbg.163.com/', 'https://xyq-web.cbg.163.com/', 'https://cbg.163.com/', 'https://163.com/'],
    });
    return ck.result?.cookies || [];
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/**
 * 从登录页里取出二维码图片（data:image/png;base64,…）。
 * 注意：登录页是异步拉二维码的，首屏文案是「正在加载二维码……」，
 * 必须等到 img 真的出现（src 非空）才算成功。
 */
async function grabQr(port, reuseSend = null) {
  let s = null;
  if (!reuseSend) {
    const lock = S?.tabId || null;
    try { s = await attach(port, { targetId: lock, urlMatch: /xyq-web\.cbg\.163\.com\/web\/show_login/ }); }
    catch { try { s = await attach(port, { targetId: lock, preferCbg: true }); } catch { return null; } }
  }
  const send = reuseSend || s.send;
  try {
    const r = await evaluate(send, `(() => {
      let best = null;
      /**
       * 只认「真二维码」：必须是 data: 图（页面把二维码画成 img）/ 类名带 qr，且近似正方形、边长 >= 100。
       * 踩坑（2026-12-23 实测）：页面里还有 118x31、134x31 的"扫码按钮"小图，src 也是 data:image
       * （长度 4330、4186 > 500），旧判据把它们当二维码发给弹框 → 弹框里显示一枚小烂图，
       * 而且因为 S.qr 一开始就"有值了"，真正的大二维码出来前界面看着像卡住。
       */
      const isSquareQr = (w, h) => w >= 100 && h >= 100 && (w / h) >= 0.8 && (w / h) <= 1.25;
      document.querySelectorAll('img').forEach(el => {
        const rc = el.getBoundingClientRect();
        const w = Math.round(rc.width), h = Math.round(rc.height);
        const src = String(el.src || '');
        const isQr = src.startsWith('data:image') || /qrcode|qr/i.test(el.className || '');
        if (!src || !isQr) return;
        if (src.length < 1200) return;                        // 小图标 / 占位图不算
        if (!isSquareQr(w, h)) return;                        // 非正方形 → 不是二维码
        const score = w * h;
        if (!best || score > best.score) best = { src, w, h, score };
      });
      if (best && best.src) return { kind: 'img', src: best.src, w: best.w, h: best.h };
      const cv = document.querySelector('canvas');
      if (cv && isSquareQr(cv.width, cv.height)) {
        try { return { kind: 'canvas', src: cv.toDataURL('image/png'), w: cv.width, h: cv.height }; } catch (e) {}
      }
      return { kind: 'loading', text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 120) };
    })()`, { timeoutMs: 5000 });
    return r || null;
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/** 读登录页当前状态文字（比看 cookie 可靠：扫码/待确认/成功 都有明确文案） */
async function grabPageState(port, reuseSend = null) {
  let s = null;
  if (!reuseSend) {
    try { s = await attach(port, { targetId: S?.tabId || null, urlMatch: /cbg\.163\.com/ }); } catch { return null; }
  }
  const send = reuseSend || s.send;
  try {
    const r = await evaluate(send,
      `(() => {
        const text = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 400);
        const inputs = [...document.querySelectorAll('input')];
        // 将军令 / 密保卡 输入框：maxlength=6 最常见，其次看 placeholder/name/id 里的关键词。
        // 只靠文字里的「将军令」会误判——未扫码的登录页文案本身就有「网易大神将军令扫一扫」。
        const otp = inputs.find(i => Number(i.maxLength) === 6)
          || inputs.find(i => /将军令|动态密码|密保/.test((i.placeholder || '') + (i.name || '') + (i.id || '') + (i.className || '')));
        const btn = [...document.querySelectorAll('button,[class*=btn],[class*=Btn],[class*=button]')]
          .find(b => /^\\s*(确认|确定|提交|下一步)\\s*$/.test(((b.innerText || b.textContent) || '').trim()));
        return {
          url: location.href,
          text,
          otpVisible: !!otp && otp.offsetParent !== null,
          mibaoInput: !!otp,
          mibaoBtn: !!btn,
          mibaoText: /将军令|动态密码|密保卡/.test(text),
        };
      })()`,
      { timeoutMs: 4000 });
    return r || null;
  } catch { return null; } finally { try { s.close(); } catch { /* 忽略 */ } }
}

/**
 * 直接问二维码状态（判断"到底扫了没"最可靠的信号）。
 * 登录页每 2 秒请求一次 q.reg.163.com/services/ngxqrcodeauthstatus?uuid=…，
 * 这里在**页面上下文里**用 JSONP 问同一接口：node 直连该域会超时（实测），页面内可达。
 * 实测返回：{"retCode":"408"} = 二维码尚未扫描；非 408 即已扫到（等手机确认）。
 */
async function qrState(send) {
  try {
    const r = await evaluate(send, `(async () => {
      const rs = performance.getEntriesByType('resource').map(e => e.name).filter(n => /qrcodeauthstatus/i.test(n));
      const m = rs.length ? /[?&]uuid=([0-9a-zA-Z]+)/.exec(rs[rs.length - 1]) : null;
      const uuid = m ? m[1] : '';
      if (!uuid) return { uuid: '', retCode: '' };
      const resp = await new Promise(res => {
        const cb = 'cbq' + Date.now() + Math.floor(Math.random() * 1e4);
        window[cb] = d => { try { delete window[cb]; } catch (e) {} res(d); };
        const sc = document.createElement('script');
        sc.src = 'https://q.reg.163.com/services/ngxqrcodeauthstatus?uuid=' + uuid + '&product=cbg&callback=' + cb;
        sc.onerror = () => res({ err: 'script_error' });
        document.body.appendChild(sc);
        setTimeout(() => res({ err: 'timeout' }), 5000);
      });
      return { uuid, retCode: String((resp && (resp.retCode || resp.code)) || ''), raw: resp };
    })()`, { timeoutMs: 9000 });
    return r || null;
  } catch { return null; }
}

/**
 * 把「二维码状态」结果落到会话对象上（不阻塞轮询）。
 * 163 实测：408=尚未扫描；400/404=已失效/已过期；200/409=已扫（待手机点确认 / 已确认）。
 * 踩坑（2026-12-23）：以前把「非 408/400」一律当成"已扫码"→ 二维码过期(404) 也被当成已扫，
 * 于是立刻触发确认、拿到「登陆过期」，弹框莫名其妙变红。
 */
function applyQrProbe(owner, qp, pageText) {
  if (!owner || !qp) return;
  const code = String(qp.retCode || '');
  if (!code) return;
  owner.qrProbe = qp;
  const dead = /^(400|404)$/.test(code) || /二维码已失效|二维码已过期/.test(String(pageText || ''));
  const scannedCode = /^(200|201|202|409)$/.test(code);
  if (dead) {
    owner.qrDead = true;
    owner.sawScanned = false;                    // 过期不算扫过码，交给自动换新码
    dlog('probe: 二维码已失效 code=', code);
  } else if (scannedCode) {
    if (!owner.sawScanned) { owner.sawScanned = true; owner.sawScannedAt = Date.now(); }
    dlog('poll: 二维码状态=', code, '页面=', String(pageText || '').slice(0, 80));
  }
}

/**
 * 后台探一次二维码状态（节流 2.5 秒、同一时刻只有一发在飞）。
 * 用**自己的 CDP 会话**，不占用主轮询那条连接 —— 探测再慢也不拖住 poll 的响应。
 */
function probeQrState(owner, pageText) {
  if (!owner || owner.qrStateBusy) return;
  if (owner.qrProbeAt && Date.now() - owner.qrProbeAt < 2500) return;
  owner.qrProbeAt = Date.now();
  owner.qrStateBusy = true;
  (async () => {
    let s = null;
    try {
      s = await attach(owner.port, { targetId: owner.tabId || null, preferCbg: true });
      const qp = await qrState(s.send).catch(() => null);
      if (S === owner) applyQrProbe(owner, qp, pageText);   // 会话已换人 → 结果作废
    } catch { /* 探测失败不影响主流程 */ }
    finally { try { s && s.close(); } catch { /* 忽略 */ } owner.qrStateBusy = false; }
  })();
}

function classifyPage(st) {
  const t = String(st?.text || '');
  const u = String(st?.url || '');
  // 扫码确认成功后官方页面会直接跳到"我的藏宝阁"首页（导航出现账号名 / 我是买家 / 站内信），
  // 页面里并没有「登录成功」这几个字。以前只认文字，导致明明已登录还一直当 waiting，
  // 反复重试确认并把好不容易拿到的 cookie 判失败清掉（踩坑 2026-11-30）。
  const homeLike = /我是买家|我是卖家|我的藏宝阁|站内信|全服搜索/.test(t);
  if (homeLike && !/show_login/.test(u)) return 'success';
  if (/登录成功|已成功登录|正在跳转|登录已完成/.test(t)) return 'success';
  if (/扫码成功|扫描成功|请在手机上确认|请在手机端确认|请在手机上点击确认|确认登录/.test(t)) return 'scanned';
  return 'waiting';
}

/**
 * 将军令二次验证页：扫码成功后，如果账号开启了将军令（梦幻号基本都开），
 * 官方页面会跳到「请输入将军令的动态密码」+ 6 位输入框 + 确认按钮。
 * 踩坑（2026-11-26 实测）：之前完全没有这一步识别，扫码后页面停在这个页，
 * 我们却一直在等"登录成功"，于是界面永远显示「已扫码，请确认登录」。
 */
function isMibaoPage(st) {
  if (!st) return false;
  // 必须以「验证码输入框」为准；文字里的「将军令」未扫码的登录页也有，不能用
  if (!st.mibaoInput) return false;
  if (st.otpVisible === false) return false;          // 输入框存在但被隐藏（还在扫码态）
  return !!(st.mibaoBtn || st.mibaoText);
}
/** 动态密码输错时页面的提示 */
function mibaoErrorOf(st) {
  const t = String(st?.text || '');
  if (/动态密码错误|将军令.*错误|验证码错误|请输入正确的/.test(t)) return '动态密码不正确，请重新输入（将军令每 30 秒换一次）';
  return '';
}

/** 复用仍然活着的登录浏览器（重启服务/关掉控制台后，用户的扫码进度不丢） */
async function adoptExisting() {
  try {
    const r = await fetch(`http://127.0.0.1:${LOGIN_PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const tabs = await listTargets(LOGIN_PORT);
    const loginTab = tabs.find(t => t.type === 'page' && /show_login/.test(t.url || ''));
    if (!loginTab) return null;
    for (const t of tabs) {
      if (t.type === 'page' && t.id !== loginTab.id && /cbg\.163\.com/.test(t.url || '')) await closeTarget(LOGIN_PORT, t.id);
    }
    return loginTab;
  } catch { return null; }
}

function kill(closeAdopted = false) {
  if (!S) return;
  const adopted = S.adopted;
  const port = S.port;
  try { S.child && S.child.kill(); } catch { /* 忽略 */ }
  S = null;
  // 复用的浏览器没有子进程句柄；只有在"确认登录成功/清除凭证"时才关掉它。
  // 用户点「取消」只是关弹框，不能把已经扫过的登录进度一起关掉（否则又得重新扫码）。
  if (adopted && port && closeAdopted) closeBrowser(port);
}

async function closeBrowser(port) {
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise(r => { ws.addEventListener('open', r); setTimeout(r, 2000); });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    setTimeout(() => { try { ws.close(); } catch { /* 忽略 */ } }, 800);
  } catch { /* 忽略 */ }
}

/**
 * 清掉 Chrome 在登录 profile 里囤的"组件包"垃圾目录。
 * 2026-12-23 实测：login-profile 涨到 260MB，其中 optimization_guide_model_store 41MB、
 * component_crx_cache 38MB、WasmTtsEngine 24MB、Safe Browsing 18.5MB、CertificateRevocation 8MB…
 * 这些都是 Chrome 后台组件更新的缓存，扫码登录完全用不到，却让每次启动都做大量磁盘 IO
 * （用户感受就是「加载二维码很慢 + 整个系统卡」）。配合上面 --disable-component-update 一起用。
 */
const PROFILE_JUNK = [
  'optimization_guide_model_store', 'component_crx_cache', 'WasmTtsEngine', 'Safe Browsing',
  'CertificateRevocation', 'extensions_crx_cache', 'GrShaderCache', 'ShaderCache',
  'ActorSafetyLists', 'ZxcvbnData', 'OptimizationHints', 'segmentation_platform',
  'Subresource Filter', 'SafetyTips', 'TrustTokenKeyCommitments', 'PKIMetadata',
  'hyphen-data', 'WidevineCdm', 'BrowserMetrics-spare.pma', 'CrashpadMetrics-active.pma',
];
function pruneProfile() {
  let freed = 0;
  for (const name of PROFILE_JUNK) {
    const p = path.join(PROFILE, name);
    try {
      if (!fs.existsSync(p)) continue;
      const st = fs.statSync(p);
      if (st.isDirectory()) freed += dirSize(p);
      else freed += st.size;
      fs.rmSync(p, { recursive: true, force: true });
    } catch { /* 被占用就下次再说，不影响启动 */ }
  }
  if (freed > 5 * 1024 * 1024) dlog('pruneProfile: 清理 profile 垃圾 ' + Math.round(freed / 1048576) + 'MB');
  return freed;
}
function dirSize(dir) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      try { n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
  return n;
}

/** 打开登录浏览器（headless 无窗口；mode='window' 则显示窗口），立即返回，不等二维码 */
export async function startLogin({ mode = 'headless', force = false } = {}) {
  if (!force) _qrRestartAt = 0;                // 用户主动发起的登录：允许"没二维码就自动重开"再生效
  if (S && !force) {
    // 复用前先确认那个浏览器还活着：否则会把"已经死掉的会话"再交给界面，
    // 弹框里就是一张过期二维码 + 永远等不到结果（踩坑 2026-11-30）。
    let alive = false;
    try { const r = await fetch(`http://127.0.0.1:${S.port}/json/version`, { signal: AbortSignal.timeout(1500) }); alive = r.ok; } catch { alive = false; }
    if (alive) return { ok: true, reused: true, port: S.port, mode: S.mode, qr: S.qr, pending: !S.qr };
    dlog('startLogin: 旧会话浏览器已退出，重开');
    kill();
  }
  kill();
  const exe = findExe();
  if (!exe) return { ok: false, error: '本机没找到 Chrome/Edge，无法扫码登录。' };

  // 端口上已经有登录浏览器（服务重启过 / 控制台被关了又开）→ 直接接管，不重开新窗口、不换新二维码
  const adopt = await adoptExisting();
  if (adopt) {
    S = {
      child: null, port: LOGIN_PORT, mode, tabId: adopt.id, qr: null, startedAt: Date.now(),
      baseNames: null, baseCookies: null, confirmTries: 0, sawScanned: false, sawScannedAt: 0, lastTryAt: 0,
      initialChecked: false, failAt: 0, miss: 0, deadRestarted: false,
      lastError: '', phase: '', roleHint: '', sawRoles: false, roleCheckAt: 0, roleDone: false,
      restarted: true, adopted: true,
    };
    const qr0 = await grabQr(LOGIN_PORT).catch(() => null);
    if (qr0 && qr0.src) S.qr = qr0.src;
    return { ok: true, adopted: true, port: LOGIN_PORT, mode, qr: S.qr, pending: !S.qr };
  }

  try { fs.mkdirSync(PROFILE, { recursive: true }); } catch { /* 忽略 */ }
  // 清掉上次被强制结束时残留的 profile 锁，否则新实例会启动后立刻退出
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try { fs.rmSync(path.join(PROFILE, f), { force: true }); } catch { /* 忽略 */ }
  }
  pruneProfile();
  const args = [
    `--remote-debugging-port=${LOGIN_PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--user-agent=${REAL_UA}`,
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--window-size=520,780',
    // ↓ 2026-12-23 提速：Chrome 默认会在后台偷偷下载/更新一大堆"组件包"
    //   （optimization_guide_model_store 41MB、component_crx_cache 38MB、WasmTtsEngine 24MB、
    //    Safe Browsing 18MB…），一启动就是几百 MB 磁盘 IO + 网络，整机跟着卡、二维码也出得慢。
    //   扫码登录只用一个登录页，这些统统关掉。
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--disable-breakpad',
    '--no-pings',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-features=Translate,OptimizationHints,OptimizationTargetPrediction,OptimizationGuideModelDownloading,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,CertificateTransparencyComponentUpdater,AutofillServerCommunication,SegmentationPlatformModelDownloader',
  ];
  if (mode !== 'window') args.push('--headless=new');
  args.push(LOGIN_PAGE);

  // detached + unref：登录浏览器必须比"发起启动的那次请求/控制台"活得久，
  // 否则控制台一关它就跟着退出，用户扫码时就报"登录会话已结束"
  const child = spawn(exe, args, { stdio: 'ignore', detached: true, windowsHide: true });
  try { child.unref(); } catch { /* 忽略 */ }
  child.on('exit', () => { if (S && S.child === child) { S.deadAt = Date.now(); S.child = null; } });
  const T0 = Date.now();
  const up = await portUp(LOGIN_PORT);
  if (!up) { try { child.kill(); } catch { /* 忽略 */ } return { ok: false, error: '登录浏览器启动失败（调试端口未就绪）' }; }
  dlog('startLogin: 浏览器端口就绪', (Date.now() - T0) + 'ms');

  // 不再额外 openTab：启动参数已经打开了登录页，再开一张只会多出一张 uuid 不同的二维码
  const tabId = await pickLoginTab(LOGIN_PORT);
  S = {
    child, port: LOGIN_PORT, mode, tabId, qr: null, startedAt: Date.now(),
    baseNames: null, baseCookies: null, confirmTries: 0, sawScanned: false, sawScannedAt: 0, lastTryAt: 0,
    initialChecked: false, failAt: 0, lastError: '', miss: 0, deadRestarted: false,
    phase: '', roleHint: '', sawRoles: false, roleCheckAt: 0, roleDone: false, restarted: false,
  };

  // 尝试短暂等一下二维码（通常 1~3 秒就有），拿不到就交给前端轮询
  // 2026-12-23：① 轮询间隔 600ms → 250ms；② 最多只等 ~1.5 秒就返回（pending），
  // 别让"打开登录页"这个请求挂在那儿 5 秒 —— 前端拿到 pending 后会立刻轮询取码
  // （现在一次 poll 只要 20~50ms），弹框能更快把二维码显示出来。
  for (let i = 0; i < 6; i++) {
    const qr = await grabQr(LOGIN_PORT).catch(() => null);
    if (qr && qr.src) {
      dlog('startLogin: 二维码就绪', (Date.now() - T0) + 'ms');
      S.qr = qr.src;
      return { ok: true, port: LOGIN_PORT, mode, qr: qr.src, w: qr.w, h: qr.h };
    }
    await sleep(250);
  }
  dlog('startLogin: 二维码未就绪（超时交给轮询）', (Date.now() - T0) + 'ms');
  return { ok: true, port: LOGIN_PORT, mode, qr: null, pending: true };
}

/**
 * 用浏览器里的登录 cookie 做权威确认：先让 CGI 站落会话 cookie → 取 cookie 落盘 → 调 1 个真实接口。
 *
 * 踩坑（2026-11-25）：H5 扫码页只写 .163.com / xyq-web 域的 cookie，
 * 而 recommend.py 在 xyq.cbg.163.com 下，必须先访问一次该站让它写自己的会话 cookie，
 * 否则拿到的 cookie 请求接口一律返回 SESSION_TIMEOUT（看起来像"登录没生效"）。
 */
async function confirmLogin(preferServerId = null) {
  const api = await import('./api.mjs');
  const port = S?.port;
  let last = '';
  let roleInfo = null;
  // 最多 3 轮：扫码回调有延迟，且 H5 站的登录态要先落到 CGI 站（xyq.cbg.163.com）才生效
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (port) {
        // 1) 关键一步：官方扫码确认后还必须**选定区服角色**（chose_role）会话才算建立。
        //    先看登录页有没有出现角色列表，有就点第一个；没有再用接口兜底。
        const roles = await grabRoles(port);
        if (roles.kind === 'list' && roles.items.length) {
          S.phase = 'choosing';
          S.roleHint = `已扫码，正在自动选择区服角色（${roles.items[0].text}）…`;
          const clicked = await clickRole(port, 0);
          if (!clicked) {
            roleInfo = await choseRoleByApi(port, preferServerId).catch(() => null);
          }
          await sleep(2500);
        } else if (roles.kind === 'norole') {
          S.roleHint = '这个账号下没有可交易角色，请换账号';
        }
        // 2) 交叉到 CGI 站：把 .163.com / xyq-web 域的登录 token 换成本站会话 cookie
        let cgiTab = null;
        try { cgiTab = await openTab(port, 'https://xyq.cbg.163.com/'); } catch { /* 忽略 */ }
        await sleep(attempt === 1 ? 2500 : 4000);
        // 用完就关，别让标签页堆积（多标签是"扫了没反应"的来源）
        if (cgiTab && cgiTab.id) await closeTarget(port, cgiTab.id).catch(() => {});
      }
      // save:false —— 扫码过程中的 cookie 还是匿名态，不能落盘覆盖本机原有的有效凭证；
      // 真正登录成功时下面会 persistSession() 显式落盘。
      await api.refreshCookie({ preferBrowser: true, force: true, cdp: port, save: false });
    } catch (e) {
      last = e.message || '取不到登录 cookie';
      if (attempt < 3) { await sleep(2000); continue; }
      return { ok: true, loggedIn: false, error: last, tries: attempt };
    }
    const r = await api.probeLogin({ force: true });
    if (r.loggedIn) {
      try { api.persistSession(); } catch { /* 忽略：落盘失败不影响本次会话 */ }
      const info = api.cookieInfo();
      // 区分"这次真的扫码登录成功"与"本来本机凭证就有效"：
      // 后者若也报「登录成功」，用户想换账号时会一头雾水（点登录就显示成功但账号没变）。
      const scannedThisTime = !!(S && (S.sawScanned || S.sawRoles || S.mibao || S.phase === 'choosing'));
      kill(true);         // 登录成功：可以收掉登录浏览器了（凭证已落盘，后续不用它）
      return {
        ok: true, loggedIn: true, phase: 'done', cookie: info, role: roleInfo,
        viaSaved: !scannedThisTime,
        msg: scannedThisTime
          ? '登录成功，凭证已保存到本机'
          : '已登录：本机已保存的凭证仍然有效（无需扫码）。如需换账号，请先点右上角徽章清除本机凭证再登录。',
      };
    }
    // 带上服务端 code（SESSION_TIMEOUT / 登陆过期 …）：下游的「软失败」判定要看它
    last = (r.code ? String(r.code) + '：' : '') + (r.error || '接口未返回成功');
    // 有角色但探活失败 → 再试一次接口选定角色（页面点击可能没触发 vuex action）。
    // 每次尝试都试：PC 站登录页的类名是哈希的，页面点击选角色基本不可靠，接口选定最稳。
    if (port && attempt <= 2) {
      roleInfo = await choseRoleByApi(port, preferServerId).catch(() => null);
      if (roleInfo?.ok) { S.roleHint = '已选定角色：' + (roleInfo.nickname || roleInfo.roleid || ''); await sleep(1500); }
    }
    if (attempt < 3) await sleep(2000);
  }
  // 三轮都没通过：清掉内存里的失效 cookie，但**不删本机凭证文件**。
  // 踩坑（2026-11-30）：开窗 3 秒后会自动静默确认一次，那时浏览器还是匿名态、必然失败；
  // 以前这里 dropDisk:true 会把本机已有的有效凭证一起删掉 → 用户"扫了很多次"后凭证反复丢失。
  try { api.invalidateCookie({ dropDisk: false }); } catch { /* 忽略 */ }
  return { ok: true, loggedIn: false, error: last, tries: 3, role: roleInfo };
}

/**
 * 读取登录页/选角色页的角色列表。
 * 官方流程（show-login.js 实测）：扫码确认 → login/login_by_qrcode → 显示角色列表 →
 * **必须点选一个角色**（内部调 chose_role?roleid=&serverid=）会话才算真正建立。
 * 不点选的话 cookie 看着有，接口却一直 SESSION_TIMEOUT —— 这就是"扫完码一直卡住"的根因。
 */
export async function grabRoles(port, reuseSend = null) {
  let s = null;
  if (!reuseSend) {
    // 优先登录页那个标签（扫码后角色列表就渲染在这一页）
    try { s = await attach(port, { targetId: S?.tabId || null, urlMatch: /show_login/ }); }
    catch { try { s = await attach(port, { targetId: S?.tabId || null, preferCbg: true }); } catch { return { kind: 'absent', items: [] }; } }
  }
  const send = reuseSend || s.send;
  try {
    const r = await evaluate(send, `(() => {
      const box = [...document.querySelectorAll('[class*="roleItem"]')];
      const items = box.map((el, i) => ({
        i,
        text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      })).filter(x => x.text);
      const t = (document.body.innerText || '').replace(/\\s+/g, ' ');
      const noRole = /账号下无角色/.test(t);
      const choosing = /选择其他区服角色|请选择角色|选择角色/.test(t);
      return { count: items.length, items, noRole, choosing, url: location.href };
    })()`, { timeoutMs: 4000 });
    if (!r) return { kind: 'absent', items: [] };
    if (r.noRole) return { kind: 'norole', items: [], url: r.url };
    if (r.count > 0) return { kind: 'list', items: r.items, url: r.url };
    return { kind: r.choosing ? 'choosing' : 'absent', items: [], url: r.url };
  } catch { return { kind: 'absent', items: [] }; } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/** 点选第 idx 个角色（0 起）。页面监听 mousedown/focus/click，三个事件都派发一遍最稳 */
async function clickRole(port, idx = 0) {
  let s = null;
  try { s = await attach(port, { urlMatch: /show_login/ }); }
  catch { try { s = await attach(port, { preferCbg: true }); } catch { return false; } }
  try {
    const r = await evaluate(s.send, `(() => {
      const list = [...document.querySelectorAll('[class*="roleItem"]')];
      const el = list[${idx}];
      if (!el) return false;
      const target = el.querySelector('div[tabindex], [class*="itemWrap"]') || el;
      for (const type of ['mousedown', 'mouseup', 'focus', 'click']) {
        try { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })); } catch (e) {}
      }
      try { target.click && target.click(); } catch (e) {}
      return true;
    })()`, { timeoutMs: 10000 });
    return !!r;
  } catch { return false; } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/**
 * 直接调 chose_role 接口兜底：从 get_role_list 拿角色，再选定。
 * GET/POST 都实测有效（路径 https://xyq-web.cbg.163.com/cgi/api/chose_role）。
 */
export async function choseRoleByApi(port, preferServerId = null) {
  let s = null;
  try { s = await attach(port, { urlMatch: /show_login/ }); }
  catch { try { s = await attach(port, { preferCbg: true }); } catch { return { ok: false, error: '页面不可用' }; } }
  try {
    const r = await evaluate(s.send, `(async () => {
      const base = location.origin + '/cgi/api/';
      const j = async (u, o) => { const r = await fetch(u, o || {}); try { return await r.json(); } catch (e) { return null; } };
      // 1) 先确认 urs 已登录
      const info = await j(base + 'get_login_info?client_type=web');
      const li = (info && (info.login_info || {})) || {};
      const ursOk = !!info && Number(info.status) === 1 && li.is_login !== false && !/not login/i.test(info.msg || '');
      if (!ursOk) return { ok: false, stage: 'urs', info };
      // 2) 角色列表：不同账号可能需要 serverid，两个都试
      let list = await j(base + 'get_role_list');
      const pickList = (x) => x && (x.role_list || x.roles || x.data || (Array.isArray(x.list) ? x.list : null));
      let roles = pickList(list);
      if (!roles || !roles.length) {
        list = await j(base + 'get_role_list?serverid=0');
        roles = pickList(list);
      }
      if (!roles || !roles.length) return { ok: false, stage: 'list', info, list };
      const want = ${JSON.stringify(preferServerId)};
      const pick = (want && roles.find(x => Number(x.serverid || x.server_id) === Number(want))) || roles[0];
      const roleid = pick.roleid ?? pick.role_id ?? pick.id;
      const serverid = pick.serverid ?? pick.server_id;
      // 3) 选定角色（这一步才真正建立会话）：先 GET，失败再 POST 表单，两种都实测过
      let done = await j(base + 'chose_role?roleid=' + encodeURIComponent(roleid) + '&serverid=' + encodeURIComponent(serverid));
      const bad = (x) => !x || (Number(x.status) !== 1 && !/^(0|200)$/.test(String(x.status)));
      if (bad(done)) {
        const body = new URLSearchParams({ roleid: String(roleid), serverid: String(serverid) });
        done = await j(base + 'chose_role', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      }
      return { ok: true, roleid, serverid, nickname: pick.nickname || pick.role_name || '', chosen: done };
    })()`, { timeoutMs: 25000 });
    return r || { ok: false, error: '页面脚本无返回' };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

/** 重新抓一次二维码（过期时用）：重载登录页拿全新 uuid，比复用旧图可靠 */
export async function refreshQr() {
  if (!S) return startLogin({});
  const port = S.port;
  const alive = async () => {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
  };
  if (!(await alive())) return startLogin({ mode: S.mode, force: true });
  try {
    const s = await attach(S.port, { targetId: S.tabId || null, preferCbg: true });
    try { await s.send('Page.enable'); await s.send('Page.reload', { ignoreCache: true }); } finally { s.close(); }
  } catch { /* 忽略，下面照样尝试抓图 */ }
  // 新码一般 2~4 秒才生成；多试几轮，别急着杀浏览器重启
  // （踩坑 2026-11-30：以前抓不到就直接 startLogin(force)，旧浏览器被杀、新浏览器起不来 →
  //   S 变 null、端口空着，界面上就变成"会话已结束/一直不动"）
  for (let i = 0; i < 5; i++) {
    await sleep(i === 0 ? 2200 : 1200);
    if (!S) return { ok: false, error: '登录会话已结束，请重新点登录' };
    const qr = await grabQr(S.port).catch(() => null);
    if (qr && qr.src) {
      S.qr = qr.src; S.failAt = 0; S.confirmTries = 0; S.lastTryAt = 0;
      S.sawScanned = false; S.sawScannedAt = 0; S.qrDead = false; S.autoRefreshAt = 0;
      S.baseCookies = null; S.baseNames = null;     // 换码后重新建立 cookie 基线
      S.startedAt = Date.now();                     // 重置倒计时：新码重新计时
      dlog('refreshQr: 换新码成功');
      return { ok: true, qr: qr.src, refreshed: true };
    }
  }
  if (!(await alive())) return startLogin({ mode: S.mode, force: true });
  return { ok: false, error: '新二维码没加载出来，稍后点「点击刷新」再试，或改用浏览器窗口登录' };
}

/** 手动重试一次确认（界面上「我已扫码，再确认一次」） */
export async function retryConfirm() {
  if (!S) return { ok: false, loggedIn: false, phase: 'closed', error: '登录会话已结束，请重新点登录' };
  S.failAt = 0;
  S.confirmTries = 0;
  const done = await confirmLogin();
  if (done.loggedIn) return done;
  S.lastError = done.error;
  return { ok: true, loggedIn: false, active: true, phase: 'failed', qr: S.qr, error: done.error, canRetry: true };
}

/**
 * 轮询（前端每 1.5 秒调一次）。返回统一的 phase，前端只按 phase 渲染，绝不再"永远卡在正在确认"：
 *   waiting   等待扫码
 *   scanned   已扫码，等手机确认
 *   failed    确认失败 —— 带服务端原因，可点「再确认一次」/「重新生成二维码」
 *   expired   二维码过期
 *   done      登录成功（此时凭证已落盘、登录浏览器已关闭）
 *   closed    会话已结束
 *
 * 触发确认的条件（三个任一）：
 *   1) 出现强登录 cookie（去掉 NTES_SESS 这类匿名态也有的名字）；
 *   2) 相对本次开窗的 baseline 出现了新的非匿名 cookie（扫码成功必然新增）；
 *   3) 登录页文字变成「扫码成功 / 登录成功」。
 */
let _pollInFlight = null;
/**
 * 前端每 1.5 秒问一次；如果上一轮还没回来（CDP 慢、网络慢），**复用同一发**，
 * 不允许多发并行去打 CDP / 登录页。
 * 踩坑（2026-12-23）：实测日志里同一秒出现 6~8 个 /api/login/poll，每个都独立 attach CDP +
 * 抓二维码 + 探状态 → 登录浏览器和整个 Node 服务被打满，用户感受就是「点开登录整机发卡」。
 */
export function pollLogin() {
  if (_pollInFlight) return _pollInFlight;
  _pollInFlight = pollLoginInner()
    .catch(e => ({ ok: false, loggedIn: false, phase: 'failed', error: String((e && e.message) || e) }))
    .finally(() => { _pollInFlight = null; });
  return _pollInFlight;
}

async function pollLoginInner() {
  if (!S) return { ok: true, loggedIn: false, active: false, phase: 'closed', msg: '登录会话已结束，请重新点登录' };
  const owner0 = S;      // 本轮轮询所属的会话对象（S 被置空后仍可从中取后台确认结果）

  // 浏览器意外退出（headless 偶发崩溃、或被杀）→ 自动重开一次，别让界面误以为"扫码无反应"
  if (!S.child && !S.restarted && Date.now() - (S.deadAt || 0) < 120000) {
    S.restarted = true;
    const again = await startLogin({ mode: S.mode, force: true }).catch(() => null);
    if (again && again.ok) {
      if (S) { S.restarted = true; }
      return { ok: true, loggedIn: false, active: true, phase: 'waiting', qr: again.qr,
        elapsed: 0, leftSec: 180, hint: '登录窗口意外退出，已自动重新打开，请重新扫一次二维码', qrCode: '' };
    }
  }

  // 一次 attach 复用给本轮所有读取：以前每一步都单独连一次 CDP，
  // 首次轮询要 19 秒（界面就像卡死），现在压到 1 秒级。
  let sess = null;
  const T0 = Date.now();
  const mark = (n) => { if (process.env.DEBUG_LOGIN) console.error('[poll]', n, (Date.now() - T0) + 'ms'); };
  try { sess = await attach(S.port, { targetId: S.tabId || null, preferCbg: true }); } catch {
    // 锁定的标签被关掉（用户手动操作）→ 退回按 url 选，并重新锁定
    try { sess = await attach(S.port, { preferCbg: true }); S.tabId = sess.targetId || null; } catch { /* 浏览器可能已退出 */ }
  }
  mark('attach');
  // 登录浏览器已经不在（进程退出 / 崩溃 / 端口没了）→ 绝不能继续返回上一帧的旧相位，
  // 否则界面会永远停在「已扫码，请在手机上点击「确认登录」」（踩坑 2026-11-30：实测弹框卡死时
  // 17320 端口上的 Chrome 已经没了，但轮询还在返回 phase=scanned）。
  if (!sess) {
    S.miss = (S.miss || 0) + 1;
    if (S.miss < 2) {
      // 第一次连不上可能只是抖动：先给个"正在检查"的提示（返回旧相位会让界面看着卡死）
      return {
        ok: true, loggedIn: false, active: true, phase: S.sawScanned ? 'scanned' : 'waiting',
        qr: S.qr, elapsed: Math.round((Date.now() - S.startedAt) / 1000), leftSec: 600,
        hint: '登录浏览器响应异常，正在自动检查…',
      };
    }
    if (S.miss >= 2) {
      dlog('poll: 登录浏览器不可用 miss=', S.miss, 'deadRestarted=', !!S.deadRestarted);
      if (!S.deadRestarted) {
        S.deadRestarted = true;
        const again = await startLogin({ mode: S.mode, force: true }).catch(e => ({ ok: false, error: e.message }));
        if (again && again.ok) {
          return {
            ok: true, loggedIn: false, active: true, phase: 'waiting', qr: again.qr,
            elapsed: 0, leftSec: 600,
            hint: '登录浏览器已退出，已自动重新打开并换了一张新二维码，请重新扫一次',
          };
        }
        return {
          ok: true, loggedIn: false, active: true, phase: 'failed', canRetry: false, needRestart: true,
          error: '登录浏览器已退出，且自动重开失败（' + ((again && again.error) || '未知原因') + '），请关闭弹框后重新点登录',
        };
      }
      return {
        ok: true, loggedIn: false, active: true, phase: 'failed', canRetry: false, needRestart: true,
        error: '登录浏览器已退出，请关闭弹框后重新点一次登录',
      };
    }
  } else S.miss = 0;
  const send = sess ? sess.send : null;
  const rel = () => { try { sess && sess.close(); } catch { /* 忽略 */ } };
  /**
   * S 被置空后的统一收尾：登录成功的"后台静默确认"是在 confirmLogin 内部先 kill、再由 .then 回填 bgDone，
   * 所以此刻 bgDone 可能还没写 → 必须等一下那个 promise，否则会把成功误报成"登录会话已结束"。
   */
  const afterKill = async () => {
    let d = owner0 && owner0.bgDone;
    if (!(d && d.loggedIn) && owner0 && owner0.bgConfirm) {
      const r = await owner0.bgConfirm.catch(() => null);
      if (r && r.loggedIn) d = r;
    }
    return (d && d.loggedIn) ? d
      : { ok: true, loggedIn: false, active: false, phase: 'closed', msg: '登录会话已结束，请重新点登录' };
  };

  let cookies = [];
  try { cookies = await readCookies(S.port, send); } catch { /* 忽略 */ }
  mark('cookies');

  const qr = await grabQr(S.port, send).catch(() => null);
  mark('qr');
  if (qr && qr.src && qr.src !== S.qr) S.qr = qr.src;

  const names = cookies.map(c => c.name);
  const ckMap = new Map(cookies.map(c => [c.name, String(c.value || '')]));
  if (!S.baseNames) S.baseNames = new Set(names);
  if (!S.baseCookies) S.baseCookies = ckMap;
  const newNames = names.filter(n => !S.baseNames.has(n) && !ANON_COOKIES.test(n));
  const strongHit = names.some(n => STRONG_MARKERS.test(n));
  // 名字不变、值变了（游客 NTES_SESS → 登录后的长会话值）= 扫码确认成功的确凿信号
  let valueChanged = false;
  for (const [n, v] of ckMap) {
    const old = S.baseCookies.get(n);
    if (!VALUE_WATCH.test(n)) continue;
    if (old !== undefined && old !== v && v.length > 6) { valueChanged = true; break; }
  }

  const st = await grabPageState(S.port, send).catch(() => null);
  mark('pageState');
  const pagePhase = classifyPage(st);
  if (pagePhase === 'scanned' && !S.sawScanned) { S.sawScanned = true; S.sawScannedAt = Date.now(); }
  // 二维码状态探测（节流 2.5 秒）：给出明确的"已扫码待确认"反馈，不再让界面干等。
  // 2026-12-23 提速：这一步要在页面里发 JSONP 去 163 问状态，网络慢时能等到 5 秒 →
  // 把整轮 poll 拖住；前端每 1.5 秒问一次 → 请求越堆越多、CDP 被打爆、整机跟着卡。
  // 现在改成**后台跑**（下面 probeQrState），poll 立刻返回；探测结果回来再更新 S.qrProbe/qrDead。
  probeQrState(owner0, String(st?.text || ''));
  const elapsed = Math.round((Date.now() - S.startedAt) / 1000);

  // 二维码迟迟出不来 → 自动重开一次登录浏览器（保底手段）。
  // 实测（2026-12-23）：冷启动 Chrome + 打开登录页 + 页面自己拉二维码接口，
  // 慢的时候要 20~30 秒（probe: 29119ms），以前前端 25 秒就报「二维码没加载出来」，
  // 用户看到的就是"一直加载不出来"。现在前端放宽到 90 秒，这里再加一道自动重开。
  if (!S.qr && elapsed >= 45 && Date.now() - _qrRestartAt > 90000) {
    _qrRestartAt = Date.now();
    dlog('poll: 45 秒仍无二维码，自动重开登录浏览器');
    rel();
    const again = await startLogin({ mode: S.mode, force: true }).catch(() => null);
    if (again && again.ok) {
      return {
        ok: true, loggedIn: false, active: true, phase: 'waiting', qr: again.qr || null,
        elapsed: 0, leftSec: 180,
        hint: again.qr ? '' : '二维码加载较慢，已自动重新打开登录页，请稍候…',
      };
    }
    _qrRestartAt = 0;
    return {
      ok: true, loggedIn: false, active: true, phase: 'failed', canRetry: true, needRestart: true,
      error: '登录浏览器打不开（' + ((again && again.error) || '未知原因') + '），请关闭弹框后重新点登录',
    };
  }

  // 一旦扫过码（或已尝试过确认），二维码就不再是限制条件：手机那边已经确认完，
  // 这时再去刷新二维码只会把登录进度整条弄丢（踩坑 2026-11-30）。
  const leftSec = (S.sawScanned || S.confirmTries > 0) ? 600 : Math.max(0, 180 - elapsed);

  // 将军令二次验证：扫码成功后账号开了将军令 → 页面要求输入 6 位动态密码。
  // 这一阶段绝不能再走"确认登录"（必然 SESSION_TIMEOUT），也不能自动刷新二维码（会打断验证），
  // 直接把 phase=mibao 交给前端弹框，让用户输一次动态密码即可。
  S.mibao = isMibaoPage(st);
  if (S.mibao) {
    if (!S.mibaoLogged) { S.mibaoLogged = true; dlog('poll: 将军令验证页', String(st?.text || '').slice(0, 120)); }
    S.sawScanned = true;
    S.mibaoErr = mibaoErrorOf(st);
    rel();
    return {
      ok: true, loggedIn: false, active: true, phase: 'mibao', qr: S.qr, elapsed, leftSec,
      needMibao: true, mibaoError: S.mibaoErr,
      hint: '已扫码：该账号开启了将军令，请输入 6 位动态密码继续',
    };
  }

  // 已经判失败：5 秒内直接回 failed，别每 1.5 秒重复打账号
  if (S.failAt && Date.now() - S.failAt < 5000) {
    rel();
    return { ok: true, loggedIn: false, active: true, phase: 'failed', qr: S.qr, elapsed,
      error: S.lastError, canRetry: true };
  }

  // 开窗后静默确认一次：可能"本来就已经登录"。
  // 放到后台跑（不 await）：这一步要访问 CGI 站 + 探活，约 10 秒，
  // 以前同步跑会把那一次轮询卡住十几秒，界面看起来就是"卡死"。
  if (!S.initialChecked && elapsed >= 3 && !strongHit && !newNames.length
      && pagePhase === 'waiting' && !S.sawScanned) {
    S.initialChecked = true;
    if (!S.bgConfirm) {
      // 注意：这个后台确认跑着的时候 S 可能被置空（用户点取消 / 换码重开 / **登录成功 kill**），
      // 所以结果一律写到 owner 这个对象引用上（S 置空后 owner 依然可写），
      // 回调里也不再依赖 S 是否还在。踩坑 2026-11-30：以前 .finally 里直接写 S.bgConfirm = null，
      // S 为 null 时抛 TypeError → Node 22 未处理拒绝会**直接把整个服务进程打掉**；
      // 后来改成写 owner.bgDone 但要求 S === owner，结果登录成功 kill 后结果丢失，
      // poll 继续往下走拿 null 的 S 用 → 报 "Cannot set properties of null (setting 'roleDone')"。
      const owner = S;
      owner.bgConfirm = confirmLogin()
        .then(r => { if (r && r.loggedIn) owner.bgDone = r; return r; })
        .catch(() => null)
        .finally(() => { owner.bgConfirm = null; });
    }
  }
  // S 没了只可能是「登录成功已 kill」或「用户取消」：把后台确认的结果取出来返回，绝不拿 null 继续跑
  if (!S) {
    rel();
    return await afterKill();
  }
  if (S.bgDone) { rel(); return S.bgDone; }

  // 能不能去"确认登录"：必须已经出现**扫码/已登录**的迹象。
  // 踩坑（2026-12-23）：游客态 cookie（NTES_SESS / urs_share_login_token）每次加载页面都会换值，
  // 以前把 valueChanged 当信号 → 还没扫码就触发确认 → 接口回「登陆过期」→ 直接被判成登录失败，
  // 弹框一闪就变红（用户看到的就是"二维码登录坏掉了"）。
  const evidence = strongHit || newNames.length > 0 || pagePhase === 'success' || pagePhase === 'scanned' || S.qrConfirmed || S.sawScanned;
  // 角色列表检测（节流 2.5 秒一次）：官方扫码确认后会出现角色列表，
  // 必须点选一个角色会话才建立 —— 出现列表本身也是"该确认了"的信号。
  if (!S.roleDone && (!S.roleCheckAt || Date.now() - S.roleCheckAt > 2500)) {
    S.roleCheckAt = Date.now();
    const roles = await grabRoles(S.port, send).catch(() => null);
    mark('roles');
    // 这段时间后台静默确认可能已经登录成功并把 S kill 掉 → 立马返回结果，别拿 null 的 S 写属性
    if (!S) {
      rel();
      return await afterKill();
    }
    if (roles && roles.kind === 'list' && roles.items.length) {
      S.sawRoles = true;
      S.roleHint = '已扫码，正在自动选择区服角色：' + roles.items[0].text;
    } else if (roles && roles.kind === 'norole') {
      S.roleHint = '这个账号下没有可交易角色';
    }
  }
  const roleEvidence = S.sawRoles;
  // 扫码后如果一直没有任何进展，就主动做一次真实确认（限速 6 秒一次，最多 6 轮）：
  // 以前只要 cookie 名字没新增就永远不触发确认，界面就死停在「已扫码，请点确认」。
  const stallMs = S.sawScanned ? Date.now() - (S.sawScannedAt || Date.now()) : 0;
  const mayTry = S.confirmTries < 6 && Date.now() - (S.lastTryAt || 0) > 6000;
  if ((evidence || roleEvidence || (S.sawScanned && stallMs > 12000)) && mayTry) {
    S.initialChecked = true;
    S.confirmTries += 1;
    S.lastTryAt = Date.now();
    dlog('confirm: 第', S.confirmTries, '次', { evidence, roleEvidence, valueChanged, strongHit, newNames, pagePhase, page: String(st?.text || '').slice(0, 100) });
    const done = await confirmLogin();
    if (done.loggedIn) { rel(); return done; }
    // confirmLogin 内部成功后会把 S kill 掉（收掉登录浏览器）；这里绝不能拿 null 的 S 继续写属性
    if (!S) { rel(); return { ok: true, loggedIn: false, active: false, phase: 'closed', msg: '登录会话已结束，请重新点登录' }; }
    S.roleDone = true;            // 选过角色就不再反复点，避免把账号打爆
    S.sawRoles = false;
    // 把当前所有 cookie 名/值并入基线：否则"浏览过程中正常新增的匿名 cookie"会在下一轮
    // 又触发一次确认，导致根本没扫码就反复报失败（之前界面卡死就是这么来的）
    const nowCk = await readCookies(S.port, send).catch(() => []);
    if (!S) { rel(); return { ok: true, loggedIn: false, active: false, phase: 'closed', msg: '登录会话已结束，请重新点登录' }; }
    S.baseCookies = new Map(nowCk.map(c => [c.name, String(c.value || '')]));
    S.baseNames = new Set(nowCk.map(c => c.name));
    const err = String(done.error || '登录态无效');
    S.lastError = err;
    // SESSION_TIMEOUT / MIBAO 这类是"手机还没点确认"的时序问题，不算致命失败：
    // 保持 scanned 继续等，别一扫码就被判失败（以前扫完立刻显示红色失败就是这个原因）
    // 另外：还没出现扫码迹象（sawScanned / sawRoles）时的确认一律不算失败 —— 那时 confirm 必然回「登陆过期」。
    const neverScanned = !S.sawScanned && !S.sawRoles;
    const soft = neverScanned || /SESSION_TIMEOUT|MIBAO|NOT_LOGIN|NO_COOKIE|未返回成功|未登录|登陆过期|登录过期|cookie/i.test(err);
    dlog('confirm: 失败', { soft, neverScanned, err, tries: S.confirmTries });
    if (!soft || (!neverScanned && S.confirmTries >= 6)) {
      S.failAt = Date.now();
      rel();
      return { ok: true, loggedIn: false, active: true, phase: 'failed', qr: S.qr, elapsed,
        error: err, canRetry: true, tries: S.confirmTries, hint: S.roleHint || '',
        pageText: st?.text ? String(st.text).slice(0, 160) : '' };
    }
    rel();
    return { ok: true, loggedIn: false, active: true, phase: 'scanned', qr: S.qr, elapsed, leftSec,
      hint: '已扫码，正在等待手机点「确认登录」（第 ' + S.confirmTries + ' 次校验未通过：' + err + '）'
        + '。若手机上已经点了确认，请点下方「我已扫码，再确认一次」',
      tries: S.confirmTries,
      pageText: st?.text ? String(st.text).slice(0, 160) : '' };
  }

  rel();
  // 后台静默确认可能刚把 S kill 掉（登录成功）→ 直接返回它的结果
  if (!S) return await afterKill();
  // 二维码过期自动换新：只在**还没扫码**时换。扫码/确认过之后再重载登录页，
  // 会直接把将军令那一步和已确认的登录态一起丢掉（表现为"扫完码一直不动"）。
  if (!S.sawScanned && !S.confirmTries && !S.mibao && ((leftSec <= 0) || S.qrDead) && !S.autoRefreshAt) {
    S.autoRefreshAt = Date.now();
    refreshQr().then(r => {
      if (r && r.qr) { S.qr = r.qr; S.startedAt = Date.now(); S.sawScanned = false; S.qrDead = false; S.qrProbe = null; }
    }).catch(() => { /* 忽略，下一轮用户可手动刷新 */ });
  }
  const scannedHint = S.roleHint || (S.sawScanned ? '已扫码，请在手机上点击「确认登录」；确认后本弹框会自动关闭' : '');
  return {
    ok: true, loggedIn: false, active: true,
    phase: (S.sawRoles || S.roleHint && S.phase === 'choosing') ? 'choosing'
      : (S.sawScanned ? 'scanned' : ((leftSec <= 0 && S.qr) || S.qrDead ? 'expired' : 'waiting')),
    qr: S.qr, elapsed, leftSec,
    hint: scannedHint,
    qrCode: S.qrProbe ? String(S.qrProbe.retCode || '') : '',   // 408=未扫 便于诊断
    text: qr && qr.kind === 'loading' ? qr.text : '',
    pageText: st?.text ? String(st.text).slice(0, 120) : '',
  };
}

/**
 * 提交将军令动态密码：在登录页里填 6 位码并点「确认」，随后轮询会自然走
 * 「登录成功 → 出现角色列表 → 自动选区服角色 → 凭证落盘」。
 * 用原生 setter + input 事件（页面是 Vue，直接改 value 不会被感知）。
 */
export async function submitMibao(code) {
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return { ok: false, error: '请输入 6 位数字将军令动态密码' };
  if (!S) return { ok: false, error: '登录会话已结束，请关闭弹框重新点登录' };
  let s = null;
  try { s = await attach(S.port, { targetId: S.tabId || null, urlMatch: /show_login/ }); }
  catch {
    try { s = await attach(S.port, { preferCbg: true }); S.tabId = s.targetId || S.tabId; }
    catch { return { ok: false, error: '登录浏览器已关闭，请关闭弹框重新点登录' }; }
  }
  try {
    const r = await evaluate(s.send, `(() => {
      const inp = [...document.querySelectorAll('input')].find(i => Number(i.maxLength) === 6)
               || [...document.querySelectorAll('input')].find(i => /将军令|动态密码|密保/.test((i.placeholder || '') + (i.name || '') + (i.id || '')))
               || document.querySelector('input[type=text]');
      if (!inp) return { ok: false, error: '页面上没找到将军令输入框（可能已完成验证）' };
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(c)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      // 提交按钮：可能是 <button>，也可能是 c-button/a/div 之类的组件
      const btn = [...document.querySelectorAll('button,[class*=btn],[class*=Btn],[class*=button]')]
        .find(b => /^\\s*(确认|确定|提交|下一步)\\s*$/.test(((b.innerText || b.textContent) || '').trim()));
      if (!btn) return { ok: false, error: '页面上没找到「确认」按钮' };
      btn.click();
      return { ok: true, value: inp.value };
    })()`, { timeoutMs: 8000 });
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '提交动态密码失败' };
    // 提交后重置计时与基线：二维码倒计时重新算，cookie 基线清空以便立刻识别到新会话
    S.startedAt = Date.now(); S.qrProbeAt = 0; S.baseNames = null;
    S.baseCookies = null; S.lastTryAt = 0;
    S.failAt = 0; S.confirmTries = 0; S.roleDone = false; S.sawScanned = true; S.sawScannedAt = Date.now();
    S.mibao = false; S.mibaoErr = '';
    await sleep(1200);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally { try { s && s.close(); } catch { /* 忽略 */ } }
}

export function cancelLogin() { kill(); return { ok: true }; }

export function loginSessionInfo() {
  if (!S) return { active: false };
  return { active: true, mode: S.mode, port: S.port, waitingSec: Math.round((Date.now() - S.startedAt) / 1000) };
}

/** 进程退出时兜底清理，避免留下孤儿浏览器 */
export function disposeLogin() { kill(); }
