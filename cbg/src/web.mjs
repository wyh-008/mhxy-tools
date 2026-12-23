/**
 * 藏宝阁查询 —— 本地网页服务（v2）
 *
 * 与 v1 的区别：不再"把全服数据拉回本地再筛"，而是
 *   1) 区服 + 角色等级区间下推到服务端（这两个参数服务端真认）；
 *   2) 服务器 × 等级档分片，顶格自动二分，保证每片能翻到底；
 *   3) 全服走本地缓存（后台扫描累积），秒出。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFabaoConfig } from './fabao-config.mjs';
import { refreshCookie, cookieInfo, clearLogin, resetTrip, setRate, tripped, guardStatus } from './api.mjs';
import { sessionInfo } from './session.mjs';
import { startLogin, refreshQr, pollLogin, retryConfirm, cancelLogin, disposeLogin, submitMibao } from './login.mjs';
import { SAFE as GUARD_SAFE, safeConcurrency } from './guard.mjs';
import { ensureBrowser, loginState, gotoLoginPage, probeLoggedIn, LAUNCH_PORT } from './browser.mjs';
import { openInBrowser } from './open.mjs';
import { LEVEL_BANDS, createJob, runScan, jobPublic, loadCache, saveCache, mergeIntoCache } from './scan.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const DATA = path.join(ROOT, 'data');
const PORT = Number(
  process.env.PORT
  || process.argv.find(a => /^--port=/.test(a))?.split('=')[1]
  || (process.argv.indexOf('--port') >= 0 ? process.argv[process.argv.indexOf('--port') + 1] : 0)
  || 17399
);

const jobs = new Map();   // id -> job

/* 被 mhxy-tools 主服务当子服务拉起时（带 CBG_PARENT_PID）：父进程没了就自己退出，不留孤儿进程。
   （主服务被 taskkill /f 强杀时 atexit 来不及跑，靠这里兜底） */
const PARENT_PID = Number(process.env.CBG_PARENT_PID || 0);
if (PARENT_PID > 0) {
  setInterval(() => {
    try { process.kill(PARENT_PID, 0); } catch { process.exit(0); }
  }, 3000);
}
let cache = loadCache(DATA);
let cfg = null;
let areas = [];

/* ---------------- 门派 id → 名称（藏宝阁 game_auto_config.js 的 school_info） ---------------- */
const SCHOOLS = {
  1: '大唐官府', 2: '化生寺', 3: '女儿村', 4: '方寸山', 5: '天宫', 6: '普陀山', 7: '龙宫',
  8: '五庄观', 9: '狮驼岭', 10: '魔王寨', 11: '阴曹地府', 12: '盘丝洞', 13: '神木林',
  14: '凌波城', 15: '无底洞', 16: '女魃墓', 17: '天机城', 18: '花果山', 19: '东海渊',
  20: '九黎城', 21: '弥勒山',
};

function loadAreas() {
  const f = path.join(DATA, 'servers_full.json');
  if (!fs.existsSync(f)) return [];
  try { return JSON.parse(fs.readFileSync(f, 'utf8')).areas || []; } catch { return []; }
}

/* ---------------- 工具 ---------------- */
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};
const text = (res, code, s, type = 'text/plain; charset=utf-8') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(s);
};
function readBody(req) {
  return new Promise((resolve, reject) => {
    const ch = [];
    req.on('data', c => ch.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch { resolve({}); } });
    req.on('error', reject);
  });
}

/**
 * 解析等级档位。
 * 自定义区间（charLevelMin/charLevelMax）优先，直接下推服务端 —— 服务端认 level_min/level_max。
 */
function resolveBands(input, body) {
  const hasMin = body && body.charLevelMin != null && body.charLevelMin !== '';
  const hasMax = body && body.charLevelMax != null && body.charLevelMax !== '';
  if (hasMin || hasMax) {
    const lo = hasMin ? Math.max(0, Number(body.charLevelMin)) : 0;
    const hi = hasMax ? Math.min(175, Number(body.charLevelMax)) : 175;
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      return [{ key: `custom-${lo}-${hi}`, label: `${lo}-${hi}`, min: lo, max: hi }];
    }
  }
  if (!input || !input.length) return LEVEL_BANDS.slice();
  const out = [];
  for (const k of input) {
    const b = LEVEL_BANDS.find(x => x.key === k);
    if (b) out.push(b);
  }
  return out.length ? out : LEVEL_BANDS.slice();
}

function resolveServers(body) {
  if (body.serverIds && body.serverIds.length) return body.serverIds.map(Number).filter(Boolean);
  if (body.areaId) {
    const a = areas.find(x => String(x.areaId) === String(body.areaId));
    if (a) return [...new Set(a.servers.map(s => Number(s.id)))];
  }
  return [];
}

function resolveFabao(name) {
  const s = String(name || '').trim();
  if (!s) return null;
  for (const g of ['fabao', 'lingbao']) {
    for (const [id, v] of Object.entries(cfg[g] || {})) if (v.name === s) return { id: Number(id), name: v.name };
  }
  for (const g of ['fabao', 'lingbao']) {
    for (const [id, v] of Object.entries(cfg[g] || {})) if (v.name && v.name.includes(s)) return { id: Number(id), name: v.name };
  }
  return null;
}

/** 输入的法宝名不存在时给候选建议（按共同字符数排序） */
function suggestFabao(s) {
  const chars = new Set(String(s || '').split(''));
  const all = [];
  for (const g of ['fabao', 'lingbao']) for (const v of Object.values(cfg[g] || {})) if (v.name) all.push(v.name);
  const uniq = [...new Set(all)];
  return uniq
    .map(n => ({ n, score: [...new Set(n.split(''))].filter(c => chars.has(c)).length }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || a.n.length - b.n.length)
    .slice(0, 5)
    .map(x => x.n);
}

/** 命中判定：法宝 iType + 层数 + 装备位 */
function makeMatcher({ fabaoId, minLv, maxLv, equippedOnly }) {
  return (rec) => {
    const list = rec.fabaos || [];
    for (const f of list) {
      if (fabaoId && f.type !== fabaoId) continue;
      if (minLv != null && (f.level == null || f.level < minLv)) continue;
      if (maxLv != null && (f.level != null && f.level > maxLv)) continue;
      if (equippedOnly && !(f.pos >= 1 && f.pos <= 4)) continue;
      rec._fabao = { name: f.name, level: f.level, pos: f.pos };
      return true;
    }
    return false;
  };
}

function filterRows(rows, body) {
  const num = (v) => (v != null && v !== '' ? Number(v) : null);
  const minPrice = num(body.minPrice);
  const maxPrice = num(body.maxPrice);
  const lvMin = num(body.charLevelMin);
  const lvMax = num(body.charLevelMax);
  return rows.filter(r => {
    if (minPrice != null && r.price < minPrice) return false;
    if (maxPrice != null && r.price > maxPrice) return false;
    if (lvMin != null && r.level < lvMin) return false;
    if (lvMax != null && r.level > lvMax) return false;
    return true;
  });
}

function rowOut(r) {
  return {
    eid: r.eid,
    area: r.area,
    server: r.server,
    serverId: r.serverId,
    price: r.price,
    level: r.level,
    school: SCHOOLS[Number(r.school)] || (r.school ? String(r.school) : ''),
    fabaoName: r._fabao?.name || '',
    fabaoLevel: r._fabao?.level ?? null,
    fabaoPos: r._fabao?.pos ?? null,
    equipped: !!(r._fabao && r._fabao.pos >= 1 && r._fabao.pos <= 4),
    onsaleDesc: r.onsaleDesc || '',
    onsaleAt: r.onsaleAt || '',
    scannedAt: r.scannedAt || '',
    url: `https://xyq.cbg.163.com/equip?s=${r.serverId}&eid=${encodeURIComponent(r.eid)}&view_loc=overall_search&o`,
  };
}

const sortRows = (rows) => rows.sort((a, b) => b.fabaoLevel - a.fabaoLevel || a.price - b.price);

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;
  try {
    /* ---- 静态 ---- */
    if (p === '/' || p === '/index.html') return text(res, 200, fs.readFileSync(path.join(WEB, 'index.html')), 'text/html; charset=utf-8');
    if (p === '/app.js') return text(res, 200, fs.readFileSync(path.join(WEB, 'app.js')), 'application/javascript; charset=utf-8');
    if (p === '/style.css') return text(res, 200, fs.readFileSync(path.join(WEB, 'style.css')), 'text/css; charset=utf-8');

    /* ---- 元数据 ---- */
    if (p === '/api/meta') {
      let login = { ok: false, msg: '未检测' };
      let browser = null;
      try {
        // 登录态判定优先走「本地凭证 → 真实接口」：
        // 浏览器没开着也照样能判定（这正是免重复登录的关键）
        browser = await loginState().catch(() => null);
        const pr = await probeLoggedIn({}).catch(e => ({ ok: false, error: e.message }));
        if (pr.loggedIn) {
          const ci = cookieInfo();
          login = {
            ok: true, port: browser && browser.ok ? browser.port : null,
            msg: ci.source === 'disk'
              ? '已登录 · 本机凭证（关掉窗口/重启也不用再登录）'
              : '已登录 · 浏览器登录态（已保存到本机）',
            source: ci.source, cookie: ci, probe: pr,
          };
        } else {
          login = {
            ok: false, code: pr.code || 'NOT_LOGGED_IN',
            port: browser && browser.ok ? browser.port : null,
            msg: '藏宝阁登录态不可用：' + String(pr.error || pr.msg || '接口未返回成功').replace(/[。.;；]+$/, '')
              + '。点右上角徽章扫码登录一次即可（登录后会记住，不用重复登录）。',
            cookie: cookieInfo(), probe: pr,
            browser: browser && browser.ok ? { ok: true, port: browser.port, cookieCount: browser.cookieCount } : null,
          };
        }
      } catch (e) { login = { ok: false, msg: e.message }; }
      return json(res, 200, {
        browser,
        ok: true,
        areas,
        bands: LEVEL_BANDS,
        fabao: cfg.fabao, lingbao: cfg.lingbao,
        cache: { records: Object.keys(cache.records).length, servers: Object.keys(cache.servers).length, updatedAt: cache.updatedAt },
        login,
        session: sessionInfo(),
        guard: guardStatus(),
        guardLimits: GUARD_SAFE,
      });
    }

    /* ---- 退出登录 / 清除本机凭证 ---- */
    if (p === '/api/logout' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.confirm !== true) return json(res, 400, { ok: false, error: '需要 confirm:true 才会清除本机登录凭证' });
      const info = clearLogin();
      return json(res, 200, { ok: true, session: info });
    }

    /* ---- 账号保护状态 ---- */
    if (p === '/api/guard') {
      return json(res, 200, { ok: true, ...guardStatus(), limits: GUARD_SAFE });
    }
    /* ---- 人工解除熔断（必须显式调用；不提供"一键永久关闭保护"） ---- */
    if (p === '/api/guard-reset' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.confirm !== true) return json(res, 400, { ok: false, error: '需要 confirm:true 才会解除冷却' });
      resetTrip();
      return json(res, 200, { ok: true, ...guardStatus() });
    }

    /* ---- 浏览器 / 登录态 ---- */
    if (p === '/api/browser') {
      const st = await loginState();
      let probe = null;
      if (st.ok && st.port) probe = await probeLoggedIn({ port: st.port }).catch(e => ({ ok: false, error: e.message }));
      return json(res, 200, { ok: true, ...st, probe });
    }
    if (p === '/api/probe-login' && req.method === 'POST') {
      // 强制实测一次（忽略 60 秒缓存），界面上"我已登录，重测"用
      const st = await loginState();
      if (!st.ok) return json(res, 200, { ok: false, ...st });
      const pr = await probeLoggedIn({ port: st.port, force: true }).catch(e => ({ ok: false, error: e.message }));
      if (pr.loggedIn) await refreshCookie({ cdp: st.port, force: true }).catch(() => {});
      return json(res, 200, { ok: true, ...st, probe: pr, loggedIn: !!pr.loggedIn });
    }
    if (p === '/api/open-browser' && req.method === 'POST') {
      const r = await ensureBrowser({ dataDir: path.join(DATA, 'chrome-profile') });
      const st = await loginState(r.port || null);
      return json(res, 200, { ok: r.ok !== false, launch: r, state: st });
    }
    if (p === '/api/goto-login' && req.method === 'POST') {
      const r = await gotoLoginPage();
      return json(res, 200, { ok: r.ok, ...r });
    }

    /* ---- 弹框扫码登录（把二维码给前端弹框，登录成功自动保存凭证） ---- */
    if (p === '/api/login/start' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const r = await startLogin({ mode: body.mode === 'window' ? 'window' : 'headless', force: !!body.force })
        .catch(e => ({ ok: false, error: e.message }));
      return json(res, 200, r);
    }
    if (p === '/api/login/refresh' && req.method === 'POST') {
      const r = await refreshQr().catch(e => ({ ok: false, error: e.message }));
      return json(res, 200, r);
    }
    if (p === '/api/login/poll') {
      const r = await pollLogin().catch(e => ({ ok: false, loggedIn: false, phase: 'failed', error: e.message }));
      return json(res, 200, r);
    }
    if (p === '/api/login/confirm' && req.method === 'POST') {
      const r = await retryConfirm().catch(e => ({ ok: false, loggedIn: false, phase: 'failed', error: e.message }));
      return json(res, 200, r);
    }
    if (p === '/api/login/mibao' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const r = await submitMibao(body.code).catch(e => ({ ok: false, error: e.message }));
      return json(res, 200, r);
    }
    if (p === '/api/login/cancel' && req.method === 'POST') {
      cancelLogin();
      return json(res, 200, { ok: true });
    }

    /* ---- 实时扫描 ---- */
    if (p === '/api/scan' && req.method === 'POST') {
      const body = await readBody(req);
      // prefetch：把选定范围（区服 × 等级档）内**所有角色**连法宝详情一次性抓进本地缓存，
      // 不筛法宝；之后同样条件的查询走「本地缓存」就是秒出（不发请求、零风控）。
      const prefetch = body.prefetch === true;
      const fb = prefetch ? null : resolveFabao(body.fabao || '仓颉神木');
      if (!prefetch && !fb) {
        const sug = suggestFabao(body.fabao);
        return json(res, 400, { ok: false, error: `法宝名称不认识：${body.fabao || ''}` + (sug.length ? `。你是不是想找：${sug.join('、')}` : '') });
      }
      const bands = resolveBands(body.bands, body);
      let serverIds = resolveServers(body);
      if (!serverIds.length && (body.scopeAll || body.scopeLabel === '全服')) {
        serverIds = [...new Set(areas.flatMap(a => a.servers.map(s => Number(s.id))))];
      }
      if (!serverIds.length) return json(res, 400, { ok: false, error: '请选择区服' });
      // 账号保护：冷却期内一律拒绝扫描（绝不因为"点了搜索"就重置熔断再打账号）
      const gs = guardStatus();
      if (gs.tripped?.coolingDown) {
        return json(res, 429, {
          ok: false,
          error: `账号保护冷却中：${gs.tripped.msg}。冷却剩余约 ${Math.ceil(gs.tripped.leftSec / 60)} 分钟，期间不会向藏宝阁发送任何请求。可先用「本地缓存」查询。`,
          guard: gs,
        });
      }
      if (gs.tripped) resetTrip();          // 冷却已到期，自动清零
      try {
        await refreshCookie({});
      } catch (e) {
        return json(res, 401, { ok: false, code: 'NEED_LOGIN', error: e.message, session: sessionInfo() });
      }
      // 凭证可能已过期：先用 1 个请求确认（有 60 秒缓存，通常不额外发请求），
      // 免得白跑一场扫描最后才报登录失效
      const pr = await probeLoggedIn({}).catch(e => ({ ok: false, error: e.message }));
      if (!pr.loggedIn) {
        // 账号被藏宝阁保护性冻结：这不是登录问题，重登也没用，必须等解冻
        const why = String(pr.error || pr.msg || '');
        if (/冻结|保护|异常/.test(why)) {
          return json(res, 429, {
            ok: false, code: 'FROZEN',
            error: `藏宝阁返回「${why}」——账号级限制，重登无效，等解冻后（通常次日 0 点）再用「实时扫描 / 预热缓存」。期间可用「本地缓存」查询已抓到的角色。`,
            session: sessionInfo(),
          });
        }
        return json(res, 401, {
          ok: false, code: pr.code || 'NOT_LOGGED_IN',
          error: '藏宝阁登录态不可用：' + String(pr.error || pr.msg || '接口未返回成功').replace(/[。.;；]+$/, '')
            + '。点右上角徽章扫码登录一次（登录后会记住，不用重复登录）。可先用「本地缓存」查询。',
          session: sessionInfo(),
        });
      }

      const matcher = prefetch ? (() => false) : makeMatcher({
        fabaoId: fb.id,
        minLv: body.minLv != null && body.minLv !== '' ? Number(body.minLv) : null,
        maxLv: body.maxLv != null && body.maxLv !== '' ? Number(body.maxLv) : null,
        equippedOnly: !!body.equippedOnly,
      });
      const job = createJob({
        serverIds, bands,
        scopeLabel: body.scopeLabel || `${serverIds.length} 个服务器`,
        bandsLabel: bands.map(b => b.label).join(', '),
      });
      jobs.set(job.id, job);
      // 价格条件下推到服务端（单位：分），能显著减少要翻的页数
      const toFen = (v) => (v == null || v === '' ? null : Math.round(Number(v) * 100));
      const priceMin = toFen(body.minPrice) ?? 0;
      const priceMax = toFen(body.maxPrice);
      setRate(Number(body.reqPerSec) || GUARD_SAFE.defaultRate);   // guard 内部强制夹到 [0.5, 2.0]/秒
      // 详情阶段要用的旧法宝缓存：接口变更前扫到的 fabaos 直接复用，省掉重新查详情
      // 详情阶段要用的旧法宝缓存：带 fabaos 的（接口变更前扫到的）或 6 小时内查过详情的直接复用，
      // 省掉重复查详情（含「确实没有法宝」的负结果，也写 descAt 一并复用）
      const cachedFabaos = new Map();
      for (const r of Object.values(cache.records)) {
        if (!r || !r.eid) continue;
        const has = Array.isArray(r.fabaos) && r.fabaos.length;
        if (has || r.descAt) cachedFabaos.set(r.eid, { fabaos: r.fabaos || [], at: r.descAt || '' });
      }
      runScan(job, {
        serverIds, bands, cfg, match: matcher,
        poolLimit: safeConcurrency(body.poolLimit),                 // 强制 ≤ 4
        requestBudget: prefetch ? (Number(body.requestBudget) || 3000) : body.requestBudget,
        priceMin, priceMax,
        detail: body.detail !== false,                              // 法宝/灵宝只能逐角色查详情（默认开）
        prefetch,                                                   // 预热缓存：抓全部角色、不筛法宝
        cachedFabaos,
      })
        .then(() => {
          // 抓到的全部记录并入缓存（供「全服」缓存查询用，可换其他法宝条件再查）
          mergeIntoCache(cache, job._all, serverIds);
          saveCache(DATA, cache);
          job._all = [];
        })
        .catch(e => { job.state = 'error'; job.error = e.message; });
      return json(res, 200, { ok: true, jobId: job.id });
    }

    /* ---- 任务进度 ---- */
    if (p === '/api/job') {
      const job = jobs.get(u.searchParams.get('id'));
      if (!job) return json(res, 404, { ok: false, error: '任务不存在' });
      return json(res, 200, { ok: true, ...jobPublic(job) });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      const body = await readBody(req);
      const job = jobs.get(body.id);
      if (!job) return json(res, 404, { ok: false, error: '任务不存在' });
      job.cancel = true;
      return json(res, 200, { ok: true });
    }

    /* ---- 任务结果 ---- */
    if (p === '/api/result') {
      const job = jobs.get(u.searchParams.get('id'));
      if (!job) return json(res, 404, { ok: false, error: '任务不存在' });
      const rows = sortRows(job.results.filter(r => r._fabao).map(rowOut));
      return json(res, 200, { ok: true, rows, state: job.state, ...jobPublic(job) });
    }

    /* ---- 缓存查询（全服秒出） ---- */
    if (p === '/api/cache-search' && req.method === 'POST') {
      const body = await readBody(req);
      const fb = resolveFabao(body.fabao || '仓颉神木');
      if (!fb) {
        const sug = suggestFabao(body.fabao);
        return json(res, 400, { ok: false, error: `法宝名称不认识：${body.fabao || ''}` + (sug.length ? `。你是不是想找：${sug.join('、')}` : '') });
      }
      const bands = resolveBands(body.bands, body);
      const serverIds = resolveServers(body);
      const sidSet = serverIds.length ? new Set(serverIds.map(Number)) : null;
      const matcher = makeMatcher({
        fabaoId: fb.id,
        minLv: body.minLv != null && body.minLv !== '' ? Number(body.minLv) : null,
        maxLv: body.maxLv != null && body.maxLv !== '' ? Number(body.maxLv) : null,
        equippedOnly: !!body.equippedOnly,
      });
      const pool = [];
      for (const r of Object.values(cache.records)) {
        if (sidSet && !sidSet.has(Number(r.serverId))) continue;
        // 缓存里的 band 是扫描时的分片标签，做区间重叠判断
        if (r.band) {
          const [lo, hi] = String(r.band).split('-').map(Number);
          if (Number.isFinite(lo) && Number.isFinite(hi)) {
            const overlap = bands.some(b => !(hi < b.min || lo > b.max));
            if (!overlap) continue;
          }
        }
        if (matcher(r)) pool.push(r);
      }
      const rows = sortRows(filterRows(pool, body).map(rowOut));
      return json(res, 200, {
        ok: true, rows,
        cache: { records: Object.keys(cache.records).length, servers: Object.keys(cache.servers).length, updatedAt: cache.updatedAt },
      });
    }

    /* ---- 导出 CSV ---- */
    if (p === '/api/export') {
      const job = jobs.get(u.searchParams.get('id'));
      const rows = job ? sortRows(job.results.filter(r => r._fabao).map(rowOut)) : [];
      const head = ['区服', '服务器', '价格(元)', '角色等级', '门派', '法宝', '层数', '装备位', '上架', '链接'];
      const lines = [head.join(',')];
      for (const r of rows) {
        lines.push([`${r.area}-${r.server}`, r.server, r.price, r.level, r.school, r.fabaoName, r.fabaoLevel ?? '', r.equipped ? '已装备' : '背包', r.onsaleDesc, r.url]
          .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
      }
      const csv = '\ufeff' + lines.join('\r\n');
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="cbg-fabao-${Date.now()}.csv"`,
      });
      return res.end(csv);
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return json(res, 500, { ok: false, error: e.message });
  }
});

/* ---------------- 启动 ---------------- */
(async () => {
  areas = loadAreas();
  try { cfg = await loadFabaoConfig(DATA); } catch (e) { console.error('加载法宝配置失败：', e.message); process.exit(1); }

  // 启动时**不再**自动弹出登录窗口：本机已保存登录凭证就直接用，
  // 只有你点右上角徽章时才打开扫码窗口（少打扰）。
  // 需要强制开窗口可加参数 --with-browser
  let boot = null;
  if (process.argv.includes('--with-browser')) {
    try {
      boot = await ensureBrowser({ port: LAUNCH_PORT, dataDir: path.join(DATA, 'chrome-profile'), waitMs: 25000 });
    } catch (e) { boot = { ok: false, error: e.message }; }
  }

  const sess = sessionInfo();
  const credLine = sess.exists
    ? `本机登录凭证：已保存（${sess.ageDays === 0 ? '今天' : sess.ageDays + ' 天前'}获取，${sess.bytes} 字节）—— 关掉窗口/重启都不用重新登录`
    : '本机登录凭证：未保存（首次使用需点右上角徽章扫码登录一次）';

// 退出时关掉登录浏览器，避免留下孤儿进程
for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
  process.on(sig, () => { try { disposeLogin(); } catch { /* 忽略 */ } });
}

  server.listen(PORT, '127.0.0.1', () => {
    console.log('');
    console.log('  藏宝阁查询  已启动');
    console.log('  ----------------------------------------');
    console.log(`  打开浏览器访问：  http://127.0.0.1:${PORT}/`);
    console.log(`  区服数据：${areas.length} 个大区 / ${areas.reduce((a, b) => a + b.servers.length, 0)} 个服务器`);
    console.log(`  法宝配置：${Object.keys(cfg.fabao || {}).length + Object.keys(cfg.lingbao || {}).length} 条`);
    console.log(`  本地缓存：${Object.keys(cache.records).length} 个角色`);
    console.log(`  ${credLine}`);
    console.log('  ----------------------------------------');
    console.log('  用完直接关掉本窗口即可停止服务');
    if (boot) {
      if (boot.ok) console.log(`  登录窗口：已就绪（端口 ${boot.port}${boot.launched ? '，本次新开' : '，复用已有'}）`);
      else console.log(`  登录窗口：启动失败 —— ${boot.error}`);
    }
    console.log('');
    if (process.argv.includes('--open')) {
      try { openInBrowser(`http://127.0.0.1:${PORT}/`); } catch { /* 忽略 */ }
    }
  });
})();
