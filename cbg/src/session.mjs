/**
 * 本地登录凭证（藏宝阁 cookie）落盘
 *
 * 解决的问题：以前 cookie 只放内存，取 cookie 又必须去 CDP 浏览器里读。
 * 于是「关掉登录窗口 / 关掉本工具 / 重启电脑」之后，cookie 全没了，
 * 界面就变回「未登录」，又得重新扫码一次 —— 非常烦。
 *
 * 现在：从浏览器拿到 cookie 的那一刻就落盘到 data/session.json，
 * 以后优先用磁盘上的凭证直连接口；只有它被服务端判过期时才需要重新扫码。
 * 凭证只保存在本机、只用于藏宝阁接口请求，随时可在界面上清除。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
export const SESSION_FILE = path.join(DATA, 'session.json');

/** 读取本地凭证；没有/损坏返回 null */
export function loadSession() {
  try {
    const j = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    if (!j || typeof j.cookie !== 'string' || !j.cookie) return null;
    const savedAt = Number(j.savedAt) || 0;
    return {
      cookie: j.cookie,
      savedAt,
      source: j.source || 'browser',
      ageDays: savedAt ? Math.floor((Date.now() - savedAt) / 86400000) : null,
    };
  } catch {
    return null;
  }
}

/**
 * 写入凭证（原子写：先写 .tmp 再 rename，避免断电/被杀时留下半个文件）。
 * cookie 没变化就不重写，减少磁盘写。
 */
export function saveSession(cookie, { source = 'browser', note = '' } = {}) {
  if (!cookie) return null;
  const cur = loadSession();
  if (cur && cur.cookie === cookie) return cur;
  const rec = { v: 1, cookie, savedAt: Date.now(), source, note };
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = SESSION_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec), 'utf8');
    fs.renameSync(tmp, SESSION_FILE);
  } catch { /* 落盘失败不影响本次使用，下次再写 */ }
  return rec;
}

/** 清除本地凭证（服务端判定失效 / 用户主动退出时） */
export function clearSession() {
  let removed = false;
  try { fs.unlinkSync(SESSION_FILE); removed = true; } catch { /* 本来就没有 */ }
  try { fs.unlinkSync(SESSION_FILE + '.tmp'); } catch { /* 忽略 */ }
  return removed;
}

/** 给界面看的状态（不含 cookie 内容，避免登录凭证泄露到前端） */
export function sessionInfo() {
  const s = loadSession();
  if (!s) return { exists: false };
  return {
    exists: true,
    savedAt: s.savedAt,
    ageDays: s.ageDays,
    source: s.source,
    bytes: s.cookie.length,
    cookieNames: s.cookie.split(';').map(x => x.split('=')[0].trim()).filter(Boolean).slice(0, 14),
  };
}
