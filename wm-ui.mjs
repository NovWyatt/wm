#!/usr/bin/env node
// wm-ui — giao diện desktop nhẹ cho wm (chạy cục bộ 127.0.0.1, mở cửa sổ app riêng bằng Edge --app).
// Dùng chung data/registry.json và lệnh wm.mjs, không cài gói ngoài.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WM_MJS = path.join(HERE, 'wm.mjs');
const DATA = process.env.WM_HOME || path.join(HERE, 'data');
const REG_FILE = path.join(DATA, 'registry.json');
const PROFILES_DIR = path.join(DATA, 'profiles');
const LOCK_FILE = path.join(DATA, '.ui-lock.json');
const CONFIG_FILES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
const IS_WIN = process.platform === 'win32';
const IDLE_EXIT_MS = 20_000;

const resolvePath = (p) => path.resolve(p);
const samePath = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);

// ---------- đọc registry & wrangler config (không bao giờ đọc/trả về token) ----------

function loadRegistry() {
  if (!fs.existsSync(REG_FILE)) {
    const roots = [path.join(os.homedir(), 'Desktop')].filter((p) => fs.existsSync(p));
    return { version: 1, active: null, scanRoots: roots, profiles: {}, projects: {} };
  }
  return JSON.parse(fs.readFileSync(REG_FILE, 'utf8'));
}

function saveRegistry(reg) {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = `${REG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
  fs.renameSync(tmp, REG_FILE);
}

function* ancestors(dir) {
  let d = resolvePath(dir);
  while (true) {
    yield d;
    const up = path.dirname(d);
    if (up === d) return;
    d = up;
  }
}

function findMapping(reg, start) {
  for (const d of ancestors(start)) {
    for (const [root, m] of Object.entries(reg.projects || {})) {
      if (samePath(root, d)) return { root, ...m };
    }
  }
  return null;
}

function parseJsonc(text) {
  const strip = (src, onChar) => {
    let res = '';
    let inStr = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        res += ch;
        if (ch === '\\') { res += src[++i] ?? ''; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; res += ch; continue; }
      const r = onChar(src, i);
      if (r === null) { res += ch; continue; }
      res += r.text;
      i = r.next - 1;
    }
    return res;
  };
  const noComments = strip(text.replace(/^\uFEFF/, ''), (s, i) => {
    if (s[i] === '/' && s[i + 1] === '/') {
      let j = i; while (j < s.length && s[j] !== '\n') j++;
      return { text: '', next: j };
    }
    if (s[i] === '/' && s[i + 1] === '*') {
      const j = s.indexOf('*/', i + 2);
      return { text: '', next: j < 0 ? s.length : j + 2 };
    }
    return null;
  });
  const noTrailing = strip(noComments, (s, i) => {
    if (s[i] !== ',') return null;
    let j = i + 1; while (j < s.length && /\s/.test(s[j])) j++;
    return s[j] === '}' || s[j] === ']' ? { text: '', next: i + 1 } : null;
  });
  return JSON.parse(noTrailing);
}

function readWranglerConfig(dir) {
  for (const f of CONFIG_FILES) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    try {
      if (f.endsWith('.toml')) {
        const top = text.split(/^\s*\[/m)[0];
        const get = (k) => (top.match(new RegExp(`^\\s*${k}\\s*=\\s*["']([^"']+)["']`, 'm')) || [])[1];
        return { file, filename: f, name: get('name') || null, accountId: get('account_id') || null };
      }
      const j = parseJsonc(text);
      return { file, filename: f, name: j.name || null, accountId: j.account_id || null };
    } catch (e) {
      return { file, filename: f, error: e.message };
    }
  }
  return null;
}

function hasOAuthConfig(p) {
  const dir = path.join(p.home, '.wrangler', 'config');
  return ['default.toml', 'default.enc'].some((f) => fs.existsSync(path.join(dir, f)));
}

function hasNonEmptyToken(p) {
  const file = path.join(p.home, 'token.env');
  if (!fs.existsSync(file)) return false;
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.*?)\s*$/i);
      if (m && m[1].replace(/^(['"])(.*)\1$/, '$2').trim()) return true;
    }
  } catch { /* bỏ qua */ }
  return false;
}

function scanProjects(roots, maxDepth = 5) {
  const found = [];
  const seen = new Set();
  const walk = (d, depth) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some((e) => e.isFile() && CONFIG_FILES.includes(e.name))) {
      const key = IS_WIN ? d.toLowerCase() : d;
      if (!seen.has(key)) { seen.add(key); found.push(d); }
    }
    if (depth >= maxDepth) return;
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('$')) continue;
      if (['node_modules', 'dist', 'build', 'out', 'vendor', 'coverage', '__pycache__', 'venv', 'target', '.git'].includes(e.name)) continue;
      walk(path.join(d, e.name), depth + 1);
    }
  };
  for (const r of roots || []) {
    if (r && fs.existsSync(r)) walk(resolvePath(r), 0);
  }
  return found;
}

function buildState() {
  const reg = loadRegistry();
  const profiles = Object.entries(reg.profiles || {}).map(([name, p]) => {
    const linkedCount = Object.values(reg.projects || {}).filter((m) => m.profile === name).length;
    const status = p.type === 'token'
      ? (hasNonEmptyToken(p) ? (p.loggedIn === false ? 'expired' : 'ready') : 'empty_token')
      : (!hasOAuthConfig(p) ? 'unauthenticated' : p.loggedIn === false ? 'expired' : 'ready');
    return {
      name,
      type: p.type || 'oauth',
      email: p.email || null,
      authType: p.authType || null,
      imported: Boolean(p.imported),
      home: p.home,
      checkedAt: p.checkedAt || null,
      loggedIn: p.loggedIn !== false,
      status,
      isDefault: reg.active === name,
      linkedCount,
      accounts: p.accounts || [],
    };
  });

  const profileMap = new Map(profiles.map((p) => [p.name, p]));
  const accountNameOf = (profName, accId) => {
    const p = profileMap.get(profName);
    return p?.accounts?.find((a) => a.id === accId)?.name || null;
  };

  const scanned = scanProjects(reg.scanRoots || []);
  const items = [];
  const covered = new Set();
  const norm = (d) => (IS_WIN ? resolvePath(d).toLowerCase() : resolvePath(d));

  for (const dir of scanned) {
    covered.add(norm(dir));
    const cfg = readWranglerConfig(dir);
    const m = findMapping(reg, dir);
    const inherited = Boolean(m && !samePath(m.root, dir));
    const mismatch = Boolean(m && cfg?.accountId && cfg.accountId !== m.account);
    const pinned = Boolean(m && cfg?.accountId && cfg.accountId === m.account);
    const state = !m ? 'unlinked' : mismatch ? 'mismatch' : 'linked';
    items.push({
      dir,
      name: cfg?.name || path.basename(dir),
      configFile: cfg?.filename || null,
      configAccountId: cfg?.accountId || null,
      configError: cfg?.error || null,
      exists: true,
      state,
      profile: m?.profile || null,
      email: m ? (profileMap.get(m.profile)?.email || null) : null,
      accountId: m?.account || null,
      accountName: m ? accountNameOf(m.profile, m.account) : null,
      mappingRoot: m?.root || null,
      inherited,
      pinned,
      linkedAt: m?.linkedAt || null,
    });
  }

  // Thêm các thư mục đã gắn trong registry nhưng không nằm trong scanRoots hoặc là thư mục cha / bị xoá.
  for (const [root, m] of Object.entries(reg.projects || {})) {
    const key = norm(root);
    if (covered.has(key)) continue;
    const exists = fs.existsSync(root);
    const cfg = exists ? readWranglerConfig(root) : null;
    const mismatch = Boolean(cfg?.accountId && cfg.accountId !== m.account);
    const pinned = Boolean(cfg?.accountId && cfg.accountId === m.account);
    const hasChildren = items.some((it) => it.inherited && it.mappingRoot && samePath(it.mappingRoot, root));
    items.push({
      dir: root,
      name: cfg?.name || path.basename(root),
      configFile: cfg?.filename || null,
      configAccountId: cfg?.accountId || null,
      configError: cfg?.error || null,
      exists,
      isParentGroup: hasChildren && !cfg,
      state: !exists ? 'missing' : mismatch ? 'mismatch' : 'linked',
      profile: m.profile,
      email: profileMap.get(m.profile)?.email || null,
      accountId: m.account,
      accountName: accountNameOf(m.profile, m.account),
      mappingRoot: root,
      inherited: false,
      pinned,
      linkedAt: m.linkedAt || null,
    });
  }

  const order = { mismatch: 0, missing: 1, unlinked: 2, linked: 3 };
  items.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.dir.localeCompare(b.dir));

  return {
    dataDir: DATA,
    wmDir: HERE,
    dashboardUrl: reg.dashboardUrl || process.env.WM_DASHBOARD_URL || null,
    activeProfile: reg.active || null,
    scanRoots: reg.scanRoots || [],
    profiles,
    projects: items,
  };
}

// ---------- gọi wm.mjs & tiện ích Windows ----------

let busyJobs = 0;

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function runWm(args, { cwd = HERE, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    busyJobs += 1;
    const child = spawn(process.execPath, [WM_MJS, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      busyJobs -= 1;
      resolve({ code: 1, output: String(e.message || e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      busyJobs -= 1;
      const combined = [stripAnsi(stderr).trim(), stripAnsi(stdout).trim()].filter(Boolean).join('\n');
      resolve({ code: code ?? 1, output: combined });
    });
  });
}

function pickFolderDialog(initialDir = '') {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve({ cancelled: true, path: null });
    const baseDir = initialDir && fs.existsSync(initialDir) ? initialDir : os.homedir();
    const safeInit = String(baseDir).replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$f.Description = 'Chon thu muc du an Cloudflare / Wrangler'",
      `$f.SelectedPath = '${safeInit}'`,
      '$f.ShowNewFolderButton = $true',
      '$top = New-Object System.Windows.Forms.Form',
      '$top.TopMost = $true',
      '$res = $f.ShowDialog($top)',
      '$top.Dispose()',
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $f.SelectedPath }",
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('close', () => {
      const picked = out.trim();
      resolve({ cancelled: !picked, path: picked || null });
    });
    child.on('error', () => resolve({ cancelled: true, path: null }));
  });
}

function openExplorer(dir) {
  if (!IS_WIN || !dir || !fs.existsSync(dir)) return false;
  spawn('explorer.exe', [resolvePath(dir)], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

function openTerminal(dir) {
  if (!IS_WIN || !dir || !fs.existsSync(dir)) return false;
  const safe = resolvePath(dir).replace(/'/g, "''");
  const wmSafe = HERE.replace(/'/g, "''");
  const init = `$env:PATH = '${wmSafe};' + $env:PATH; Set-Location -LiteralPath '${safe}'; wm`;
  spawn('powershell.exe', ['-NoExit', '-Command', init], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

function openOAuthTerminal(name, noBrowser) {
  if (!IS_WIN) return false;
  const safeName = String(name).replace(/[^a-z0-9_-]/gi, '');
  const wmSafe = HERE.replace(/'/g, "''");
  const flag = noBrowser ? ' --no-browser' : '';
  const cmd = `$env:PATH = '${wmSafe};' + $env:PATH; Write-Host '[wm] Dang nhap ho so ${safeName}...' -ForegroundColor Cyan; node '${path.join(HERE, 'wm.mjs').replace(/'/g, "''")}' add ${safeName}${flag}; Write-Host ''; Write-Host 'Xong! Dong cua so nay va bam Lam moi trong WM Manager.' -ForegroundColor Green`;
  spawn('powershell.exe', ['-NoExit', '-Command', cmd], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

// ---------- mở cửa sổ ứng dụng (Edge --app hoặc trình duyệt mặc định) ----------

function findEdge() {
  if (!IS_WIN) return null;
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function launchWindow(url) {
  if (!IS_WIN) return;
  const edge = findEdge();
  if (edge) {
    const profileDir = path.join(DATA, '.edge-app-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    spawn(edge, [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      '--window-size=1180,780',
      '--no-first-run',
      '--no-default-browser-check',
    ], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

// ---------- giao diện HTML/CSS/JS ----------

function renderAppHtml(token) {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WM Manager — Tài khoản Cloudflare & Dự án</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23e8731a'/%3E%3Ctext x='16' y='21' font-family='Segoe UI,sans-serif' font-size='13' font-weight='700' text-anchor='middle' fill='%23fff'%3EWM%3C/text%3E%3C/svg%3E">
<style>
:root{
  --bg:#f5f4f0;--panel:#fff;--ink:#1b1a18;--muted:#68655e;--faint:#9b978e;--line:#e4e0d8;--chip:#f0ede6;
  --accent:#e8731a;--accent-bg:rgba(232,115,26,.11);
  --ok:#278554;--ok-bg:rgba(39,133,84,.11);
  --warn:#b97b07;--warn-bg:rgba(185,123,7,.12);
  --bad:#c42b2b;--bad-bg:rgba(196,43,43,.11);
  --shadow:0 1px 2px rgba(20,16,10,.05),0 6px 20px rgba(20,16,10,.04);
  color-scheme:light;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#131312;--panel:#1c1b19;--ink:#eceae4;--muted:#a4a097;--faint:#6e6b64;--line:#2d2b27;--chip:#262421;
    --accent:#f38b3c;--accent-bg:rgba(243,139,60,.15);
    --ok:#4ab87d;--ok-bg:rgba(74,184,125,.14);
    --warn:#e4ad3d;--warn-bg:rgba(228,173,61,.15);
    --bad:#f15e5e;--bad-bg:rgba(241,94,94,.15);
    --shadow:none;
    color-scheme:dark;
  }
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;font-feature-settings:"tnum"}
button,input,select,textarea{font:inherit;color:inherit}
.app{max-width:1240px;margin:0 auto;padding:16px 18px 40px}
header.bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:16px;letter-spacing:-.01em}
.logo{width:28px;height:28px;border-radius:8px;background:var(--accent);color:#fff;display:grid;place-items:center;font-size:12px;font-weight:800}
.brand small{font-weight:400;color:var(--muted);font-size:12.5px}
.spacer{flex:1}
.btn{padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel);cursor:pointer;font-size:13px;display:inline-flex;align-items:center;gap:6px;text-decoration:none}
.btn:hover{border-color:var(--faint)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.btn.primary:hover{filter:brightness(1.06)}
.btn.danger{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 35%,var(--line))}
.btn.danger:hover{background:var(--bad-bg)}
.btn.sm{padding:4px 9px;font-size:12px;border-radius:7px}
.tabs{display:flex;gap:6px;border-bottom:1px solid var(--line);margin-bottom:16px}
.tab{padding:9px 14px;border:0;background:none;cursor:pointer;color:var(--muted);font-weight:600;border-bottom:2px solid transparent;margin-bottom:-1px}
.tab:hover{color:var(--ink)}
.tab.on{color:var(--accent);border-bottom-color:var(--accent)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:16px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:11px;padding:12px 14px;box-shadow:var(--shadow)}
.stat b{display:block;font-size:22px;font-weight:700;line-height:1.15}
.stat span{font-size:12px;color:var(--muted)}
.stat.warn b{color:var(--warn)}
.stat.bad b{color:var(--bad)}
.stat.ok b{color:var(--ok)}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
.search{flex:1;min-width:220px;max-width:360px;padding:7px 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel)}
.pills{display:flex;gap:6px;flex-wrap:wrap}
.pill{padding:5px 10px;border-radius:999px;border:1px solid var(--line);background:var(--panel);color:var(--muted);cursor:pointer;font-size:12.5px}
.pill.on{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);overflow:hidden;margin-bottom:14px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:600;font-size:12px;color:var(--muted);padding:10px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:0}
.sub{color:var(--muted);font-size:12px;margin-top:2px;word-break:break-all}
.mono{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:12px}
.badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap}
.badge.ok{background:var(--ok-bg);color:var(--ok)}
.badge.warn{background:var(--warn-bg);color:var(--warn)}
.badge.bad{background:var(--bad-bg);color:var(--bad)}
.badge.muted{background:var(--chip);color:var(--muted)}
.tag{display:inline-block;padding:1px 7px;border-radius:6px;background:var(--chip);border:1px solid var(--line);color:var(--muted);font-size:11.5px;margin-right:4px}
.actions{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:12px}
.pcard{padding:16px}
.pcard h3{margin:0;font-size:16px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.acclist{margin:10px 0;padding:0;list-style:none;border-top:1px solid var(--line)}
.acclist li{padding:7px 0;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
.acclist li:last-child{border-bottom:0}
.notice{padding:11px 14px;border-radius:10px;border:1px solid color-mix(in srgb,var(--accent) 40%,var(--line));background:var(--accent-bg);font-size:13px;margin-bottom:14px}
.console{background:#121210;color:#e8e6df;border-radius:10px;padding:12px 14px;font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:12.5px;white-space:pre-wrap;max-height:240px;overflow:auto;margin-top:10px;border:1px solid var(--line)}
.toast{position:fixed;right:18px;bottom:18px;background:var(--ink);color:var(--bg);padding:10px 14px;border-radius:10px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.22);opacity:0;transform:translateY(8px);transition:.2s;pointer-events:none;z-index:50;max-width:420px}
.toast.show{opacity:1;transform:translateY(0)}
dialog{border:1px solid var(--line);border-radius:14px;background:var(--panel);color:var(--ink);padding:0;width:min(540px,94vw);box-shadow:0 20px 60px rgba(0,0,0,.35)}
dialog::backdrop{background:rgba(0,0,0,.48)}
.mhead{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between}
.mhead h3{margin:0;font-size:15.5px}
.mbody{padding:16px 18px}
.mfoot{padding:12px 18px;border-top:1px solid var(--line);display:flex;justify-content:flex-end;gap:8px}
.field{margin-bottom:12px}
.field label{display:block;font-size:12.5px;font-weight:600;color:var(--muted);margin-bottom:4px}
.field input,.field select,.field textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg)}
.row{display:flex;gap:8px;align-items:center}
.check{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
.check input{width:auto}
.hidden{display:none!important}
.hint{font-size:12px;color:var(--muted);margin-top:4px}
</style>
</head>
<body>
<div class="app">
  <header class="bar">
    <div class="brand"><div class="logo">WM</div><div>WM Manager <small>Quản lý tài khoản Cloudflare & dự án Wrangler</small></div></div>
    <div class="spacer"></div>
    <button class="btn primary" id="btnNewLink">+ Gắn dự án mới</button>
    <button class="btn" id="btnNewProfile">+ Thêm tài khoản</button>
    <button class="btn" id="btnReload">Quét lại</button>
    <a class="btn hidden" id="btnDashboard" target="_blank" rel="noopener">CF Dashboard ↗</a>
  </header>

  <nav class="tabs">
    <button class="tab on" data-tab="projects">Dự án (<span id="cntProj">0</span>)</button>
    <button class="tab" data-tab="profiles">Tài khoản (<span id="cntProf">0</span>)</button>
    <button class="tab" data-tab="roots">Thư mục quét & Cài đặt</button>
  </nav>

  <section id="tab-projects">
    <div class="stats" id="stats"></div>
    <div class="toolbar">
      <input class="search" id="q" type="search" placeholder="Tìm tên dự án, đường dẫn, hồ sơ, account ID...">
      <div class="pills" id="pills"></div>
    </div>
    <div class="card"><div class="scroll">
      <table>
        <thead><tr>
          <th>Trạng thái</th>
          <th>Dự án / Thư mục</th>
          <th>Tài khoản đang gắn</th>
          <th style="text-align:right">Thao tác</th>
        </tr></thead>
        <tbody id="projBody"></tbody>
      </table>
    </div></div>
  </section>

  <section id="tab-profiles" class="hidden">
    <div class="notice">
      <b>Khuyến nghị chọn kiểu xác thực:</b> Dùng <b>OAuth (đăng nhập trình duyệt)</b> cho dùng hằng ngày để tự có đầy đủ mọi quyền <code>wrangler</code> mà không cần chọn từng quyền. Chỉ cần <b>API Token</b> nếu bạn muốn tránh hết phiên OAuth hoặc dùng tài khoản CI/tự động hoá. Riêng việc <b>gắn / gỡ dự án</b> không cần tạo token.
    </div>
    <div class="grid" id="profGrid"></div>
  </section>

  <section id="tab-roots" class="hidden">
    <div class="card pcard">
      <h3>Thư mục tự động quét dự án Wrangler</h3>
      <p class="hint">WM Manager sẽ quét các thư mục này để phát hiện dự án có <code>wrangler.jsonc</code>, <code>wrangler.json</code> hoặc <code>wrangler.toml</code>.</p>
      <div id="rootsList" style="margin:12px 0"></div>
      <div class="row">
        <input id="newRootInput" placeholder="C:\\Projects hoặc chọn bằng nút bên cạnh..." style="flex:1;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg)">
        <button class="btn" id="btnPickRoot">Chọn thư mục...</button>
        <button class="btn primary" id="btnAddRoot">Thêm</button>
      </div>
    </div>
    <div class="card pcard">
      <h3>Thông tin cục bộ</h3>
      <div id="sysInfo" class="sub" style="line-height:1.8"></div>
      <div class="row" style="margin-top:12px">
        <button class="btn" id="btnOpenWmDir">Mở thư mục wm</button>
        <button class="btn danger" id="btnQuit">Tắt hẳn WM Manager</button>
      </div>
    </div>
  </section>

  <div id="consoleBox" class="card pcard hidden">
    <div class="row" style="justify-content:space-between">
      <b id="consoleTitle">Kết quả lệnh</b>
      <button class="btn sm" id="btnCloseConsole">Đóng</button>
    </div>
    <pre class="console" id="consoleOut"></pre>
  </div>
</div>

<!-- Modal gắn / đổi tài khoản cho dự án -->
<dialog id="dlgLink">
  <form method="dialog" id="formLink">
    <div class="mhead"><h3 id="dlgLinkTitle">Gắn tài khoản cho dự án</h3><button type="button" class="btn sm" onclick="dlgLink.close()">✕</button></div>
    <div class="mbody">
      <div class="field">
        <label>Thư mục dự án</label>
        <div class="row">
          <input id="linkDir" required placeholder="C:\\Projects\\my-worker">
          <button type="button" class="btn" id="btnPickDir">Chọn...</button>
        </div>
        <div class="hint" id="linkDirInfo">Gắn thư mục cha sẽ áp dụng cho mọi thư mục con bên trong.</div>
      </div>
      <div class="field">
        <label>Hồ sơ Cloudflare</label>
        <select id="linkProfile" required></select>
      </div>
      <div class="field">
        <label>Account</label>
        <select id="linkAccount" required></select>
      </div>
      <label class="check"><input type="checkbox" id="linkPin" checked> Tự động ghi <code>account_id</code> vào file wrangler config (<code>wm pin</code>) để chống deploy nhầm</label>
    </div>
    <div class="mfoot">
      <button type="button" class="btn" onclick="dlgLink.close()">Huỷ</button>
      <button type="submit" class="btn primary" id="btnSaveLink">Lưu gắn tài khoản</button>
    </div>
  </form>
</dialog>

<!-- Modal thêm tài khoản mới -->
<dialog id="dlgProfile">
  <form method="dialog" id="formProfile">
    <div class="mhead"><h3>Thêm tài khoản Cloudflare mới</h3><button type="button" class="btn sm" onclick="dlgProfile.close()">✕</button></div>
    <div class="mbody">
      <div class="field">
        <label>Tên ngắn cho hồ sơ (chữ, số, -, _)</label>
        <input id="profName" required pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" placeholder="vd: personal, work, client-a">
      </div>
      <div class="field">
        <label>Cách đăng nhập</label>
        <select id="profMode">
          <option value="oauth">OAuth qua trình duyệt (Khuyên dùng — đủ mọi quyền wrangler)</option>
          <option value="oauth_nobrowser">OAuth in link (mở ở cửa sổ ẩn danh nếu trình duyệt đang login nick khác)</option>
          <option value="token">API Token (dán trực tiếp, không lo hết hạn phiên OAuth)</option>
          <option value="import">Import thư mục XDG_CONFIG_HOME có sẵn .wrangler</option>
        </select>
      </div>
      <div class="field hidden" id="fieldToken">
        <label>Cloudflare API Token</label>
        <input id="profToken" type="password" placeholder="Dán CLOUDFLARE_API_TOKEN (lưu riêng trong data/profiles/.../token.env)">
        <div class="hint">Tạo tại dash.cloudflare.com/profile/api-tokens → template <b>Edit Cloudflare Workers</b> (thêm D1/KV/R2/Pages/Queues nếu dự án dùng).</div>
      </div>
      <div class="field hidden" id="fieldImport">
        <label>Thư mục chứa <code>.wrangler</code></label>
        <div class="row">
          <input id="profImportDir" placeholder="C:\\...\\.wrangler-home">
          <button type="button" class="btn" id="btnPickImport">Chọn...</button>
        </div>
      </div>
    </div>
    <div class="mfoot">
      <button type="button" class="btn" onclick="dlgProfile.close()">Huỷ</button>
      <button type="submit" class="btn primary">Tạo hồ sơ</button>
    </div>
  </form>
</dialog>

<div class="toast" id="toast"></div>

<script>
const TOKEN = ${JSON.stringify(token)};
let STATE = null;
let FILTER = 'all';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const shortId = (id) => id ? id.slice(0, 8) + '…' : '?';

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3400);
}

function showConsole(title, text) {
  document.getElementById('consoleTitle').textContent = title;
  document.getElementById('consoleOut').textContent = text || '(không có đầu ra)';
  document.getElementById('consoleBox').classList.remove('hidden');
  document.getElementById('consoleBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-wm-token': TOKEN, ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

// Giữ SSE heartbeat để server tự tắt sạch khi người dùng đóng cửa sổ.
const es = new EventSource('/api/events?t=' + encodeURIComponent(TOKEN));
es.onerror = () => {};

async function loadState(silent = false) {
  STATE = await api('/api/state');
  render();
  if (!silent) toast('Đã cập nhật danh sách dự án & tài khoản');
}

function render() {
  if (!STATE) return;
  const projs = STATE.projects;
  const profs = STATE.profiles;
  const dashBtn = document.getElementById('btnDashboard');
  if (STATE.dashboardUrl) { dashBtn.href = STATE.dashboardUrl; dashBtn.classList.remove('hidden'); }
  else { dashBtn.classList.add('hidden'); }
  document.getElementById('cntProj').textContent = projs.length;
  document.getElementById('cntProf').textContent = profs.length;

  const nLinked = projs.filter((p) => p.state === 'linked').length;
  const nUnlinked = projs.filter((p) => p.state === 'unlinked').length;
  const nIssues = projs.filter((p) => p.state === 'mismatch' || p.state === 'missing').length;
  document.getElementById('stats').innerHTML = [
    '<div class="stat"><b>' + profs.length + '</b><span>Tài khoản Cloudflare</span></div>',
    '<div class="stat ok"><b>' + nLinked + '</b><span>Dự án đã gắn đúng</span></div>',
    '<div class="stat' + (nUnlinked ? ' warn' : '') + '"><b>' + nUnlinked + '</b><span>Dự án chưa gắn</span></div>',
    '<div class="stat' + (nIssues ? ' bad' : '') + '"><b>' + nIssues + '</b><span>Lệch / mất thư mục</span></div>',
  ].join('');

  const pills = [
    { id: 'all', label: 'Tất cả (' + projs.length + ')' },
    { id: 'linked', label: 'Đã gắn (' + nLinked + ')' },
    { id: 'unlinked', label: 'Chưa gắn (' + nUnlinked + ')' },
    ...(nIssues ? [{ id: 'issues', label: 'Cần sửa (' + nIssues + ')' }] : []),
    ...profs.map((p) => ({ id: 'p:' + p.name, label: p.name + ' (' + projs.filter((x) => x.profile === p.name).length + ')' })),
  ];
  document.getElementById('pills').innerHTML = pills.map((x) =>
    '<button class="pill' + (FILTER === x.id ? ' on' : '') + '" data-f="' + esc(x.id) + '">' + esc(x.label) + '</button>'
  ).join('');
  document.querySelectorAll('#pills .pill').forEach((b) => b.onclick = () => { FILTER = b.dataset.f; renderProjects(); });

  renderProjects();
  renderProfiles();
  renderRoots();
}

function renderProjects() {
  const q = document.getElementById('q').value.trim().toLowerCase();
  const list = STATE.projects.filter((p) => {
    if (FILTER === 'linked' && p.state !== 'linked') return false;
    if (FILTER === 'unlinked' && p.state !== 'unlinked') return false;
    if (FILTER === 'issues' && p.state !== 'mismatch' && p.state !== 'missing') return false;
    if (FILTER.startsWith('p:') && p.profile !== FILTER.slice(2)) return false;
    if (!q) return true;
    const hay = [p.name, p.dir, p.profile, p.email, p.accountId, p.accountName, p.configAccountId].join(' ').toLowerCase();
    return hay.includes(q);
  });

  const badgeOf = (p) => {
    if (p.state === 'linked') return '<span class="badge ok">Đã gắn</span>';
    if (p.state === 'unlinked') return '<span class="badge warn">Chưa gắn</span>';
    if (p.state === 'mismatch') return '<span class="badge bad">Lệch account</span>';
    return '<span class="badge bad">Mất thư mục</span>';
  };

  const rows = list.map((p) => {
    const accCell = p.profile
      ? '<div><b>' + esc(p.profile) + '</b>' + (p.email ? ' <span class="sub">· ' + esc(p.email) + '</span>' : '') + '</div>'
        + '<div class="sub">' + esc(p.accountName || '') + ' <span class="mono">(' + esc(shortId(p.accountId)) + ')</span>'
        + (p.pinned ? ' <span class="tag">Đã pin</span>' : (p.configFile && p.state === 'linked' ? ' <span class="tag">Chưa pin</span>' : ''))
        + (p.inherited ? ' <span class="tag" title="Thừa hưởng từ thư mục cha">qua ' + esc(p.mappingRoot) + '</span>' : '')
        + '</div>'
      : '<span class="sub">Chưa gắn hồ sơ nào' + (p.configAccountId ? ' · config ghi <span class="mono">' + esc(shortId(p.configAccountId)) + '</span>' : '') + '</span>';

    const mismatchInfo = p.state === 'mismatch'
      ? '<div class="sub" style="color:var(--bad)">Config ghi <span class="mono">' + esc(p.configAccountId) + '</span> khác hồ sơ gắn!</div>' : '';

    const btns = [];
    if (p.exists) {
      btns.push('<button class="btn sm primary" data-act="link" data-dir="' + esc(p.dir) + '">' + (p.profile ? 'Đổi' : 'Gắn') + '</button>');
    }
    if (p.profile) {
      const target = p.mappingRoot || p.dir;
      btns.push('<button class="btn sm danger" data-act="unlink" data-dir="' + esc(target) + '" title="' + (p.inherited ? 'Gỡ gắn ở thư mục cha ' + esc(target) : 'Gỡ tài khoản khỏi dự án') + '">Gỡ</button>');
    }
    if (p.exists && p.state === 'linked' && p.configFile && !p.pinned) {
      btns.push('<button class="btn sm" data-act="pin" data-dir="' + esc(p.dir) + '" title="Ghi account_id vào ' + esc(p.configFile) + '">Pin</button>');
    }
    if (p.exists && p.state === 'linked' && p.configFile) {
      btns.push('<button class="btn sm" data-act="dryrun" data-dir="' + esc(p.dir) + '" title="Chạy wm w deploy --dry-run">Thử deploy</button>');
    }
    if (p.exists) {
      btns.push('<button class="btn sm" data-act="term" data-dir="' + esc(p.dir) + '" title="Mở PowerShell tại dự án với wm sẵn sàng">Terminal</button>');
      btns.push('<button class="btn sm" data-act="open" data-dir="' + esc(p.dir) + '" title="Mở bằng Explorer">Thư mục</button>');
    }

    return '<tr><td>' + badgeOf(p) + '</td>'
      + '<td><b>' + esc(p.name) + '</b>' + (p.configFile ? ' <span class="tag">' + esc(p.configFile) + '</span>' : (p.isParentGroup ? ' <span class="tag">Thư mục cha</span>' : ''))
      + '<div class="sub mono">' + esc(p.dir) + '</div>' + mismatchInfo + '</td>'
      + '<td>' + accCell + '</td>'
      + '<td><div class="actions">' + btns.join('') + '</div></td></tr>';
  });

  document.getElementById('projBody').innerHTML = rows.join('') || '<tr><td colspan="4" class="sub" style="padding:18px;text-align:center">Không có dự án nào khớp bộ lọc.</td></tr>';
  document.querySelectorAll('#projBody button[data-act]').forEach((b) => b.onclick = () => onProjectAction(b.dataset.act, b.dataset.dir, b));
}

function renderProfiles() {
  const html = STATE.profiles.map((p) => {
    const st = p.status === 'ready' ? '<span class="badge ok">' + (p.type === 'token' ? 'API Token' : 'OAuth') + '</span>'
      : p.status === 'expired' ? '<span class="badge bad">Hết phiên</span>'
      : '<span class="badge warn">Chưa đăng nhập</span>';
    const def = p.isDefault ? '<span class="badge muted">Mặc định</span>' : '';
    const accs = (p.accounts || []).map((a) =>
      '<li><div><b>' + esc(a.name) + '</b><div class="sub mono">' + esc(a.id) + '</div></div>'
      + '<a class="btn sm" href="https://dash.cloudflare.com/' + encodeURIComponent(a.id) + '" target="_blank" rel="noopener">CF ↗</a></li>'
    ).join('') || '<li class="sub">Chưa có danh sách account — bấm Kiểm tra</li>';

    return '<div class="card pcard">'
      + '<h3>' + esc(p.name) + ' ' + st + ' ' + def + '</h3>'
      + '<div class="sub">' + esc(p.email || (p.type === 'token' ? 'Đăng nhập bằng API token' : 'Chưa rõ email')) + ' · ' + p.linkedCount + ' dự án đang gắn</div>'
      + '<ul class="acclist">' + accs + '</ul>'
      + '<div class="sub mono" style="margin-bottom:10px">' + esc(p.home) + (p.checkedAt ? ' · KT ' + esc(p.checkedAt.slice(0, 16).replace('T', ' ')) : '') + '</div>'
      + '<div class="actions" style="justify-content:flex-start">'
      + '<button class="btn sm" data-pact="refresh" data-name="' + esc(p.name) + '">Kiểm tra</button>'
      + (p.type !== 'token' ? '<button class="btn sm" data-pact="relogin" data-name="' + esc(p.name) + '">Đăng nhập lại</button>' : '')
      + '<button class="btn sm" data-pact="default" data-name="' + esc(p.name) + '">' + (p.isDefault ? 'Bỏ mặc định' : 'Đặt mặc định') + '</button>'
      + '<button class="btn sm danger" data-pact="remove" data-name="' + esc(p.name) + '">Xoá hồ sơ</button>'
      + '</div></div>';
  }).join('');
  document.getElementById('profGrid').innerHTML = html || '<div class="card pcard">Chưa có hồ sơ nào. Bấm <b>+ Thêm tài khoản</b> ở góc trên.</div>';
  document.querySelectorAll('#profGrid button[data-pact]').forEach((b) => b.onclick = () => onProfileAction(b.dataset.pact, b.dataset.name, b));
}

function renderRoots() {
  const roots = STATE.scanRoots || [];
  document.getElementById('rootsList').innerHTML = roots.map((r) =>
    '<div class="row" style="justify-content:space-between;padding:7px 10px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px">'
    + '<span class="mono">' + esc(r) + '</span>'
    + '<button class="btn sm danger" data-rmroot="' + esc(r) + '">Xoá</button></div>'
  ).join('') || '<div class="sub">Chưa cấu hình thư mục quét.</div>';
  document.querySelectorAll('button[data-rmroot]').forEach((b) => b.onclick = async () => {
    await api('/api/roots/remove', { method: 'POST', body: JSON.stringify({ dir: b.dataset.rmroot }) });
    await loadState(true);
    toast('Đã xoá thư mục quét');
  });
  document.getElementById('sysInfo').innerHTML =
    'Thư mục ứng dụng: <span class="mono">' + esc(STATE.wmDir) + '</span><br>'
    + 'Thư mục dữ liệu (registry & phiên): <span class="mono">' + esc(STATE.dataDir) + '</span><br>'
    + 'Hồ sơ mặc định (cho thư mục chưa gắn): <b>' + esc(STATE.activeProfile || 'Không đặt (chặn chạy nhầm)') + '</b>';
}

// ---------- hành động dự án ----------

async function onProjectAction(act, dir, btn) {
  try {
    if (act === 'link') return openLinkModal(dir);
    if (act === 'open') return api('/api/open', { method: 'POST', body: JSON.stringify({ dir }) });
    if (act === 'term') return api('/api/terminal', { method: 'POST', body: JSON.stringify({ dir }) });
    if (act === 'unlink') {
      if (!confirm('Gỡ gắn tài khoản khỏi:\\n' + dir + ' ?')) return;
      btn.disabled = true;
      const r = await api('/api/unlink', { method: 'POST', body: JSON.stringify({ dir }) });
      await loadState(true);
      toast(r.output || 'Đã gỡ gắn tài khoản');
      return;
    }
    if (act === 'pin') {
      btn.disabled = true;
      const r = await api('/api/pin', { method: 'POST', body: JSON.stringify({ dir }) });
      await loadState(true);
      toast(r.output || 'Đã pin account_id');
      return;
    }
    if (act === 'dryrun') {
      btn.disabled = true;
      toast('Đang chạy wm w deploy --dry-run...');
      const r = await api('/api/dryrun', { method: 'POST', body: JSON.stringify({ dir }) });
      showConsole('wm w deploy --dry-run (' + dir + ') · exit ' + r.code, r.output);
    }
  } catch (e) {
    toast('Lỗi: ' + e.message);
    showConsole('Lỗi thao tác', e.message);
  } finally {
    btn.disabled = false;
  }
}

async function onProfileAction(act, name, btn) {
  try {
    if (act === 'refresh') {
      btn.disabled = true;
      toast('Đang kiểm tra hồ sơ ' + name + '...');
      const r = await api('/api/profiles/refresh', { method: 'POST', body: JSON.stringify({ name }) });
      await loadState(true);
      showConsole('wm refresh ' + name + ' · exit ' + r.code, r.output);
      return;
    }
    if (act === 'relogin') {
      const noBrowser = confirm('Mở trình duyệt mặc định để đăng nhập lại "' + name + '"?\\n\\nChọn Cancel để in link (mở bằng cửa sổ ẩn danh).') === false;
      await api('/api/profiles/oauth', { method: 'POST', body: JSON.stringify({ name, noBrowser }) });
      toast('Đã mở cửa sổ PowerShell đăng nhập OAuth cho ' + name);
      return;
    }
    if (act === 'default') {
      const isCur = STATE.activeProfile === name;
      await api('/api/profiles/default', { method: 'POST', body: JSON.stringify({ name: isCur ? null : name }) });
      await loadState(true);
      toast(isCur ? 'Đã bỏ hồ sơ mặc định' : 'Đã đặt ' + name + ' làm hồ sơ mặc định');
      return;
    }
    if (act === 'remove') {
      if (!confirm('Xoá hồ sơ "' + name + '" khỏi danh sách wm? (Các dự án đang gắn hồ sơ này sẽ được gỡ gắn; file đăng nhập vẫn giữ trên đĩa.)')) return;
      await api('/api/profiles/remove', { method: 'POST', body: JSON.stringify({ name, force: true }) });
      await loadState(true);
      toast('Đã xoá hồ sơ ' + name);
    }
  } catch (e) {
    toast('Lỗi: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- modal gắn dự án ----------

const dlgLink = document.getElementById('dlgLink');
function populateAccounts(profName, preferredAccount) {
  const p = STATE.profiles.find((x) => x.name === profName);
  const sel = document.getElementById('linkAccount');
  const accs = p?.accounts || [];
  sel.innerHTML = accs.map((a) => '<option value="' + esc(a.id) + '">' + esc(a.name) + ' (' + esc(a.id) + ')</option>').join('')
    || '<option value="">(Hồ sơ chưa có account — chạy Kiểm tra trước)</option>';
  if (preferredAccount && accs.some((a) => a.id === preferredAccount)) sel.value = preferredAccount;
}

async function inspectDir(dir) {
  const info = document.getElementById('linkDirInfo');
  if (!dir) { info.textContent = 'Gắn thư mục cha sẽ áp dụng cho mọi thư mục con bên trong.'; return; }
  try {
    const r = await api('/api/inspect?dir=' + encodeURIComponent(dir));
    if (r.configFile) {
      info.textContent = 'Phát hiện ' + r.configFile + (r.name ? ' [' + r.name + ']' : '') + (r.accountId ? ' · đang ghi account_id ' + r.accountId : ' · chưa pin account_id');
      if (r.accountId) {
        const matchProf = STATE.profiles.find((p) => p.accounts.some((a) => a.id === r.accountId));
        if (matchProf) {
          document.getElementById('linkProfile').value = matchProf.name;
          populateAccounts(matchProf.name, r.accountId);
        }
      }
    } else {
      info.textContent = 'Không thấy file wrangler config trong thư mục này (gắn ở đây sẽ áp dụng cho mọi thư mục con).';
    }
  } catch { /* ignore */ }
}

function openLinkModal(dir = '') {
  if (!STATE.profiles.length) { toast('Chưa có hồ sơ nào — hãy thêm tài khoản trước.'); return; }
  const existing = STATE.projects.find((p) => p.dir.toLowerCase() === dir.toLowerCase());
  document.getElementById('dlgLinkTitle').textContent = existing?.profile ? 'Đổi tài khoản cho dự án' : 'Gắn tài khoản cho dự án';
  document.getElementById('linkDir').value = dir;
  const selP = document.getElementById('linkProfile');
  selP.innerHTML = STATE.profiles.map((p) => '<option value="' + esc(p.name) + '">' + esc(p.name) + (p.email ? ' · ' + esc(p.email) : '') + '</option>').join('');
  if (existing?.profile) selP.value = existing.profile;
  populateAccounts(selP.value, existing?.accountId || existing?.configAccountId);
  document.getElementById('linkPin').checked = Boolean(existing?.configFile || !dir);
  inspectDir(dir);
  dlgLink.showModal();
}

document.getElementById('linkProfile').onchange = (e) => populateAccounts(e.target.value);
document.getElementById('linkDir').onchange = (e) => inspectDir(e.target.value.trim());
document.getElementById('btnPickDir').onclick = async () => {
  const cur = document.getElementById('linkDir').value.trim() || (STATE.scanRoots?.[0] || '');
  const r = await api('/api/pick-folder', { method: 'POST', body: JSON.stringify({ initialDir: cur }) });
  if (r.path) { document.getElementById('linkDir').value = r.path; inspectDir(r.path); }
};
document.getElementById('formLink').onsubmit = async (e) => {
  e.preventDefault();
  const dir = document.getElementById('linkDir').value.trim();
  const profile = document.getElementById('linkProfile').value;
  const account = document.getElementById('linkAccount').value;
  const pin = document.getElementById('linkPin').checked;
  const btn = document.getElementById('btnSaveLink');
  btn.disabled = true;
  try {
    const r = await api('/api/link', { method: 'POST', body: JSON.stringify({ dir, profile, account, pin }) });
    dlgLink.close();
    await loadState(true);
    toast(r.message || 'Đã gắn tài khoản thành công');
    if (r.pinError) showConsole('Đã gắn nhưng chưa pin được account_id', r.pinError);
  } catch (err) {
    toast('Lỗi: ' + err.message);
  } finally {
    btn.disabled = false;
  }
};

// ---------- modal thêm hồ sơ ----------

const dlgProfile = document.getElementById('dlgProfile');
document.getElementById('btnNewProfile').onclick = () => {
  document.getElementById('formProfile').reset();
  document.getElementById('fieldToken').classList.add('hidden');
  document.getElementById('fieldImport').classList.add('hidden');
  dlgProfile.showModal();
};
document.getElementById('profMode').onchange = (e) => {
  const m = e.target.value;
  document.getElementById('fieldToken').classList.toggle('hidden', m !== 'token');
  document.getElementById('fieldImport').classList.toggle('hidden', m !== 'import');
};
document.getElementById('btnPickImport').onclick = async () => {
  const r = await api('/api/pick-folder', { method: 'POST', body: JSON.stringify({ initialDir: STATE.scanRoots?.[0] || '' }) });
  if (r.path) document.getElementById('profImportDir').value = r.path;
};
document.getElementById('formProfile').onsubmit = async (e) => {
  e.preventDefault();
  const name = document.getElementById('profName').value.trim();
  const mode = document.getElementById('profMode').value;
  try {
    if (mode === 'oauth' || mode === 'oauth_nobrowser') {
      await api('/api/profiles/oauth', { method: 'POST', body: JSON.stringify({ name, noBrowser: mode === 'oauth_nobrowser' }) });
      dlgProfile.close();
      toast('Đã mở cửa sổ PowerShell để đăng nhập OAuth. Đăng nhập xong bấm Quét lại.');
      return;
    }
    if (mode === 'token') {
      const apiToken = document.getElementById('profToken').value.trim();
      if (!apiToken) { toast('Vui lòng dán API token'); return; }
      toast('Đang lưu token & xác thực với Cloudflare...');
      const r = await api('/api/profiles/token', { method: 'POST', body: JSON.stringify({ name, apiToken }) });
      dlgProfile.close();
      await loadState(true);
      showConsole('Thêm hồ sơ API Token: ' + name, r.output);
      return;
    }
    if (mode === 'import') {
      const dir = document.getElementById('profImportDir').value.trim();
      const r = await api('/api/profiles/import', { method: 'POST', body: JSON.stringify({ name, dir }) });
      dlgProfile.close();
      await loadState(true);
      showConsole('Import hồ sơ: ' + name, r.output);
    }
  } catch (err) {
    toast('Lỗi: ' + err.message);
  }
};

// ---------- sự kiện chung ----------

document.querySelectorAll('.tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t));
    ['projects', 'profiles', 'roots'].forEach((k) => document.getElementById('tab-' + k).classList.toggle('hidden', t.dataset.tab !== k));
  };
});
document.getElementById('q').oninput = renderProjects;
document.getElementById('btnNewLink').onclick = () => openLinkModal('');
document.getElementById('btnReload').onclick = () => loadState(false);
document.getElementById('btnCloseConsole').onclick = () => document.getElementById('consoleBox').classList.add('hidden');
document.getElementById('btnPickRoot').onclick = async () => {
  const r = await api('/api/pick-folder', { method: 'POST', body: JSON.stringify({ initialDir: STATE.scanRoots?.[0] || '' }) });
  if (r.path) document.getElementById('newRootInput').value = r.path;
};
document.getElementById('btnAddRoot').onclick = async () => {
  const dir = document.getElementById('newRootInput').value.trim();
  if (!dir) return;
  try {
    await api('/api/roots/add', { method: 'POST', body: JSON.stringify({ dir }) });
    document.getElementById('newRootInput').value = '';
    await loadState(true);
    toast('Đã thêm thư mục quét');
  } catch (e) { toast('Lỗi: ' + e.message); }
};
document.getElementById('btnOpenWmDir').onclick = () => api('/api/open', { method: 'POST', body: JSON.stringify({ dir: STATE.wmDir }) });
document.getElementById('btnQuit').onclick = async () => {
  await api('/api/quit', { method: 'POST', body: '{}' }).catch(() => {});
  window.close();
};

loadState(true);
</script>
</body>
</html>`;
}

// ---------- HTTP server cục bộ ----------

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('Payload quá lớn')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('JSON không hợp lệ')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function checkExistingInstance() {
  if (!fs.existsSync(LOCK_FILE)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (!info?.port || !info?.token) return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 800);
    const res = await fetch(`http://127.0.0.1:${info.port}/api/ping`, {
      headers: { 'x-wm-token': info.token },
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (res.ok) return info;
  } catch { /* instance cũ đã tắt */ }
  return null;
}

export async function startServer({ openBrowser = true, port = 0, autoExit = true } = {}) {
  const existing = openBrowser ? await checkExistingInstance() : null;
  if (existing) {
    launchWindow(`http://127.0.0.1:${existing.port}/?t=${existing.token}`);
    return { reused: true, port: existing.port };
  }

  const token = crypto.randomBytes(24).toString('hex');
  const sseClients = new Set();
  let idleTimer = null;

  const cleanupLock = () => {
    try {
      if (fs.existsSync(LOCK_FILE)) {
        const cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (cur.pid === process.pid) fs.unlinkSync(LOCK_FILE);
      }
    } catch { /* ignore */ }
  };

  const scheduleIdleExit = (server) => {
    if (!autoExit) return;
    clearTimeout(idleTimer);
    if (sseClients.size > 0 || busyJobs > 0) return;
    idleTimer = setTimeout(() => {
      if (sseClients.size === 0 && busyJobs === 0) {
        cleanupLock();
        server.close(() => process.exit(0));
      }
    }, IDLE_EXIT_MS);
  };

  const validAuth = (req, url) => {
    const hdr = req.headers['x-wm-token'];
    const q = url.searchParams.get('t');
    const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('wm_ui='))?.slice(6);
    const cand = hdr || q || cookie || '';
    if (cand.length !== token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(cand), Buffer.from(token));
  };

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '';
    if (!/^127\.0\.0\.1:\d+$/.test(host) && !/^localhost:\d+$/.test(host)) {
      return sendJson(res, 403, { error: 'Forbidden host' });
    }
    const url = new URL(req.url, `http://${host}`);
    const p = url.pathname;

    if (p === '/' && req.method === 'GET') {
      if (!validAuth(req, url)) return sendJson(res, 401, { error: 'Unauthorized' });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `wm_ui=${token}; Path=/; HttpOnly; SameSite=Strict`,
        'cache-control': 'no-store',
      });
      res.end(renderAppHtml(token));
      return;
    }

    if (!validAuth(req, url)) return sendJson(res, 401, { error: 'Unauthorized' });

    if (p === '/api/ping') return sendJson(res, 200, { ok: true, pid: process.pid });

    if (p === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('event: ready\ndata: ok\n\n');
      sseClients.add(res);
      clearTimeout(idleTimer);
      req.on('close', () => {
        sseClients.delete(res);
        scheduleIdleExit(server);
      });
      return;
    }

    try {
      if (p === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, buildState());
      }
      if (p === '/api/inspect' && req.method === 'GET') {
        const dir = url.searchParams.get('dir') || '';
        if (!dir || !fs.existsSync(dir)) return sendJson(res, 200, { exists: false });
        const cfg = readWranglerConfig(resolvePath(dir));
        return sendJson(res, 200, { exists: true, configFile: cfg?.filename || null, name: cfg?.name || null, accountId: cfg?.accountId || null });
      }
      if (req.method !== 'POST') return sendJson(res, 404, { error: 'Not found' });
      const body = await readJsonBody(req);

      if (p === '/api/pick-folder') {
        const r = await pickFolderDialog(body.initialDir);
        return sendJson(res, 200, r);
      }
      if (p === '/api/open') {
        return sendJson(res, 200, { ok: openExplorer(body.dir) });
      }
      if (p === '/api/terminal') {
        return sendJson(res, 200, { ok: openTerminal(body.dir) });
      }
      if (p === '/api/link') {
        const dir = resolvePath(String(body.dir || ''));
        const profile = String(body.profile || '');
        const account = String(body.account || '');
        if (!dir || !fs.existsSync(dir)) return sendJson(res, 400, { error: `Không thấy thư mục: ${dir}` });
        const args = ['link', profile, '--dir', dir];
        if (account) args.push('--account', account);
        const r = await runWm(args);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output || 'Gắn thất bại' });
        let pinError = null;
        if (body.pin && readWranglerConfig(dir)) {
          const pr = await runWm(['pin', '--dir', dir]);
          if (pr.code !== 0) pinError = pr.output;
        }
        return sendJson(res, 200, { ok: true, message: r.output, pinError });
      }
      if (p === '/api/unlink') {
        const dir = resolvePath(String(body.dir || ''));
        const r = await runWm(['unlink', '--dir', dir]);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output || 'Gỡ thất bại' });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/pin') {
        const dir = resolvePath(String(body.dir || ''));
        const r = await runWm(['pin', '--dir', dir]);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output || 'Pin thất bại' });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/dryrun') {
        const dir = resolvePath(String(body.dir || ''));
        const r = await runWm(['-C', dir, 'w', 'deploy', '--dry-run']);
        return sendJson(res, 200, { code: r.code, output: r.output });
      }
      if (p === '/api/profiles/refresh') {
        const name = String(body.name || '');
        const r = await runWm(['refresh', name]);
        return sendJson(res, 200, { code: r.code, output: r.output });
      }
      if (p === '/api/profiles/oauth') {
        const name = String(body.name || '').trim();
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return sendJson(res, 400, { error: 'Tên hồ sơ chỉ gồm chữ, số, - hoặc _' });
        openOAuthTerminal(name, Boolean(body.noBrowser));
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/profiles/token') {
        const name = String(body.name || '').trim();
        const apiToken = String(body.apiToken || '').trim();
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return sendJson(res, 400, { error: 'Tên hồ sơ không hợp lệ' });
        if (!apiToken || /[\r\n]/.test(apiToken)) return sendJson(res, 400, { error: 'API token không hợp lệ' });
        const home = path.join(PROFILES_DIR, name);
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(path.join(home, 'token.env'), `# API token lưu bởi WM Manager\nCLOUDFLARE_API_TOKEN=${apiToken}\n`);
        const reg = loadRegistry();
        reg.profiles[name] = { ...(reg.profiles[name] || {}), type: 'token', home, createdAt: reg.profiles[name]?.createdAt || new Date().toISOString() };
        saveRegistry(reg);
        const r = await runWm(['refresh', name]);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output || 'Token không hợp lệ hoặc không truy cập được Cloudflare' });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/profiles/import') {
        const name = String(body.name || '').trim();
        const dir = resolvePath(String(body.dir || ''));
        const r = await runWm(['import', name, dir]);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output || 'Import thất bại' });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/profiles/default') {
        const args = body.name ? ['use', String(body.name)] : ['use', '--clear'];
        const r = await runWm(args);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/profiles/remove') {
        const args = ['remove', String(body.name || '')];
        if (body.force) args.push('--force');
        const r = await runWm(args);
        if (r.code !== 0) return sendJson(res, 400, { error: r.output });
        return sendJson(res, 200, { ok: true, output: r.output });
      }
      if (p === '/api/roots/add') {
        const dir = resolvePath(String(body.dir || ''));
        if (!fs.existsSync(dir)) return sendJson(res, 400, { error: `Không thấy thư mục: ${dir}` });
        const reg = loadRegistry();
        reg.scanRoots = reg.scanRoots || [];
        if (!reg.scanRoots.some((r) => samePath(r, dir))) reg.scanRoots.push(dir);
        saveRegistry(reg);
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/roots/remove') {
        const dir = resolvePath(String(body.dir || ''));
        const reg = loadRegistry();
        reg.scanRoots = (reg.scanRoots || []).filter((r) => !samePath(r, dir));
        saveRegistry(reg);
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/quit') {
        sendJson(res, 200, { ok: true });
        cleanupLock();
        setTimeout(() => server.close(() => process.exit(0)), 150);
        return;
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (e) {
      return sendJson(res, 500, { error: String(e?.message || e) });
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = server.address().port;
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ port: actualPort, token, pid: process.pid }));
  process.on('exit', cleanupLock);
  process.on('SIGINT', () => { cleanupLock(); process.exit(0); });

  const url = `http://127.0.0.1:${actualPort}/?t=${token}`;
  if (openBrowser) launchWindow(url);
  if (autoExit) scheduleIdleExit(server);
  return { reused: false, port: actualPort, token, url, server };
}

// Chạy trực tiếp khi được gọi từ CLI hoặc shortcut.
if (process.argv[1] && samePath(resolvePath(process.argv[1]), resolvePath(fileURLToPath(import.meta.url)))) {
  const noOpen = process.argv.includes('--no-open');
  const keepAlive = process.argv.includes('--keep-alive');
  startServer({ openBrowser: !noOpen, autoExit: !keepAlive }).then((info) => {
    if (noOpen && info.url) console.log(info.url);
  });
}
