#!/usr/bin/env node
// wm — quản lý nhiều tài khoản Cloudflare cho wrangler.
//
// Mỗi "hồ sơ" là một thư mục đăng nhập riêng (XDG_CONFIG_HOME) hoặc một API token.
// Mỗi thư mục dự án được gắn với một hồ sơ + một account id. Khi chạy `wm w ...`
// hay `wm run ...`, wm nạp đúng hồ sơ và CLOUDFLARE_ACCOUNT_ID cho dự án đó.
//
// Dữ liệu (kể cả token đăng nhập) nằm ở ./data — không đưa lên git.
// Không đặt trong %APPDATA% vì app Claude (gói MSIX) chuyển hướng ghi vào AppData
// sang thư mục riêng của nó, khiến đăng nhập trong Claude và ngoài terminal lệch nhau.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.WM_HOME || path.join(HERE, 'data');
const REG_FILE = path.join(DATA, 'registry.json');
const PROFILES_DIR = path.join(DATA, 'profiles');
const DEFAULT_FALLBACK_WRANGLER = path.join(DATA, 'wrangler-cli', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const CONFIG_FILES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
const CRED_VARS = new Set([
  'CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_KEY',
  'CLOUDFLARE_EMAIL', 'CF_EMAIL', 'CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID',
]);
const IS_WIN = process.platform === 'win32';

// ---------- tiện ích in ----------

const tty = process.stderr.isTTY;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { dim: paint(2), bold: paint(1), red: paint(31), green: paint(32), yellow: paint(33), cyan: paint(36) };

const out = (...a) => console.log(...a);
const note = (...a) => console.error(...a);
const warn = (msg) => console.error(c.yellow(`[wm] Cảnh báo: ${msg}`));

class WmError extends Error {}
const fail = (msg) => { throw new WmError(msg); };

const shortId = (id) => (id ? `${id.slice(0, 8)}…` : '?');
const now = () => new Date().toISOString();

// ---------- đường dẫn ----------

const resolvePath = (p) => path.resolve(p);
const samePath = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const tildify = (p) => {
  const home = os.homedir();
  return p.toLowerCase().startsWith(home.toLowerCase()) ? `~${p.slice(home.length)}` : p;
};

function* ancestors(dir) {
  let d = resolvePath(dir);
  while (true) {
    yield d;
    const up = path.dirname(d);
    if (up === d) return;
    d = up;
  }
}

function findConfigDir(start) {
  for (const d of ancestors(start)) {
    if (CONFIG_FILES.some((f) => fs.existsSync(path.join(d, f)))) return d;
  }
  return null;
}

// ---------- registry ----------

function loadRegistry() {
  if (!fs.existsSync(REG_FILE)) {
    const desktop = path.join(os.homedir(), 'Desktop');
    return {
      version: 1,
      active: null,
      scanRoots: [desktop].filter((p) => fs.existsSync(p)),
      profiles: {},
      projects: {},
    };
  }
  return JSON.parse(fs.readFileSync(REG_FILE, 'utf8'));
}

function saveRegistry(reg) {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = `${REG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
  fs.renameSync(tmp, REG_FILE);
}

function findMapping(reg, start) {
  for (const d of ancestors(start)) {
    for (const [root, m] of Object.entries(reg.projects)) {
      if (samePath(root, d)) return { root, ...m };
    }
  }
  return null;
}

function getProfile(reg, name) {
  const p = reg.profiles[name];
  if (!p) fail(`Không có hồ sơ "${name}". Xem danh sách: wm profiles`);
  return p;
}

const validName = (name) => /^[a-z0-9][a-z0-9_-]*$/i.test(name || '');

// ---------- đọc wrangler config ----------

// Bỏ comment và dấu phẩy thừa của JSONC, có tính đến chuỗi.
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
        const envAccounts = [...text.matchAll(/^\s*\[env\.([^\]\s.]+)\][^[]*?^\s*account_id\s*=\s*["']([^"']+)["']/gms)]
          .map((m) => ({ env: m[1], accountId: m[2] }));
        return { file, name: get('name'), accountId: get('account_id'), envAccounts };
      }
      const j = parseJsonc(text);
      const envAccounts = Object.entries(j.env || {})
        .filter(([, v]) => v && v.account_id)
        .map(([env, v]) => ({ env, accountId: v.account_id }));
      return { file, name: j.name, accountId: j.account_id, envAccounts };
    } catch (e) {
      return { file, error: e.message };
    }
  }
  return null;
}

// ---------- wrangler & môi trường ----------

function wranglerVersion(js) {
  try {
    return JSON.parse(fs.readFileSync(path.join(js, '..', '..', 'package.json'), 'utf8')).version;
  } catch { return '?'; }
}

function findLocalWrangler(start) {
  for (const d of ancestors(start)) {
    const js = path.join(d, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    if (fs.existsSync(js)) return { js, version: wranglerVersion(js), kind: 'dự án', bin: path.join(d, 'node_modules', '.bin') };
  }
  return null;
}

function fallbackWrangler(reg) {
  const candidates = [
    process.env.WM_WRANGLER,
    reg?.fallbackWrangler,
    DEFAULT_FALLBACK_WRANGLER,
    IS_WIN && process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'wrangler', 'bin', 'wrangler.js') : null,
  ].filter(Boolean);
  const js = candidates.find((p) => fs.existsSync(p));
  if (!js) return null;
  return {
    js,
    version: wranglerVersion(js),
    kind: 'dự phòng',
    bin: path.join(js, '..', '..', '..', '.bin'),
  };
}

function requireWrangler(start, preferFallback = false, reg = null) {
  const order = preferFallback
    ? [fallbackWrangler(reg), findLocalWrangler(start)]
    : [findLocalWrangler(start), fallbackWrangler(reg)];
  const w = order.find(Boolean);
  if (!w) {
    fail(`Không tìm thấy wrangler. Cài vào dự án hoặc cài bản dự phòng:\n  npm install --prefix "${path.join(DATA, 'wrangler-cli')}" wrangler@latest\nhoặc đặt biến môi trường WM_WRANGLER trỏ tới wrangler/bin/wrangler.js.`);
  }
  return w;
}

function profileConfigFile(p) {
  const dir = path.join(p.home, '.wrangler', 'config');
  return ['default.toml', 'default.enc'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f)) || null;
}

function readEnvFile(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (v) env[m[1]] = v;
  }
  return env;
}

function profileEnv(name, p, accountId) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!CRED_VARS.has(k.toUpperCase())) env[k] = v;
  }
  env.XDG_CONFIG_HOME = p.home;
  if (p.type === 'token') {
    const t = readEnvFile(path.join(p.home, 'token.env'));
    if (!t.CLOUDFLARE_API_TOKEN) fail(`Hồ sơ "${name}" chưa có token. Dán token vào: ${path.join(p.home, 'token.env')}`);
    Object.assign(env, t);
  }
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  env.WM_PROFILE = name;
  return env;
}

function prependPath(env, dirs) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const extra = dirs.filter((d) => d && fs.existsSync(d));
  env[key] = [...extra, env[key] || ''].join(path.delimiter);
}

function runSync(w, args, env, capture) {
  return spawnSync(process.execPath, [w.js, ...args], {
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

// Chạy tiến trình con, để nó tự xử lý Ctrl+C, rồi thoát theo mã của nó.
function runAndExit(cmd, args, opts) {
  process.on('SIGINT', () => {});
  const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
  child.on('error', (e) => { note(c.red(`[wm] Không chạy được: ${e.message}`)); process.exit(1); });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

function quoteArg(a) {
  if (a === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(a)) return a;
  return `"${a.replace(/"/g, '\\"')}"`;
}

// ---------- ngữ cảnh dự án ----------

function accountName(p, id) {
  return (p.accounts || []).find((a) => a.id === id)?.name;
}

function resolveContext(reg) {
  const cwd = process.cwd();
  const mapping = findMapping(reg, cwd);
  const configDir = findConfigDir(cwd);
  const cfg = configDir ? readWranglerConfig(configDir) : null;

  let profileName;
  let accountId;
  let source;
  if (mapping) {
    profileName = mapping.profile;
    accountId = mapping.account;
    source = `gắn tại ${tildify(mapping.root)}`;
  } else if (reg.active) {
    profileName = reg.active;
    const p = getProfile(reg, profileName);
    accountId = cfg?.accountId || (p.accounts?.length === 1 ? p.accounts[0].id : undefined);
    source = 'hồ sơ mặc định (thư mục CHƯA gắn)';
  } else {
    fail(`Thư mục này chưa gắn tài khoản nào.\n  Gắn:    wm link <hồ sơ>\n  Hồ sơ:  wm profiles`);
  }

  const p = getProfile(reg, profileName);
  if (cfg?.accountId && accountId && cfg.accountId !== accountId) {
    fail(`LỆCH TÀI KHOẢN — dừng lại.\n  ${path.basename(cfg.file)} ghi account_id ${cfg.accountId}\n  nhưng thư mục đang gắn ${profileName} / ${accountId}.\n  Sửa bằng: wm link <hồ sơ đúng> --dir "${mapping?.root || cwd}"`);
  }
  if (accountId && p.accounts?.length && !p.accounts.some((a) => a.id === accountId)) {
    warn(`hồ sơ "${profileName}" không thấy account ${accountId} trong lần kiểm tra gần nhất. Chạy: wm refresh ${profileName}`);
  }
  return { profileName, p, accountId, mapping, cfg, configDir, source };
}

function banner(ctx, w) {
  const acc = ctx.accountId
    ? `${accountName(ctx.p, ctx.accountId) || 'account'} (${shortId(ctx.accountId)})`
    : c.yellow('chưa chọn account');
  const who = ctx.p.email || (ctx.p.type === 'token' ? 'API token' : 'chưa rõ email');
  const tail = w ? ` · wrangler ${w.version} (${w.kind})` : '';
  note(c.cyan(`[wm] ${ctx.profileName} · ${who} · ${acc}${tail}`));
  if (!ctx.mapping) note(c.yellow(`[wm] ${ctx.source}`));
}

// ---------- lệnh: hồ sơ ----------

function refreshProfile(reg, name, quiet = false) {
  const p = getProfile(reg, name);
  const w = requireWrangler(process.cwd(), true, reg);
  const r = runSync(w, ['whoami', '--json'], profileEnv(name, p), true);
  const text = r.stdout || '';
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  p.checkedAt = now();
  let j = null;
  if (s >= 0) { try { j = JSON.parse(text.slice(s, e + 1)); } catch { /* bỏ qua */ } }
  if (r.status !== 0 || !j?.loggedIn) {
    p.loggedIn = false;
    saveRegistry(reg);
    if (!quiet) note(c.red(`[wm] ${name}: chưa đăng nhập hoặc đăng nhập đã hết hạn. Đăng nhập lại: wm add ${name}`));
    return false;
  }
  p.loggedIn = true;
  p.email = j.email;
  p.authType = j.authType;
  p.accounts = (j.accounts || []).map((a) => ({ id: a.id, name: a.name }));
  saveRegistry(reg);
  if (!quiet) {
    out(`${c.green('[OK]')} ${name}: ${p.email || p.authType}`);
    for (const a of p.accounts) out(`     ${a.id}  ${a.name}`);
  }
  return true;
}

function cmdAdd(reg, args) {
  const name = args._[0];
  if (!validName(name)) fail('Tên hồ sơ chỉ gồm chữ, số, - hoặc _ (vd: wm add personal)');
  const existing = reg.profiles[name];
  const home = existing?.home || path.join(PROFILES_DIR, name);
  fs.mkdirSync(home, { recursive: true });

  if (args.token || existing?.type === 'token') {
    const tokenFile = path.join(home, 'token.env');
    if (!fs.existsSync(tokenFile)) {
      fs.writeFileSync(tokenFile, '# Dán API token của tài khoản Cloudflare này vào sau dấu =\nCLOUDFLARE_API_TOKEN=\n');
    }
    reg.profiles[name] = { ...(existing || {}), type: 'token', home, createdAt: existing?.createdAt || now() };
    saveRegistry(reg);
    if (!readEnvFile(tokenFile).CLOUDFLARE_API_TOKEN) {
      out(`Đã tạo hồ sơ token "${name}". Mở file này, dán token vào, rồi chạy: wm refresh ${name}\n  ${tokenFile}`);
      return;
    }
    refreshProfile(reg, name);
    return;
  }

  reg.profiles[name] = { ...(existing || {}), type: 'oauth', home, createdAt: existing?.createdAt || now() };
  saveRegistry(reg);
  const w = requireWrangler(process.cwd(), true, reg);
  note(c.cyan(`[wm] Đăng nhập hồ sơ "${name}" — trình duyệt sẽ hỏi quyền cho Wrangler.`));
  note(c.dim('     Nếu trình duyệt đang đăng nhập tài khoản Cloudflare khác: thêm --no-browser rồi mở link trong cửa sổ riêng tư.'));
  const loginArgs = ['login', ...(args['no-browser'] ? ['--browser=false'] : [])];
  const r = runSync(w, loginArgs, profileEnv(name, reg.profiles[name]), false);
  if (r.status !== 0) fail(`Đăng nhập không thành công (mã ${r.status}).`);
  refreshProfile(reg, name);
}

function cmdImport(reg, args) {
  const [name, dir] = args._;
  if (!validName(name) || !dir) fail('Cú pháp: wm import <tên> <thư mục XDG_CONFIG_HOME có .wrangler bên trong>');
  if (reg.profiles[name]) fail(`Hồ sơ "${name}" đã có.`);
  const home = resolvePath(dir);
  const p = { type: 'oauth', home, imported: true, createdAt: now() };
  if (!profileConfigFile(p)) fail(`Không thấy đăng nhập trong ${path.join(home, '.wrangler', 'config')}`);
  reg.profiles[name] = p;
  saveRegistry(reg);
  note(c.dim(`[wm] Dùng chung thư mục đăng nhập ${home} (không sao chép).`));
  refreshProfile(reg, name);
}

function cmdRefresh(reg, args) {
  const names = args._.length ? args._ : Object.keys(reg.profiles);
  if (!names.length) fail('Chưa có hồ sơ nào. Tạo: wm add <tên>');
  let ok = true;
  for (const n of names) ok = refreshProfile(reg, n) && ok;
  if (!ok) process.exitCode = 1;
}

function cmdProfiles(reg) {
  const names = Object.keys(reg.profiles);
  if (!names.length) { out('Chưa có hồ sơ nào. Tạo: wm add <tên>'); return; }
  for (const n of names) {
    const p = reg.profiles[n];
    const linked = Object.values(reg.projects).filter((m) => m.profile === n).length;
    const state = p.type === 'token'
      ? (readEnvFile(path.join(p.home, 'token.env')).CLOUDFLARE_API_TOKEN ? 'token' : c.yellow('token trống'))
      : (!profileConfigFile(p) ? c.red('chưa đăng nhập') : p.loggedIn === false ? c.red('hết hạn') : 'oauth');
    const active = reg.active === n ? c.cyan(' [mặc định]') : '';
    out(`${c.bold(n)}${active}  ${p.email || ''}  (${state}, ${linked} dự án)`);
    for (const a of p.accounts || []) out(`    ${a.id}  ${a.name}`);
    out(c.dim(`    ${tildify(p.home)}${p.checkedAt ? ` · kiểm tra ${p.checkedAt.slice(0, 16).replace('T', ' ')}` : ''}`));
  }
}

function cmdRemove(reg, args) {
  const name = args._[0];
  const p = getProfile(reg, name);
  const linked = Object.entries(reg.projects).filter(([, m]) => m.profile === name);
  if (linked.length && !args.force) {
    fail(`Hồ sơ "${name}" còn gắn ${linked.length} dự án:\n${linked.map(([r]) => `  ${r}`).join('\n')}\nThêm --force để bỏ gắn luôn.`);
  }
  for (const [r] of linked) delete reg.projects[r];
  delete reg.profiles[name];
  if (reg.active === name) reg.active = null;
  saveRegistry(reg);
  out(`Đã bỏ hồ sơ "${name}". File đăng nhập vẫn còn ở: ${p.home}`);
}

function cmdUse(reg, args) {
  if (args.clear) { reg.active = null; saveRegistry(reg); out('Đã bỏ hồ sơ mặc định.'); return; }
  const name = args._[0];
  if (!name) { out(reg.active ? `Hồ sơ mặc định: ${reg.active}` : 'Chưa đặt hồ sơ mặc định.'); return; }
  getProfile(reg, name);
  reg.active = name;
  saveRegistry(reg);
  out(`Hồ sơ mặc định cho thư mục chưa gắn: ${name}`);
}

// ---------- lệnh: dự án ----------

function pickAccount(p, wanted, cfgAccount) {
  const accounts = p.accounts || [];
  if (wanted) {
    const w = wanted.toLowerCase();
    const hit = accounts.find((a) => a.id === wanted) || accounts.filter((a) => a.name.toLowerCase().includes(w));
    if (hit && !Array.isArray(hit)) return hit.id;
    if (Array.isArray(hit) && hit.length === 1) return hit[0].id;
    if (/^[0-9a-f]{32}$/i.test(wanted)) return wanted;
    fail(`Không xác định được account "${wanted}". Các account của hồ sơ:\n${accounts.map((a) => `  ${a.id}  ${a.name}`).join('\n')}`);
  }
  if (cfgAccount) return cfgAccount;
  if (accounts.length === 1) return accounts[0].id;
  if (!accounts.length) fail('Hồ sơ chưa có danh sách account. Chạy: wm refresh <hồ sơ>');
  fail(`Hồ sơ có nhiều account, chọn bằng --account:\n${accounts.map((a) => `  ${a.id}  ${a.name}`).join('\n')}`);
}

function cmdLink(reg, args) {
  const name = args._[0];
  if (!name) fail('Cú pháp: wm link <hồ sơ> [--account <id|tên>] [--dir <thư mục>]');
  const p = getProfile(reg, name);
  const dir = resolvePath(args.dir || findConfigDir(process.cwd()) || process.cwd());
  if (!fs.existsSync(dir)) fail(`Không có thư mục: ${dir}`);
  const cfg = readWranglerConfig(dir);
  const accountId = pickAccount(p, args.account, cfg?.accountId);
  if (cfg?.accountId && cfg.accountId !== accountId) {
    fail(`${path.basename(cfg.file)} ghi account_id ${cfg.accountId}, khác account vừa chọn ${accountId}.`);
  }
  if (p.accounts?.length && !p.accounts.some((a) => a.id === accountId)) {
    fail(`Hồ sơ "${name}" (${p.email}) không có quyền vào account ${accountId}.`);
  }
  const old = Object.keys(reg.projects).find((r) => samePath(r, dir));
  if (old) delete reg.projects[old];
  reg.projects[dir] = { profile: name, account: accountId, linkedAt: now() };
  saveRegistry(reg);
  out(`${c.green('[OK]')} ${tildify(dir)} → ${name} · ${accountName(p, accountId) || ''} (${accountId})`);
  if (!cfg) note(c.dim('     (thư mục này không có wrangler config — áp dụng cho mọi thư mục con)'));
}

function cmdUnlink(reg, args) {
  const m = findMapping(reg, resolvePath(args.dir || process.cwd()));
  if (!m) fail('Thư mục này không gắn hồ sơ nào.');
  delete reg.projects[m.root];
  saveRegistry(reg);
  out(`Đã bỏ gắn ${tildify(m.root)} (trước đây: ${m.profile}).`);
}

// Ghi account_id vào wrangler config để chạy wrangler trần với nhầm đăng nhập sẽ báo lỗi
// thay vì deploy nhầm tài khoản.
function cmdPin(reg, args) {
  const dir = resolvePath(args.dir || findConfigDir(process.cwd()) || process.cwd());
  const cfg = readWranglerConfig(dir);
  if (!cfg || cfg.error) fail(`Không đọc được wrangler config trong ${dir}${cfg?.error ? `: ${cfg.error}` : ''}`);
  const m = findMapping(reg, dir);
  if (!m) fail('Thư mục chưa gắn hồ sơ. Chạy wm link trước.');
  if (cfg.accountId === m.account) { out('account_id đã có sẵn, không cần ghi.'); return; }
  if (cfg.accountId) fail(`${path.basename(cfg.file)} đang ghi account_id khác (${cfg.accountId}).`);
  const text = fs.readFileSync(cfg.file, 'utf8');
  let next;
  if (cfg.file.endsWith('.toml')) {
    next = text.replace(/^(\s*name\s*=.*)$/m, `$1\naccount_id = "${m.account}"`);
  } else {
    next = text.replace(/^(\s*)("name"\s*:\s*"[^"]*"\s*,?)[ \t]*$/m, (all, ind, kv) => `${ind}${kv.endsWith(',') ? kv : `${kv},`}\n${ind}"account_id": "${m.account}",`);
  }
  if (next === text) fail(`Không tìm thấy dòng name để chèn account_id vào ${cfg.file}. Hãy thêm tay: account_id = ${m.account}`);
  fs.writeFileSync(cfg.file, next);
  const check = readWranglerConfig(dir);
  if (check?.accountId !== m.account) {
    fs.writeFileSync(cfg.file, text);
    fail('Chèn account_id làm hỏng file nên đã hoàn tác. Hãy thêm tay.');
  }
  out(`${c.green('[OK]')} Đã ghi account_id ${m.account} vào ${cfg.file}`);
}

function scanProjects(roots, maxDepth = 6) {
  const found = [];
  const walk = (d, depth) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some((e) => e.isFile() && CONFIG_FILES.includes(e.name))) found.push(d);
    if (depth >= maxDepth) return;
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('$')) continue;
      if (['node_modules', 'dist', 'build', 'out', 'vendor', 'coverage', '__pycache__', 'venv', 'target'].includes(e.name)) continue;
      walk(path.join(d, e.name), depth + 1);
    }
  };
  for (const r of roots) walk(resolvePath(r), 0);
  return found;
}

function cmdProjects(reg, args) {
  const roots = args._.length ? args._ : reg.scanRoots;
  const dirs = scanProjects(roots);
  out(c.bold(`Dự án wrangler trong: ${roots.map(tildify).join(', ')}`));
  for (const d of dirs) {
    const cfg = readWranglerConfig(d);
    const m = findMapping(reg, d);
    const label = `${tildify(d)}${cfg?.name ? c.dim(` [${cfg.name}]`) : ''}`;
    if (!m) {
      const hint = cfg?.accountId ? ` · config ghi account ${shortId(cfg.accountId)}` : '';
      out(`  ${c.yellow('[CHƯA GẮN]')} ${label}${hint}`);
      continue;
    }
    const p = reg.profiles[m.profile];
    const bad = cfg?.accountId && cfg.accountId !== m.account;
    const via = samePath(m.root, d) ? '' : c.dim(` (qua ${tildify(m.root)})`);
    const tag = bad ? c.red('[LỆCH]') : c.green('[OK]');
    out(`  ${tag} ${label} → ${m.profile}${p?.email ? ` · ${p.email}` : ''} · ${shortId(m.account)}${via}`);
    for (const e of cfg?.envAccounts || []) {
      if (e.accountId !== m.account) out(c.yellow(`        env "${e.env}" dùng account khác: ${e.accountId}`));
    }
  }
  const stale = Object.keys(reg.projects).filter((r) => !fs.existsSync(r));
  for (const r of stale) out(`  ${c.red('[MẤT]')} ${tildify(r)} (đã gắn nhưng thư mục không còn)`);
  if (!dirs.length) out('  (không tìm thấy)');
}

// ---------- lệnh: chạy ----------

function cmdWrangler(reg, rest) {
  const ctx = resolveContext(reg);
  const w = requireWrangler(process.cwd(), false, reg);
  banner(ctx, w);
  const env = profileEnv(ctx.profileName, ctx.p, ctx.accountId);
  runAndExit(process.execPath, [w.js, ...rest], { env });
}

function cmdRun(reg, rest) {
  if (!rest.length) fail('Cú pháp: wm run <lệnh> (vd: wm run npm run deploy)');
  const ctx = resolveContext(reg);
  const local = findLocalWrangler(process.cwd());
  const fb = fallbackWrangler(reg);
  banner(ctx, local || fb);
  const env = profileEnv(ctx.profileName, ctx.p, ctx.accountId);
  prependPath(env, [local?.bin, fb?.bin]);
  runAndExit(rest.map(quoteArg).join(' '), [], { env, shell: true });
}

function cmdStatus(reg) {
  const cwd = process.cwd();
  const configDir = findConfigDir(cwd);
  const cfg = configDir ? readWranglerConfig(configDir) : null;
  out(`${c.bold('Thư mục:')} ${tildify(cwd)}`);
  if (cfg) out(`${c.bold('Config:')}  ${tildify(cfg.file)}${cfg.name ? ` [${cfg.name}]` : ''}${cfg.accountId ? ` · account_id ${cfg.accountId}` : ''}`);
  const w = findLocalWrangler(cwd) || fallbackWrangler(reg);
  if (w) out(`${c.bold('Wrangler:')} ${w.version} (${w.kind})`);
  try {
    const ctx = resolveContext(reg);
    const acc = accountName(ctx.p, ctx.accountId);
    out(`${c.bold('Hồ sơ:')}   ${ctx.profileName} · ${ctx.p.email || ctx.p.type} · ${acc || ''} (${ctx.accountId || 'chưa chọn'})`);
    out(c.dim(`         ${ctx.source}`));
  } catch (e) {
    if (!(e instanceof WmError)) throw e;
    out(c.yellow(e.message));
  }
  const n = Object.keys(reg.profiles).length;
  out(c.dim(`\n${n} hồ sơ, ${Object.keys(reg.projects).length} dự án đã gắn. Gõ "wm help" để xem lệnh.`));
}

const HELP = `wm — quản lý nhiều tài khoản Cloudflare cho wrangler

Dùng hằng ngày (đứng trong thư mục dự án):
  wm                          Thư mục này đang gắn tài khoản nào
  wm w <lệnh wrangler>        Chạy wrangler bằng đúng tài khoản   (vd: wm w deploy, wm w tail)
  wm run <lệnh bất kỳ>        Chạy lệnh có nạp tài khoản          (vd: wm run npm run deploy)
  wm -C <thư mục> <lệnh>      Chạy như đang đứng ở <thư mục>

Hồ sơ (mỗi hồ sơ = một lần đăng nhập Cloudflare):
  wm profiles                 Liệt kê hồ sơ, email và các account
  wm add <tên> [--no-browser] Tạo hồ sơ mới hoặc đăng nhập lại (OAuth qua trình duyệt)
  wm add <tên> --token        Tạo hồ sơ dùng API token (tự dán token vào file)
  wm import <tên> <thư mục>   Dùng chung một thư mục đăng nhập có sẵn (XDG_CONFIG_HOME)
  wm refresh [tên...]         Kiểm tra đăng nhập, cập nhật danh sách account
  wm remove <tên> [--force]   Bỏ hồ sơ khỏi danh sách (không xoá file đăng nhập)
  wm use <tên> | --clear      Hồ sơ mặc định cho thư mục CHƯA gắn

Gắn dự án:
  wm link <hồ sơ> [--account <id|tên>] [--dir <thư mục>]
  wm unlink [--dir <thư mục>]
  wm pin [--dir <thư mục>]    Ghi account_id vào wrangler config (chặn deploy nhầm khi chạy wrangler trần)
  wm projects [thư mục...]    Quét dự án wrangler, xem dự án nào gắn tài khoản nào
  wm ui                       Mở giao diện desktop quản lý dự án & tài khoản
`;

// ---------- main ----------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s);
    if (v !== undefined) args[k] = v;
    else if (['account', 'dir'].includes(k)) args[k] = argv[++i];
    else args[k] = true;
  }
  return args;
}

function main() {
  let argv = process.argv.slice(2);
  if (argv[0] === '-C') {
    const dir = argv[1];
    if (!dir || !fs.existsSync(dir)) fail(`Không có thư mục: ${dir}`);
    process.chdir(dir);
    argv = argv.slice(2);
  }
  const [cmd, ...rest] = argv;
  const reg = loadRegistry();
  const passthrough = rest[0] === '--' ? rest.slice(1) : rest;
  switch (cmd) {
    case undefined:
    case 'status': return cmdStatus(reg);
    case 'w':
    case 'wrangler': return cmdWrangler(reg, passthrough);
    case 'run':
    case 'x': return cmdRun(reg, passthrough);
    case 'profiles':
    case 'ls': return cmdProfiles(reg);
    case 'add':
    case 'login': return cmdAdd(reg, parseArgs(rest));
    case 'import': return cmdImport(reg, parseArgs(rest));
    case 'refresh': return cmdRefresh(reg, parseArgs(rest));
    case 'remove': return cmdRemove(reg, parseArgs(rest));
    case 'use': return cmdUse(reg, parseArgs(rest));
    case 'link': return cmdLink(reg, parseArgs(rest));
    case 'unlink': return cmdUnlink(reg, parseArgs(rest));
    case 'pin': return cmdPin(reg, parseArgs(rest));
    case 'projects': return cmdProjects(reg, parseArgs(rest));
    case 'ui': {
      const uiScript = path.join(HERE, 'wm-ui.mjs');
      if (!fs.existsSync(uiScript)) fail('Không thấy wm-ui.mjs.');
      const child = spawn(process.execPath, [uiScript, ...rest], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      out('Đã mở giao diện WM Manager.');
      return;
    }
    case 'help':
    case '-h':
    case '--help': return out(HELP);
    default: fail(`Không có lệnh "${cmd}". Gõ: wm help`);
  }
}

try {
  main();
} catch (e) {
  if (e instanceof WmError) {
    note(c.red(`[wm] ${e.message}`));
    process.exit(1);
  }
  throw e;
}
