/* 藏宝阁查询 · 前端逻辑 */
/* 接口基址：被合并到 mhxy-tools 主服务、挂在 /cbg/ 下时是 '/cbg'；
   单独跑本服务（http://127.0.0.1:17399/）时是 '' —— 两种访问方式都能用 */
const API = /\/cbg\/?$/.test(location.pathname) ? '/cbg' : '';
const $ = (id) => document.getElementById(id);
const state = {
  meta: null,
  scope: 'all',          // all | area
  src: 'live',           // live | cache
  bands: new Set(['0-69', '70-109', '110-129', '130-159', '160-175']),
  areaId: '',
  serverIds: new Set(),
  rows: [],
  jobId: null,
  pollTimer: null,
  sortKey: 'fabaoLevel',
  sortAsc: false,
};

/* ---------------- 初始化 ---------------- */
async function boot() {
  try {
    const r = await fetch(API + '/api/meta');
    const m = await r.json();
    state.meta = m;
    renderBadges(m);
    renderFabaoList(m);
    renderAreas(m);
    renderBands(m);
    initScopeUI();
  } catch (e) {
    $('badgeLogin').textContent = '服务未就绪';
  }
  $('badgeLogin').addEventListener('click', onLoginBadgeClick);
  initLoginModal();
}

/* ============ 扫码登录弹框 ============ */
let loginPoll = null;

function qs(id) { return document.getElementById(id); }

async function openLoginModal() {
  const modal = qs('loginModal');
  if (!modal) return;
  modal.hidden = false;
  qs('loginTitle').textContent = '扫码登录藏宝阁';
  qs('loginQr').src = '';
  qs('loginQrMask').hidden = false;
  qs('loginQrMaskText').textContent = '正在加载二维码…';
  qs('loginQrRefresh').hidden = true;
  if (qs('loginRetry')) qs('loginRetry').hidden = true;
  if (qs('mibaoBox')) qs('mibaoBox').hidden = true;
  mibaoSent = false;
  if (qs('mibaoCode')) qs('mibaoCode').value = '';
  if (qs('mibaoErr')) { qs('mibaoErr').hidden = true; qs('mibaoErr').textContent = ''; }
  const qrWrap0 = document.querySelector('#loginModal .qrWrap');
  const qrTip0 = document.querySelector('#loginModal .qrTip');
  if (qrWrap0) qrWrap0.hidden = false;
  if (qrTip0) qrTip0.hidden = false;
  setLoginStatus('正在打开登录页…', '');
  try {
    const r = await (await fetch(API + '/api/login/start', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })).json();
    if (r.loggedIn) {                                   // 已经是登录状态
      setLoginStatus('已是登录状态，正在刷新界面…', 'ok');
      await afterLoginSuccess();
      return;
    }
    if (!r.ok) {
      setLoginStatus('打开登录页失败：' + (r.error || '未知错误'), 'bad');
      qs('loginQrMaskText').textContent = '二维码不可用';
      qs('loginQrRefresh').hidden = false;
      return;
    }
    if (r.qr) applyQr(r.qr);
    else setLoginStatus('登录页已打开，正在加载二维码…', '');
    startLoginPoll();
  } catch (e) {
    setLoginStatus('打开登录页失败：' + e.message, 'bad');
  }
}

/* 把二维码贴到弹框里（有图就显示图、收起遮罩） */
function applyQr(src) {
  if (!src) return;
  const img = qs('loginQr');
  if (img.src !== src) img.src = src;
  qs('loginQrMask').hidden = true;
  qs('loginQrRefresh').hidden = true;
}

function setLoginStatus(text, cls) {
  const el = qs('loginStatus');
  if (!el) return;
  el.textContent = text;
  el.className = 'qrStatus' + (cls ? ' ' + cls : '');
}

let loginPollSeq = 0;
/* 轮询改成「上一轮回来后再排下一轮」（setTimeout 接力 而不是 setInterval）：
   服务端一轮要读 CDP/页面状态，网络慢时能到 2~3 秒，setInterval 会把请求叠成好几发并行，
   登录浏览器和 Node 服务被打满 → 整机发卡（2026-12-23 用户反馈）。 */
function startLoginPoll() {
  stopLoginPoll();
  const seq = loginPollSeq;                 // stopLoginPoll 已经把序号 +1，这里取当前代号
  const t0 = Date.now();
  const tick = async () => {
    if (seq !== loginPollSeq) return;
    if (qs('loginModal').hidden) { stopLoginPoll(); return; }
    let hasQr = false;
    try {
      const j = await (await fetch(API + '/api/login/poll')).json();
      if (seq !== loginPollSeq) return;
      if (j.qr) { applyQr(j.qr); hasQr = true; }

      if (j.loggedIn) {
        stopLoginPoll();
        setLoginStatus('登录成功！凭证已保存到本机，正在刷新界面…', 'ok');
        await afterLoginSuccess();
        return;
      }
      if (j.phase === 'closed' || j.active === false) {
        stopLoginPoll();
        setLoginStatus(j.msg || '登录会话已结束，请关闭后重新点登录', 'bad');
        return;
      }
      // 将军令二次验证：账号开了将军令，扫码后官方要求输 6 位动态密码（这一步不做会永远卡住）
      if (j.phase === 'mibao' || j.needMibao) {
        showMibao(j);
        return;
      }
      hideMibao();
      if (j.phase === 'failed') {
        // 现在把藏宝阁返回的真实原因显示出来，并停下来等用户决定。
        const err = String(j.error || '登录态无效');
        const needRole = /SESSION_TIMEOUT|MIBAO|登录过期|登陆过期/.test(err);
        const diag = j.pageText ? '（页面当前文字：' + String(j.pageText).slice(0, 60) + '…）' : '';
        stopLoginPoll();
        setLoginStatus((j.needRestart
          ? err + '。点「点击刷新」会重新打开登录页并换一张新二维码。'
          : needRole
            ? '已扫码，但服务端还没认到登录态（' + err + '）。先点「我已扫码，再确认一次」重试；仍不行就点「改用浏览器窗口登录」，在窗口里完成扫码 / 将军令 / 点选角色后再回来。' + diag
            : '登录确认失败：' + err + '。可点「我已扫码，再确认一次」，或点「刷新二维码」重扫一次。' + diag),
          'bad');
        qs('loginRetry').hidden = !!j.needRestart;
        qs('loginQrMask').hidden = false;
        qs('loginQrMaskText').textContent = '确认未通过';
        qs('loginQrRefresh').hidden = false;
        return;
      }
      if (j.phase === 'choosing') {
        setLoginStatus(j.hint || '已扫码，正在自动选择区服角色…', 'ok');
        return;
      }
      if (j.phase === 'scanned') {
        setLoginStatus(j.hint || '已扫码，请在手机上点「确认登录」…', 'ok');
        // 等超过 20 秒（或已经尝试过校验）就把「我已扫码，再确认一次」露出来，别让用户干等
        if ((j.elapsed || 0) > 20 || (j.tries || 0) > 0) qs('loginRetry').hidden = false;
        return;
      }
      if (j.phase === 'expired') {
        qs('loginQrMask').hidden = false;
        qs('loginQrMaskText').textContent = '二维码已过期';
        qs('loginQrRefresh').hidden = false;
        setLoginStatus('二维码已过期，点「点击刷新」换新码再扫', 'bad');
        return;
      }

      const el = j.elapsed || 0;
      // 实测（2026-12-23）：冷启动 Chrome + 打开登录页 + 页面拉二维码接口，慢时要 20~30 秒，
      // 旧门槛 25 秒会把「还在正常加载」误报成「二维码没加载出来」（用户看到的就是这个）。
      if (!j.qr && el < 90) {
        setLoginStatus(el > 12 ? '正在加载二维码…（首次打开稍慢，请稍候，最长等 90 秒）' : '正在加载二维码…', '');
      } else if (!j.qr) {
        qs('loginQrMask').hidden = false;
        qs('loginQrMaskText').textContent = '二维码没加载出来';
        qs('loginQrRefresh').hidden = false;
        setLoginStatus('二维码加载失败，点「点击刷新」重试，或改用浏览器窗口登录', 'bad');
      } else if (typeof j.leftSec === 'number' && j.leftSec <= 0) {
        qs('loginQrMask').hidden = false;
        qs('loginQrMaskText').textContent = '二维码已过期';
        qs('loginQrRefresh').hidden = false;
        setLoginStatus('二维码可能已过期，点「点击刷新」再扫一次', 'bad');
      } else {
        const left = typeof j.leftSec === 'number' ? j.leftSec : null;
        setLoginStatus(
          j.hint                                          // 浏览器意外退出后重开等场景，优先显示服务端给的提示
            ? j.hint
            : left !== null && left <= 30
              ? `等待扫码…二维码 ${left} 秒后过期，过期会自动换新码`
              : '等待扫码…手机扫码确认后自动完成登录',
          j.hint ? 'warn' : (left !== null && left <= 30 ? 'warn' : ''));
      }
    } catch (e) {
      // 别静默吞异常：以前这里 catch{} 会把"轮询里某一步报错"完全藏掉，
      // 表现就是界面永远停在上一句状态文案（例如「正在打开登录页…」）。
      if (window.console) console.warn('[login-poll]', (e && e.message) || e);
    }
    if (seq !== loginPollSeq) return;
    if (Date.now() - t0 > 6 * 60 * 1000) {
      stopLoginPoll();
      setLoginStatus('等待超时，请关闭后重新点登录', 'bad');
      return;
    }
    // 本轮彻底回来了才排下一轮 → 永不并发。二维码还没拿到时勤一点（600ms），拿到后 1.5s
    loginPoll = setTimeout(tick, hasQr ? 1500 : 600);
  };
  loginPoll = setTimeout(tick, 0);
}

function stopLoginPoll() {
  loginPollSeq++;                            // 让在飞的旧回调认不出自己，不再续期
  if (loginPoll) { clearTimeout(loginPoll); loginPoll = null; }
}

/* 登录成功：关弹框 → 重新拉 meta → 徽章变绿 → 提示 */
async function afterLoginSuccess() {
  try {
    const m = await (await fetch(API + '/api/meta')).json();
    state.meta = m;
    renderBadges(m);
  } catch { /* 忽略 */ }
  setTimeout(() => {
    closeLoginModal();
    hideError();
    qs('badgeLogin').textContent = '藏宝阁 已登录 · 本机凭证';
    qs('badgeLogin').className = 'badge ok clickable';
    const st = qs('loginStatus');
    if (st) st.textContent = '登录成功';
    showToast('登录成功：凭证已保存到本机，以后不用再登录（可直接点「开始搜索」）');
  }, 900);
}

function closeLoginModal() {
  stopLoginPoll();
  const modal = qs('loginModal');
  if (modal) modal.hidden = true;
  fetch(API + '/api/login/cancel', { method: 'POST' }).catch(() => {});
}

/* ===== 将军令动态密码（扫码后账号开了将军令才出现） ===== */
let mibaoBusy = false;
let mibaoSent = false;
function showMibao(j) {
  const box = qs('mibaoBox');
  if (!box) return;
  box.hidden = false;
  // 走到将军令这一步二维码已经没用了（扫码已完成），把码收起来，免得用户误以为还要再扫
  const wrap = document.querySelector('#loginModal .qrWrap');
  const tip = document.querySelector('#loginModal .qrTip');
  if (wrap) wrap.hidden = true;
  if (tip) tip.hidden = true;
  qs('loginTitle').textContent = '扫码成功 · 输入将军令动态密码';
  qs('loginQrMask').hidden = true;
  setLoginStatus(j.hint || '已扫码：该账号开启了将军令，请输入 6 位动态密码后点「确认」', 'ok');
  const err = qs('mibaoErr');
  if (j.mibaoError) {
    err.hidden = false; err.textContent = j.mibaoError;
    mibaoSent = false;                      // 动态密码错了 → 允许重新输入提交
    if (qs('mibaoCode')) qs('mibaoCode').value = '';
  }
  else { err.hidden = true; err.textContent = ''; }
  const inp = qs('mibaoCode');
  if (inp && !mibaoBusy && document.activeElement !== inp) inp.focus();
}

function hideMibao() {
  const box = qs('mibaoBox');
  if (!box || box.hidden) return;
  box.hidden = true;
  const wrap = document.querySelector('#loginModal .qrWrap');
  const tip = document.querySelector('#loginModal .qrTip');
  if (wrap) wrap.hidden = false;
  if (tip) tip.hidden = false;
}

async function submitMibaoCode() {
  if (mibaoBusy) return;
  if (mibaoSent) return;          // 已提交过一次，等轮询结果，避免自动重复提交
  const inp = qs('mibaoCode');
  const code = (inp?.value || '').replace(/\D/g, '');
  const err = qs('mibaoErr');
  if (code.length !== 6) {
    err.hidden = false; err.textContent = '请输入 6 位数字动态密码';
    return;
  }
  mibaoBusy = true;
  mibaoSent = true;
  const btn = qs('mibaoSubmit');
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    const r = await (await fetch(API + '/api/login/mibao', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
    })).json();
    if (!r.ok) {
      err.hidden = false; err.textContent = r.error || '提交失败，请重试';
      mibaoSent = false;                    // 提交失败允许重试
    } else {
      err.hidden = true;
      setLoginStatus('动态密码已提交，正在完成登录并自动选区服角色…', 'ok');
      if (inp) inp.value = '';
      startLoginPoll();                       // 确保轮询在跑（登录成功会自动关弹框）
    }
  } catch (e) {
    err.hidden = false; err.textContent = '提交失败：' + e.message;
    mibaoSent = false;
  } finally {
    mibaoBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = '确认'; }
  }
}

function showToast(msg) {
  let t = qs('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.style.cssText = 'position:fixed;left:50%;bottom:34px;transform:translateX(-50%);'
      + 'background:#eaf9f3;color:#0a7d5e;border:1px solid #b7e6d6;'
      + 'border-radius:10px;padding:10px 18px;font-size:13px;z-index:120;box-shadow:0 12px 30px rgba(16,24,40,.16);'
      + 'transition:opacity .3s;max-width:80vw;';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.opacity = '1';
  clearTimeout(t._t);
  t._t = setTimeout(() => { t.style.opacity = '0'; }, 4200);
}

/* 点徽章：未登录 → 弹框扫码；已登录 → 询问是否清除本机凭证 */
async function onLoginBadgeClick() {
  const L = state.meta?.login || {};
  if (L.ok) {
    if (!confirm('当前已登录，凭证已保存在本机（关掉窗口/重启都不用再登录）。\n\n要清除本机登录凭证吗？\n清除后需要重新扫码登录，一般不需要这样做。')) return;
    try {
      await fetch(API + '/api/logout', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
      });
      const m = await (await fetch(API + '/api/meta')).json();
      state.meta = m; renderBadges(m);
      showToast('已清除本机登录凭证');
    } catch (e) { showError('清除凭证失败：' + e.message); }
    return;
  }
  await openLoginModal();
}

function initLoginModal() {
  const close = qs('loginClose');
  const cancel = qs('loginCancel');
  if (close) close.addEventListener('click', closeLoginModal);
  if (cancel) cancel.addEventListener('click', closeLoginModal);
  const refresh = qs('loginQrRefresh');
  if (refresh) refresh.addEventListener('click', async () => {
    setLoginStatus('正在刷新二维码…', '');
    try {
      const j = await (await fetch(API + '/api/login/refresh', { method: 'POST' })).json();
      if (j.ok && j.qr) {
        qs('loginQr').src = j.qr;
        qs('loginQrMask').hidden = true;
        setLoginStatus('二维码已刷新，请扫码', '');
      } else {
        setLoginStatus('刷新失败：' + (j.error || '未知'), 'bad');
      }
    } catch (e) { setLoginStatus('刷新失败：' + e.message, 'bad'); }
  });
  const retry = qs('loginRetry');
  if (retry) retry.addEventListener('click', async () => {
    retry.hidden = true;
    qs('loginQrMask').hidden = true;
    setLoginStatus('正在确认登录态…', '');
    try {
      const j = await (await fetch(API + '/api/login/confirm', { method: 'POST' })).json();
      if (j.loggedIn) {
        setLoginStatus('登录成功！凭证已保存到本机，正在刷新界面…', 'ok');
        await afterLoginSuccess();
        return;
      }
      setLoginStatus('确认失败：' + (j.error || '登录态无效')
        + '。请确认手机上已点「确认登录」，或点「刷新二维码」重扫一次。', 'bad');
      retry.hidden = false;
      qs('loginQrMask').hidden = false;
      qs('loginQrMaskText').textContent = '确认未通过';
      qs('loginQrRefresh').hidden = false;
    } catch (e) { setLoginStatus('确认失败：' + e.message, 'bad'); retry.hidden = false; }
  });
  const useWin = qs('loginUseWindow');
  if (useWin) useWin.addEventListener('click', async () => {
    setLoginStatus('正在打开浏览器窗口…（在窗口里扫码即可）', '');
    try {
      const j = await (await fetch(API + '/api/login/start', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'window', force: true }),
      })).json();
      if (j.ok && j.qr) { qs('loginQr').src = j.qr; qs('loginQrMask').hidden = true; }
      setLoginStatus('已改用浏览器窗口登录，请在弹出的窗口里扫码', '');
      startLoginPoll();
    } catch (e) { setLoginStatus('打开失败：' + e.message, 'bad'); }
  });
  const modal = qs('loginModal');
  if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeLoginModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) closeLoginModal(); });
  const mibaoSubmitBtn = qs('mibaoSubmit');
  if (mibaoSubmitBtn) mibaoSubmitBtn.addEventListener('click', submitMibaoCode);
  const mibaoInp = qs('mibaoCode');
  if (mibaoInp) {
    mibaoInp.addEventListener('input', () => {
      mibaoInp.value = mibaoInp.value.replace(/\D/g, '').slice(0, 6);
      const err = qs('mibaoErr');
      if (err && !err.hidden) { err.hidden = true; err.textContent = ''; }
      if (mibaoInp.value.length === 6) submitMibaoCode();   // 输满 6 位自动提交
    });
    mibaoInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitMibaoCode(); }
    });
  }
}




function initScopeUI() {
  const on = state.scope === 'area';
  $('rowArea').style.display = on ? '' : 'none';
  $('rowServers').style.display = on ? '' : 'none';
  $('ckAllWrap').style.display = on ? 'none' : '';
  $('scopeHint').textContent = on
    ? '按区服：可完整实时扫描（服务器 × 等级档分片），耗时取决于该区号量'
    : '全服默认走本地缓存（累积扫描数据），秒出；要抓最新号源可勾选「全服后台扫描」';
  if (!on) setSrc('cache');
  updateEst();
}

function renderBadges(m) {
  const g = m.guard || {};
  const gb = $('badgeGuard');
  if (gb) {
    if (g.tripped && g.tripped.coolingDown) {
      gb.textContent = `账号保护 冷却中 ${Math.ceil(g.tripped.leftSec / 60)} 分钟`;
      gb.className = 'badge bad';
      gb.title = g.tripped.msg + '\n冷却期间不会向藏宝阁发任何请求，想立即解除请到 README 看 /api/guard-reset';
    } else {
      gb.textContent = `账号保护 · ${g.rate != null ? g.rate : '—'} 请求/秒`;
      gb.className = 'badge ok';
      gb.title = `安全模式：限速 ${g.rate}/秒（硬上限 ${g.maxRate}）· 并发 ≤ ${g.maxConcurrency} · 每次扫描按请求预算硬停`;
    }
  }
  const b = $('badgeLogin');
  const L = m.login || {};
  const sess = m.session || {};
  if (L.ok) {
    const src = L.source === 'disk' ? '本机凭证' : '浏览器登录态';
    const age = sess.exists ? (sess.ageDays === 0 ? '今天保存' : sess.ageDays + ' 天前保存') : '';
    b.textContent = `藏宝阁 已登录 · ${src}`;
    b.className = 'badge ok clickable';
    b.title = `登录方式：${src}${age ? '（' + age + '）' : ''}`
      + '\n关掉窗口、重启本工具都不用重新登录（凭证已保存在本机）'
      + '\n点击可清除本机登录凭证';
  } else if (L.code === 'NO_BROWSER' || L.code === 'NEED_LOGIN') {
    b.textContent = '未登录 · 点此扫码登录';
    b.className = 'badge bad clickable';
    b.title = (L.msg || '第一次使用需要扫码登录一次，之后会记住') ;
  } else {
    b.textContent = '登录已失效 · 点此重新登录';
    b.className = 'badge bad clickable';
    b.title = L.msg || '登录凭证已失效，需要重新扫码登录一次';
  }
  const c = $('badgeCache');
  const n = m.cache?.records || 0;
  c.textContent = n ? `缓存 ${n} 个角色` : '缓存为空';
  c.className = 'badge' + (n ? ' ok' : '');
  c.title = m.cache?.updatedAt ? '更新于 ' + new Date(m.cache.updatedAt).toLocaleString('zh-CN') : '';
}

function renderFabaoList(m) {
  const dl = $('fabaoList');
  const names = [];
  for (const g of ['fabao', 'lingbao']) {
    for (const v of Object.values(m[g] || {})) if (v.name) names.push(v.name);
  }
  names.sort();
  dl.innerHTML = names.map(n => `<option value="${n}"></option>`).join('');
}

function renderAreas(m) {
  const sel = $('selArea');
  const areas = (m.areas || []).slice().sort((a, b) => a.areaId - b.areaId);
  sel.innerHTML = '<option value="">— 选择大区 —</option>' +
    areas.map(a => `<option value="${a.areaId}">${a.areaName}（${a.servers.length} 服）</option>`).join('');
  sel.onchange = () => {
    state.areaId = sel.value;
    state.serverIds.clear();
    // 选了大区就自动切到「按区服」，避免出现"选了区服却按全服查"的割裂
    if (state.areaId && state.scope !== 'area') {
      state.scope = 'area';
      [...$('scopeSeg').children].forEach(b => b.classList.toggle('on', b.dataset.scope === 'area'));
      initScopeUI();
    }
    renderServers();
    if (typeof updateEst === 'function') updateEst();
  };
}

function renderBands(m) {
  const box = $('bandChips');
  box.innerHTML = (m.bands || []).map(b =>
    `<button class="chip${state.bands.has(b.key) ? ' on' : ''}" data-band="${b.key}">${b.label}</button>`).join('');
  box.querySelectorAll('.chip').forEach(el => {
    el.onclick = () => {
      const k = el.dataset.band;
      if (state.bands.has(k)) { state.bands.delete(k); el.classList.remove('on'); }
      else { state.bands.add(k); el.classList.add('on'); }
    };
  });
}

function renderServers() {
  const box = $('serverChips');
  const a = (state.meta.areas || []).find(x => String(x.areaId) === String(state.areaId));
  if (!a) { box.innerHTML = '<span class="hint">先选大区</span>'; $('areaHint').textContent = ''; return; }
  box.innerHTML = a.servers.map(s =>
    `<button class="chip${state.serverIds.has(Number(s.id)) ? ' on' : ''}" data-sid="${s.id}">${s.name}</button>`).join('');
  box.querySelectorAll('.chip').forEach(el => {
    el.onclick = () => {
      const id = Number(el.dataset.sid);
      if (state.serverIds.has(id)) { state.serverIds.delete(id); el.classList.remove('on'); }
      else { state.serverIds.add(id); el.classList.add('on'); }
      updateAreaHint();
    };
  });
  updateAreaHint();
}

function updateAreaHint() {
  const a = (state.meta.areas || []).find(x => String(x.areaId) === String(state.areaId));
  if (!a) return;
  const total = [...new Set(a.servers.map(s => Number(s.id)))].length;
  $('areaHint').textContent = state.serverIds.size
    ? `已选 ${state.serverIds.size} 个服务器 / 共 ${total}`
    : `未选服务器 = 整个大区（${total} 个）`;
}

/* ---------------- 交互 ---------------- */
$('scopeSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  state.scope = btn.dataset.scope;
  [...$('scopeSeg').children].forEach(b => b.classList.toggle('on', b === btn));
  initScopeUI();
});

$('srcSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  setSrc(btn.dataset.src);
});

function setSrc(v) {
  state.src = v;
  [...$('srcSeg').children].forEach(b => b.classList.toggle('on', b.dataset.src === v));
  updateEst();
}

$('btnWholeArea').onclick = () => {
  const a = (state.meta.areas || []).find(x => String(x.areaId) === String(state.areaId));
  if (!a) return;
  state.serverIds = new Set(a.servers.map(s => Number(s.id)));
  renderServers();
};
$('btnClearServers').onclick = () => { state.serverIds.clear(); renderServers(); };

$('btnSearch').onclick = () => search();
$('btnPrefetch').onclick = () => search(true);
$('btnCancel').onclick = async () => {
  if (!state.jobId) return;
  await fetch(API + '/api/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: state.jobId }) });
  $('btnCancel').disabled = true;
  $('progText').textContent = '正在取消…';
};

$('btnExport').onclick = () => exportCsv();

document.querySelectorAll('#tbl thead th[data-k]').forEach(th => {
  th.onclick = () => {
    const k = th.dataset.k;
    if (state.sortKey === k) state.sortAsc = !state.sortAsc;
    else { state.sortKey = k; state.sortAsc = k === 'price' || k === 'server'; }
    renderRows();
  };
});

/* ---------------- 条件收集 ---------------- */
function collect() {
  const bands = [...state.bands];
  const body = {
    scopeLabel: '',
    fabao: $('inpFabao').value.trim(),
    minLv: $('minLv').value,
    maxLv: $('maxLv').value,
    minPrice: $('minPrice').value,
    maxPrice: $('maxPrice').value,
    charLevelMin: $('charLvMin').value,
    charLevelMax: $('charLvMax').value,
    equippedOnly: $('equippedOnly').checked,
    bands,
    requestBudget: Number(($('requestBudget') || {}).value || 400),
  };
  if (state.scope === 'area') {
    body.areaId = state.areaId || undefined;
    if (state.serverIds.size) body.serverIds = [...state.serverIds];
  } else {
    body.scopeAll = true;
    body.scopeLabel = '全服';
    body.allowAll = !!(document.getElementById('ckScanAll') && document.getElementById('ckScanAll').checked);
  }
  return body;
}

function estimatePages() {
  // 实测：单服单档平均 20~25 页（低等级档号量最大），五档合计约 100~130 页
  // 账号保护：安全模式限速 1.2 请求/秒（并发 ≤4 帮不上忙，藏宝阁限流是账号级的）
  // → 真实吞吐按 1.2 页/秒估算，宁可估慢也不要为了快把账号打进风控
  const srv = state.scope === 'area'
    ? (state.serverIds.size || (state.meta.areas.find(a => String(a.areaId) === String(state.areaId))?.servers.length || 0))
    : 0;
  const bands = state.bands.size;
  if (!srv) return '';
  const pages = srv * bands * 22;
  // 法宝/灵宝层数只能逐角色查详情（每页 15 个角色 = 15 次详情）
  const details = pages * 15;
  const need = pages + details;
  const budget = Number(($('requestBudget') || {}).value || 400);
  const capPages = Math.min(pages, budget);
  const capDetails = Math.min(details, Math.max(0, budget - capPages));
  // 两段速度不一样（v2.14.0 实测）：
  //   列表页 = 主通道，账号级风控，1.2 页/秒；
  //   法宝详情 = 免登录快车道（get_equip_desc + 静态 CDN），并发 10 实测约 7 个/秒
  const sec = Math.round(capPages / 1.2 + capDetails / 7);
  const t = sec >= 90 ? Math.round(sec / 60) + ' 分钟' : sec + ' 秒';
  const tail = sec <= 120
    ? '✅ 可在 2 分钟内完成'
    : '⚠ 超过 2 分钟：减少档位或加价格上限（价格会下推到服务端，能大幅减少页数）';
  const budgetNote = need > budget ? `（需 ${need} 次请求 > 预算 ${budget} 次，扫到预算即停；想扫全请把预算调到 ${Math.min(1200, need)} 以上）` : '';
  return `预计约 ${capPages} 页 + 详情 ${capDetails} 个角色，约 ${t} · ${tail}${budgetNote}（结果实时增量刷新，不用等扫完）`;
}
function estimatePrefetch() {
  // 预热本范围（区服 × 档位）全部角色：列表 1.2 页/秒 + 详情约 7 个/秒
  const srv = state.scope === 'area'
    ? (state.serverIds.size || (state.meta.areas.find(a => String(a.areaId) === String(state.areaId))?.servers.length || 0))
    : 0;
  const bands = state.bands.size;
  if (!srv || !bands) return '';
  const pages = srv * bands * 22;
  const sec = Math.round(pages / 1.2 + (pages * 15) / 7);
  const t = sec >= 90 ? Math.round(sec / 60) + ' 分钟' : sec + ' 秒';
  return `⚡ 预热本范围缓存约 ${t}（一次性，之后查任何法宝都是秒出）`;
}
function updateEst() {
  const scanAll = $('ckScanAll') && $('ckScanAll').checked;
  if (state.scope === 'all' && state.src === 'live' && scanAll) {
    $('estHint').textContent = '全服实时扫描：342 服 × 档位，预计数小时，进度可随时取消；期间可切到缓存模式查询已扫到的数据';
  } else if (state.scope === 'area' && state.src === 'live') {
    $('estHint').textContent = estimatePages() + ' ｜ ' + estimatePrefetch();
  } else if (state.src === 'cache') {
    $('estHint').textContent = '缓存模式：秒出';
  } else {
    $('estHint').textContent = '全服请勾选「全服后台扫描」，否则建议用缓存模式';
  }
}
['selArea'].forEach(id => $(id).addEventListener('change', updateEst));
document.addEventListener('click', (e) => { if (e.target.classList.contains('chip')) updateEst(); });
document.getElementById('ckScanAll').addEventListener('change', updateEst);

/* ---------------- 搜索 ---------------- */
function setBusy(on, prefetch = false) {
  $('btnSearch').disabled = on;
  $('btnSearch').textContent = on ? '搜索中…' : '开始搜索';
  if ($('btnPrefetch')) $('btnPrefetch').disabled = on;
}

async function search(prefetch = false) {
  const body = collect();
  if (prefetch) {
    body.prefetch = true;
    // 预热要抓范围内全部角色的详情：预算按角色量给足（后端会夹到 4000）
    body.requestBudget = Math.max(Number(body.requestBudget) || 0, 3000);
  } else if (!body.fabao) return alert('请填写法宝名称');
  if (state.scope === 'area' && !state.areaId) return alert('请选择大区');
  if (!state.bands.size) return alert('请至少选一个等级档位');
  state.prefetchMode = prefetch;
  if (state.scope === 'all' && state.src === 'live' && !(document.getElementById('ckScanAll') || {}).checked) {
    // 全服未勾选后台扫描 → 自动用缓存
  }

  state.rows = [];
  state.lastHits = -1;
  state.lastFlush = 0;
  hideError();
  renderRows();
  $('emptyTip').style.display = '';
  $('btnExport').disabled = true;
  setBusy(true, prefetch);
  $('progressPanel').style.display = '';
  $('barIn').style.width = '0%';
  $('progText').textContent = '准备中…';
  $('stats').innerHTML = '';
  $('logPre').textContent = '';
  $('btnCancel').disabled = true;

  // 预热缓存必须走实时接口（要用列表接口拿 eid）；缓存模式只在普通查询时生效
  const useCache = !prefetch && (state.src === 'cache' || (state.scope === 'all' && !(document.getElementById('ckScanAll') || {}).checked));
  if (useCache) {
    if (state.src === 'live') {
      // 明确告诉用户为什么没走实时（不然会以为实时扫描没生效）
      $('progText').textContent = '全服实时扫描耗时很长，需勾选「全服后台扫描」；本次已改用本地缓存查询';
    }
    try {
      const r = await fetch(API + '/api/cache-search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || '查询失败');
      state.rows = j.rows || [];
      renderRows();
      $('progText').textContent = `缓存查询完成：命中 ${state.rows.length} 个（缓存 ${j.cache.records} 个角色，更新于 ${j.cache.updatedAt ? new Date(j.cache.updatedAt).toLocaleString('zh-CN') : '—'}）`;
      $('barIn').style.width = '100%';
      $('stats').innerHTML = '';
    } catch (e) {
      $('progText').textContent = '查询失败：' + e.message;
    } finally { setBusy(false); }
    return;
  }

  // 实时扫描
  try {
    const r = await fetch(API + '/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || '启动扫描失败');
    state.jobId = j.jobId;
    $('btnCancel').disabled = false;
    poll();
  } catch (e) {
    $('progText').textContent = '启动失败';
    showError(e.message);
    setBusy(false);
  }
}

function showError(msg) {
  const bar = $('errBar');
  bar.style.display = '';
  const frozen = /冻结|保护|风控|验证码/i.test(msg);
  const needLogin = !frozen && /将军令|登录|验证|MIBAO|SESSION/i.test(msg);
  bar.innerHTML = `<b>${frozen ? '藏宝阁已限制访问（请求已全部停止）' : needLogin ? '需要重新登录藏宝阁' : '扫描出错'}</b>：${esc(msg)}` +
    (frozen ? '<br/>已自动熔断，不会继续发请求。等藏宝阁解除限制（或稍后重试）再用「实时扫描」；期间可用「本地缓存」查询已抓到的号。' : '')
    + (needLogin ? '<br/>处理办法：点右上角红色「未登录」徽章打开登录窗口（或在弹出的 Chrome 窗口里）完成登录，然后回来重新点「开始搜索」。' : '');
}
function hideError() { const b = $('errBar'); if (b) { b.style.display = 'none'; b.innerHTML = ''; } }

async function refreshLive() {
  if (!state.jobId) return;
  try {
    const rr = await fetch(API + '/api/result?id=' + state.jobId);
    const rj = await rr.json();
    if (rj.ok) { state.rows = rj.rows || []; renderRows(); }
  } catch { /* 忽略 */ }
}

function poll() {
  clearTimeout(state.pollTimer);
  const tick = async () => {
    if (!state.jobId) return;
    try {
      const r = await fetch(API + '/api/job?id=' + state.jobId);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || '进度查询失败');
      renderProgress(j);
      if (j.state === 'running' || j.state === 'pending') {
        // 渐进式：命中数变化就刷新结果表，不用等扫完
        if (j.hits !== state.lastHits && Date.now() - (state.lastFlush || 0) > 1500) {
          state.lastHits = j.hits;
          state.lastFlush = Date.now();
          refreshLive();
        }
        state.pollTimer = setTimeout(tick, 700);
      } else {
        $('btnCancel').disabled = true;
        const rr = await fetch(API + '/api/result?id=' + state.jobId);
        const rj = await rr.json();
        state.rows = rj.rows || [];
        renderRows();
        setBusy(false);
        if (j.state === 'done') $('progText').textContent = j.prefetch
          ? `预热完成：已缓存 ${j.records} 个角色（法宝详情 ${j.detailDone}/${j.detailTotal}${j.detailReused ? `，复用 ${j.detailReused}` : ''}）—— 现在点「本地缓存」查任何法宝都是秒出`
          : `扫描完成：扫过 ${j.records} 个角色${j.detailTotal ? `（法宝详情 ${j.detailDone}/${j.detailTotal}）` : ''}，命中 ${state.rows.length} 个`;
        else if (j.state === 'canceled') $('progText').textContent = `已取消（已抓 ${j.records} 个角色，命中 ${state.rows.length} 个）`;
        else {
          $('progText').textContent = '扫描出错';
          showError(j.error || '未知错误');
        }
      }
    } catch (e) {
      $('progText').textContent = '进度查询失败';
      setBusy(false);
    }
  };
  tick();
}

function renderProgress(j) {
  let pct = j.pagesTotal ? Math.min(100, Math.round(j.pagesDone / j.pagesTotal * 100)) : (j.shardsDone && j.shardsTotal ? Math.round(j.shardsDone / j.shardsTotal * 100) : 0);
  // 列表页翻完后进入「法宝详情」阶段：进度条改按详情完成度走
  if (j.detailTotal && (!j.pagesTotal || j.pagesDone >= j.pagesTotal)) pct = Math.min(100, Math.round(j.detailDone / j.detailTotal * 100));
  $('barIn').style.width = pct + '%';
  const detailPart = j.detailTotal ? ` · 法宝详情 ${j.detailDone}/${j.detailTotal}` : '';
  $('progText').textContent = `${j.prefetch ? '预热中' : '扫描中'} ${pct}% · 分片 ${j.shardsDone}/${j.shardsTotal} · 页 ${j.pagesDone}/${j.pagesTotal}${detailPart}`;
  $('progEta').textContent = j.etaSec != null ? `预计剩余约 ${j.etaSec}s` : '';
  $('stats').innerHTML = [
    `已扫角色 <b>${j.records}</b>`,
    j.detailTotal ? `法宝详情 <b>${j.detailDone}/${j.detailTotal}</b>` : '',
    `命中 <b>${j.hits}</b>`,
    `请求成功 <b>${j.reqOk}</b>`,
    `失败 <b>${j.reqFail}</b>`,
    j.guard?.budget?.enabled ? `请求预算 <b>${j.guard.budget.used}/${j.guard.budget.limit}</b>` : '',
    j.guard ? `限速 <b>${j.guard.rate}</b>/秒` : '',
    `耗时 <b>${(j.elapsedMs / 1000).toFixed(1)}s</b>`,
  ].filter(Boolean).join('');
  if (j.guard && $('badgeGuard')) {
    $('badgeGuard').textContent = j.guard.tripped ? '账号保护 已熔断' : `账号保护 · ${j.guard.rate} 请求/秒`;
    $('badgeGuard').className = 'badge ' + (j.guard.tripped ? 'bad' : 'ok');
  }
  if (j.budgetHit && j.error && !$('errBar').innerHTML) {
    showError(j.error + '（已抓到的结果照常显示；要更全请收窄条件或调大请求预算）');
  }
  const log = (j.log || []).join('\n');
  const pre = $('logPre');
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = log;
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

/* ---------------- 结果渲染 ---------------- */
function renderRows() {
  const tbody = $('tbody');
  const k = state.sortKey, asc = state.sortAsc;
  const nf = new Intl.NumberFormat('zh-CN');
  const rows = state.rows.slice().sort((a, b) => {
    let x = a[k], y = b[k];
    if (x == null) x = asc ? Infinity : -Infinity;
    if (y == null) y = asc ? Infinity : -Infinity;
    if (typeof x === 'number' && typeof y === 'number') return asc ? x - y : y - x;
    return asc ? String(x).localeCompare(String(y), 'zh') : String(y).localeCompare(String(x), 'zh');
  });
  tbody.innerHTML = rows.map((r, i) => `
    <tr>
      <td class="w40">${i + 1}</td>
      <td>${esc(r.area)}-${esc(r.server)}</td>
      <td class="right num price">¥${nf.format(Math.round(r.price))}</td>
      <td class="right num">${r.level}</td>
      <td>${esc(r.school || '')}</td>
      <td class="right num lv">${r.fabaoLevel ?? '—'}</td>
      <td>${r.equipped ? '<span class="tagEq">已装备</span>' : '<span class="tagBag">背包</span>'}</td>
      <td>${esc(r.onsaleDesc || (r.scannedAt ? new Date(r.scannedAt).toLocaleDateString('zh-CN') : ''))}</td>
      <td><a class="open" href="${r.url}" target="_blank" rel="noopener">打开藏宝阁 ↗</a></td>
    </tr>`).join('');
  const cnt = $('resTitle');
  cnt.innerHTML = `结果 <span>${rows.length}</span>`;
  $('emptyTip').style.display = rows.length ? 'none' : '';
  $('emptyTip').textContent = rows.length ? '' : (state.jobId ? '没有命中的角色' : '填好条件后点「开始搜索」');
  $('btnExport').disabled = !rows.length;

  document.querySelectorAll('#tbl thead th[data-k]').forEach(th => {
    th.classList.toggle('sorted', th.dataset.k === k);
    th.textContent = th.textContent.replace(/[\s▲▼]+$/, '') + (th.dataset.k === k ? (asc ? ' ▲' : ' ▼') : '');
  });
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function exportCsv() {
  const head = ['区服', '服务器', '价格(元)', '角色等级', '门派', '法宝', '层数', '装备位', '上架时间', '链接'];
  const lines = [head.join(',')];
  for (const r of state.rows) {
    lines.push([`${r.area}-${r.server}`, r.server, Math.round(r.price), r.level, r.school, r.fabaoName, r.fabaoLevel ?? '', r.equipped ? '已装备' : '背包', r.onsaleDesc, r.url]
      .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `cbg-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

/* 挂在主服务 /cbg/ 下时显示「← 首页」返回链接（单独跑 17399 时没有首页可回） */
(function initHomeBack() {
  const a = $('homeBack');
  if (!a) return;
  if (API) { a.hidden = false; a.href = '/'; }
})();

/* 内嵌模式（主界面右侧 iframe 里打开：/cbg/?embed=1）
   → 主界面已经有标题和导航，这里把重复的品牌头收掉，只留查询区 + 徽章 */
(function initEmbed() {
  const on = new URLSearchParams(location.search).get('embed') === '1';
  if (!on) return;
  document.body.classList.add('embed');
  const a = $('homeBack');
  if (a) a.hidden = true;
})();

boot();
