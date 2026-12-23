import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** 常见浏览器可执行文件候选（Windows） */
function browserCandidates() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env['LOCALAPPDATA'] || '';
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Mozilla Firefox', 'firefox.exe'),
  ].filter(Boolean);
}

/**
 * 用「浏览器程序本身」打开本地 HTML / URL，绕开 Windows 文件关联
 * （本机 .html 关联被改成 notepad++，双击/start 会变记事本）。
 */
export function openInBrowser(fileOrUrl) {
  const isUrl = /^https?:\/\//i.test(fileOrUrl);
  const target = isUrl ? fileOrUrl : 'file:///' + path.resolve(fileOrUrl).replace(/\\/g, '/');

  if (process.platform !== 'win32') {
    try {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
      return true;
    } catch { return false; }
  }
  for (const exe of browserCandidates()) {
    try {
      if (!fs.existsSync(exe)) continue;
      spawn(exe, [target], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      return true;
    } catch { /* 试下一个 */ }
  }
  // 兜底：老办法（依赖文件关联，可能被改成记事本）
  try {
    spawn('cmd', ['/c', 'start', '', isUrl ? target : path.resolve(fileOrUrl)],
      { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch { return false; }
}

/**
 * 找最新报告：优先工具根目录的「最新报告.html」，其次 output 下最新的 cbg-*.html。
 * @param {string} root 工具根目录
 * @returns {string|null}
 */
export function findLatestReport(root) {
  const candidates = [];
  const latest = fs.existsSync(root)
    ? fs.readdirSync(root).filter(f => f.endsWith('.html'))
    : [];
  for (const f of latest) {
    const p = path.join(root, f);
    try { candidates.push({ p, t: fs.statSync(p).mtimeMs }); } catch { /* 忽略 */ }
  }
  const outDir = path.join(root, 'output');
  if (fs.existsSync(outDir)) {
    for (const f of fs.readdirSync(outDir)) {
      if (!/\.html$/i.test(f)) continue;
      const p = path.join(outDir, f);
      try { candidates.push({ p, t: fs.statSync(p).mtimeMs }); } catch { /* 忽略 */ }
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.t - a.t);
  return candidates[0].p;
}
