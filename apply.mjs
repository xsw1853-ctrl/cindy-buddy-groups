#!/usr/bin/env node
/**
 * Cindy Buddy Groups patch installer / restorer.
 *
 * Usage:
 *   node apply.mjs status  [--app <app.asar>]
 *   node apply.mjs apply   [--app <app.asar>] [--backup-dir <dir>]
 *   node apply.mjs restore [--app <app.asar>] [--from-backup <orig.asar>]
 *   node apply.mjs verify  [--app <app.asar>]
 *
 * The patch only rewrites app.asar's header/data (never the unpacked directory) and
 * injects two renderer assets + two tags into index.html. Original files are backed
 * up before the first modification, and apply/reapply is idempotent across official
 * Cindy updates.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = __dirname;
const PATCH_ID = 'cindy-buddy-groups:v1';
const PATCH_NAME = 'cindy-buddy-groups';
const ASSET_JS = 'cindy-buddy-groups.js';
const ASSET_CSS = 'cindy-buddy-groups.css';
const STYLE_TAG = '<link rel="stylesheet" href="./assets/cindy-buddy-groups.css" data-cbg-patch="v1" />';
const SCRIPT_TAG = '<script type="module" crossorigin src="./assets/cindy-buddy-groups.js" data-cbg-patch="v1"></script>';
const BLOCK_SIZE = 4 * 1024 * 1024;
const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');

function detectAsarIntegrityFuse(appPath) {
  try {
    const exePath = path.resolve(path.dirname(appPath), '..', 'Cindy.exe');
    if (!fs.existsSync(exePath)) return { available: false, enabled: null, exePath: exePath };
    const stat = fs.statSync(exePath);
    const fd = fs.openSync(exePath, 'r');
    const chunkSize = 4 * 1024 * 1024;
    let position = 0;
    let overlap = Buffer.alloc(0);
    try {
      while (position < stat.size) {
        const size = Math.min(chunkSize, stat.size - position);
        const chunk = Buffer.allocUnsafe(size);
        readExact(fd, chunk, position);
        const combined = overlap.length ? Buffer.concat([overlap, chunk]) : chunk;
        const idx = combined.indexOf(FUSE_SENTINEL);
        if (idx >= 0) {
          const statusStart = idx + FUSE_SENTINEL.length + 2; // sentinel + version + count
          const count = combined[idx + FUSE_SENTINEL.length + 1];
          if (statusStart + 4 < combined.length && count > 4) {
            const status = String.fromCharCode(combined[statusStart + 4]);
            return { available: true, enabled: status === '1', status: status, exePath: exePath, fuseIndex: 4 };
          }
          return { available: true, enabled: null, raw: combined.subarray(idx, idx + 32).toString('latin1'), exePath: exePath };
        }
        overlap = combined.subarray(Math.max(0, combined.length - FUSE_SENTINEL.length));
        position += chunk.length;
      }
      return { available: false, enabled: null, exePath: exePath };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { available: false, enabled: null, error: err && err.message ? err.message : String(err) };
  }
}

function defaultAppPath() {
  if (process.env.CINDY_APP_ASAR) return path.resolve(process.env.CINDY_APP_ASAR);
  const localAppData = process.env.LOCALAPPDATA ||
    (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local') : path.join(os.homedir(), '.local', 'share'));
  const candidates = [
    path.join(localAppData, 'Programs', 'Cindy', 'resources', 'app.asar'),
    path.join(localAppData, 'Cindy', 'resources', 'app.asar'),
    'C:/Program Files/Cindy/resources/app.asar',
    'C:/Program Files (x86)/Cindy/resources/app.asar'
  ];
  try {
    const user = os.userInfo().username;
    for (const drive of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      candidates.push(drive + ':/Users/' + user + '/AppData/Local/Programs/Cindy/resources/app.asar');
    }
  } catch (_) { /* ignore */ }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return path.resolve(candidate);
    } catch (_) { /* ignore */ }
  }
  return path.join(localAppData, 'Programs', 'Cindy', 'resources', 'app.asar');
}

function parseArgs(argv) {
  const args = { command: '', app: '', backupDir: '', fromBackup: '', quiet: false, help: false, skipFuseCheck: false };
  const rest = argv.slice();
  if (rest[0] && !rest[0].startsWith('--')) args.command = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--app') args.app = rest[++i] || '';
    else if (token === '--backup-dir') args.backupDir = rest[++i] || '';
    else if (token === '--from-backup') args.fromBackup = rest[++i] || '';
    else if (token === '--quiet') args.quiet = true;
    else if (token === '--skip-fuse-check') args.skipFuseCheck = true;
    else throw new Error('未知参数: ' + token);
  }
  if (!args.app) args.app = defaultAppPath();
  args.app = path.resolve(args.app);
  if (!args.backupDir) args.backupDir = path.join(PACKAGE_ROOT, 'backup');
  args.backupDir = path.resolve(args.backupDir);
  return args;
}

function readExact(fd, buffer, position) {
  let done = 0;
  while (done < buffer.length) {
    const n = fs.readSync(fd, buffer, done, buffer.length - done, position + done);
    if (n <= 0) throw new Error('意外到达文件末尾');
    done += n;
  }
}

function writeAll(fd, buffer) {
  let done = 0;
  while (done < buffer.length) {
    done += fs.writeSync(fd, buffer, done, buffer.length - done);
  }
}

function hashBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function hashFile(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, position);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      position += n;
      if (n < buf.length) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function computeIntegrity(buffer) {
  const blocks = [];
  for (let offset = 0; offset < buffer.length; offset += BLOCK_SIZE) {
    blocks.push(hashBuffer(buffer.subarray(offset, Math.min(buffer.length, offset + BLOCK_SIZE))));
  }
  if (blocks.length === 0) blocks.push(hashBuffer(Buffer.alloc(0)));
  return {
    algorithm: 'SHA256',
    hash: hashBuffer(buffer),
    blockSize: BLOCK_SIZE,
    blocks
  };
}

export function openAsar(appPath) {
  const fd = fs.openSync(appPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 16) throw new Error('不是有效的 app.asar（文件过小）');
    const head = Buffer.alloc(16);
    readExact(fd, head, 0);
    if (head.readUInt32LE(0) !== 4) throw new Error('不是有效的 app.asar（缺少头部标记）');
    const headerPickleSize = head.readUInt32LE(4);
    const jsonSize = head.readUInt32LE(12);
    if (headerPickleSize < 8 || jsonSize <= 0 || 8 + headerPickleSize > stat.size) {
      throw new Error('不是有效的 app.asar（头部大小异常）');
    }
    const headerPickle = Buffer.alloc(headerPickleSize);
    readExact(fd, headerPickle, 8);
    const header = JSON.parse(headerPickle.toString('utf8', 8, 8 + jsonSize));
    return { path: appPath, fd, size: stat.size, headerPickleSize, jsonSize, base: 8 + headerPickleSize, header };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function closeAsar(asar) {
  if (asar && asar.fd != null) {
    try { fs.closeSync(asar.fd); } catch (_) { /* ignore */ }
    asar.fd = null;
  }
}

export function getNode(header, parts) {
  let node = header;
  for (const part of parts) {
    if (!node.files || !node.files[part]) return null;
    node = node.files[part];
  }
  return node;
}

export function extractFile(asar, parts) {
  const node = getNode(asar.header, parts);
  if (!node || node.files) throw new Error('asar 条目不存在: ' + parts.join('/'));
  if (node.unpacked) throw new Error('条目为 unpacked，无法从 asar 内读取: ' + parts.join('/'));
  if (node.link) throw new Error('条目为链接: ' + parts.join('/'));
  const size = Number(node.size || 0);
  const buf = Buffer.alloc(size);
  if (size > 0) readExact(asar.fd, buf, asar.base + Number(node.offset));
  return buf;
}

function collectEntries(header) {
  const entries = new Map();
  const visit = (node, parts) => {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const next = parts.concat(name);
      if (child && child.files) visit(child, next);
      else if (child) entries.set(next.join('/'), child);
    }
  };
  visit(header, []);
  return entries;
}

function stripInjection(html) {
  return html
    .replace(/^[ \t]*<link[^>]*href=["']\.\/assets\/cindy-buddy-groups\.css["'][^>]*>[ \t]*\r?\n?/gmi, '')
    .replace(/^[ \t]*<script[^>]*src=["']\.\/assets\/cindy-buddy-groups\.js["'][^>]*>[ \t]*<\/script>[ \t]*\r?\n?/gmi, '');
}

function injectIntoIndexHtml(html) {
  const clean = stripInjection(html);
  if (!/<\/head>/i.test(clean)) throw new Error('index.html 缺少 </head>，无法注入补丁');
  return clean.replace(/^([ \t]*)<\/head>/im, function (match, indent) {
    return '    ' + STYLE_TAG + '\n    ' + SCRIPT_TAG + '\n' + indent + '</head>';
  });
}

function ensureDirEntry(header, dirParts) {
  let node = header;
  for (const part of dirParts) {
    if (!node.files) node.files = {};
    if (!node.files[part]) node.files[part] = { files: {} };
    node = node.files[part];
    if (!node.files) node.files = {};
  }
  return node;
}

function readIndexHtml(asar) {
  const parts = ['.vite', 'renderer', 'main_window', 'index.html'];
  return { parts, text: extractFile(asar, parts).toString('utf8') };
}

function readPackageVersion(asar) {
  try {
    const buf = extractFile(asar, ['package.json']);
    const pkg = JSON.parse(buf.toString('utf8'));
    return pkg.version || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

export function detectState(asar) {
  const assetsDir = getNode(asar.header, ['.vite', 'renderer', 'main_window', 'assets']);
  const hasJs = !!(assetsDir && assetsDir.files && assetsDir.files[ASSET_JS]);
  const hasCss = !!(assetsDir && assetsDir.files && assetsDir.files[ASSET_CSS]);
  let marker = false;
  let hasMainEntry = false;
  let indexText = '';
  try {
    const idx = readIndexHtml(asar);
    indexText = idx.text;
    marker = indexText.includes('cindy-buddy-groups.js') || indexText.includes('cindy-buddy-groups.css') || indexText.includes('data-cbg-patch');
    hasMainEntry = /<script[^>]+src=["']\.\/assets\/index-[^"']+\.js["']/i.test(indexText);
  } catch (_) {
    indexText = '';
  }
  return {
    version: readPackageVersion(asar),
    hasJs,
    hasCss,
    marker,
    hasMainEntry,
    patched: hasJs && hasCss && marker,
    indexText
  };
}

function writePatchedAsar(appPath, sourceAsar, opts) {
  const header = JSON.parse(JSON.stringify(sourceAsar.header));
  const dirParts = ['.vite', 'renderer', 'main_window', 'assets'];
  const assetsDir = ensureDirEntry(header, dirParts);
  const oldEntries = collectEntries(sourceAsar.header);
  const changed = new Map();
  const removed = new Set(opts.removedPaths || []);

  if (opts.indexHtml != null) {
    const indexNode = getNode(header, ['.vite', 'renderer', 'main_window', 'index.html']);
    if (!indexNode) throw new Error('app.asar 内缺少 .vite/renderer/main_window/index.html');
    const buf = Buffer.from(opts.indexHtml, 'utf8');
    indexNode.size = buf.length;
    indexNode.integrity = computeIntegrity(buf);
    changed.set('.vite/renderer/main_window/index.html', buf);
  }

  if (opts.addAssets) {
    for (const asset of opts.addAssets) {
      const buf = fs.readFileSync(asset.source);
      const existing = assetsDir.files[asset.name];
      const entry = existing && !existing.files ? existing : {};
      entry.size = buf.length;
      entry.integrity = computeIntegrity(buf);
      delete entry.unpacked;
      delete entry.link;
      assetsDir.files[asset.name] = entry;
      changed.set(dirParts.concat(asset.name).join('/'), buf);
      removed.delete(dirParts.concat(asset.name).join('/'));
    }
  }

  for (const p of removed) {
    const parts = p.split('/');
    const parent = getNode(header, parts.slice(0, -1));
    if (parent && parent.files) delete parent.files[parts[parts.length - 1]];
    changed.delete(p);
  }

  // Assign fresh contiguous offsets and prepare write tasks.
  const tasks = [];
  let cursor = 0;
  const visit = (node, parts) => {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const nextParts = parts.concat(name);
      if (child && child.files) {
        visit(child, nextParts);
        continue;
      }
      if (!child || child.link || child.unpacked) continue;
      const rel = nextParts.join('/');
      if (removed.has(rel)) continue;
      let task;
      if (changed.has(rel)) {
        const buf = changed.get(rel);
        child.offset = String(cursor);
        child.size = buf.length;
        child.integrity = computeIntegrity(buf);
        task = { kind: 'buffer', buffer: buf };
      } else {
        const old = oldEntries.get(rel);
        if (!old || old.link || old.unpacked) {
          throw new Error('无法定位原始条目数据: ' + rel);
        }
        child.offset = String(cursor);
        child.size = old.size;
        // Keep existing integrity metadata when content is unchanged.
        task = { kind: 'copy', oldOffset: Number(old.offset), size: Number(old.size) };
      }
      task.rel = rel;
      task.offset = cursor;
      task.size = Number(child.size);
      cursor += task.size;
      tasks.push(task);
    }
  };
  visit(header, []);

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const padded = pad ? Buffer.concat([jsonBuf, Buffer.alloc(pad)]) : jsonBuf;
  const headerSize = 4 + padded.length;
  const headerPickleSize = 8 + padded.length;
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerPickleSize, 4);
  const pickle = Buffer.alloc(headerPickleSize);
  pickle.writeUInt32LE(headerSize, 0);
  pickle.writeUInt32LE(jsonBuf.length, 4);
  padded.copy(pickle, 8);
  const dataBase = 8 + headerPickleSize;

  const tmpPath = appPath + '.cbg-tmp-' + process.pid;
  if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  const outFd = fs.openSync(tmpPath, 'w+');
  try {
    writeAll(outFd, prefix);
    writeAll(outFd, pickle);
    let written = 0;
    const copyBuf = Buffer.allocUnsafe(1024 * 1024);
    for (const task of tasks) {
      if (written !== task.offset) throw new Error('内部偏移不一致');
      if (task.kind === 'buffer') {
        writeAll(outFd, task.buffer);
      } else {
        let remaining = task.size;
        let oldPos = task.oldOffset;
        while (remaining > 0) {
          const chunk = Math.min(copyBuf.length, remaining);
          const n = fs.readSync(sourceAsar.fd, copyBuf, 0, chunk, sourceAsar.base + oldPos);
          if (n <= 0) throw new Error('读取原始文件数据失败: ' + task.rel);
          writeAll(outFd, copyBuf.subarray(0, n));
          oldPos += n;
          remaining -= n;
        }
      }
      written += task.size;
    }
    fs.fsyncSync(outFd);
  } catch (err) {
    try { fs.closeSync(outFd); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
  fs.closeSync(outFd);
  if (fs.statSync(tmpPath).size !== dataBase + cursor) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw new Error('生成的新 asar 大小校验失败');
  }

  // Validate the generated archive before touching the destination.
  const check = openAsar(tmpPath);
  try {
    const det = detectState(check);
    if (opts.expectPatched && !det.patched) throw new Error('生成的新 asar 未检测到补丁标记');
    if (opts.expectPatched === false && det.patched) throw new Error('去除补丁后仍检测到补丁标记');
  } finally {
    closeAsar(check);
  }

  // Windows requires all handles on the destination to allow delete/replace; close ours first.
  closeAsar(sourceAsar);
  try {
    fs.renameSync(tmpPath, appPath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      // Cindy is still running and holds the archive without FILE_SHARE_DELETE.
      // The destination usually still allows shared writes; fall back to a streaming
      // in-place rewrite so the patch can be prepared without killing the open app.
      try {
        copyOverInPlace(tmpPath, appPath);
        try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
        const verify = openAsar(appPath);
        try {
          const det = detectState(verify);
          if (opts.expectPatched && !det.patched) throw new Error('原地写入后未检测到补丁标记');
          if (opts.expectPatched === false && det.patched) throw new Error('原地写入后仍检测到补丁标记');
        } finally {
          closeAsar(verify);
        }
        if (!opts.quiet) console.log('提示: 检测到 Cindy 正在运行，已采用原地写入；请尽快完全退出并重新启动 Cindy 以加载补丁。');
        return;
      } catch (fallbackErr) {
        try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
        throw new Error('无法替换 app.asar（可能 Cindy 正在运行并占用文件）。请先完全退出 Cindy 后再重试。原始错误: ' + err.code + '；原地写入失败: ' + (fallbackErr && fallbackErr.message ? fallbackErr.message : fallbackErr));
      }
    }
    try { fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
}

function copyOverInPlace(srcPath, dstPath) {
  const srcFd = fs.openSync(srcPath, 'r');
  let dstFd = null;
  try {
    const srcSize = fs.fstatSync(srcFd).size;
    dstFd = fs.openSync(dstPath, 'r+');
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let position = 0;
    while (position < srcSize) {
      const want = Math.min(buf.length, srcSize - position);
      const n = fs.readSync(srcFd, buf, 0, want, position);
      if (n <= 0) throw new Error('读取临时 asar 失败');
      let done = 0;
      while (done < n) {
        const w = fs.writeSync(dstFd, buf, done, n - done, position + done);
        if (w <= 0) throw new Error('写入 app.asar 失败');
        done += w;
      }
      position += n;
    }
    fs.ftruncateSync(dstFd, srcSize);
    fs.fsyncSync(dstFd);
  } finally {
    if (dstFd != null) {
      try { fs.closeSync(dstFd); } catch (_) { /* ignore */ }
    }
    try { fs.closeSync(srcFd); } catch (_) { /* ignore */ }
  }
}

function listBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((name) => name.endsWith('.asar'))
    .sort()
    .map((name) => {
      const p = path.join(backupDir, name);
      const stat = fs.statSync(p);
      return { name, path: p, size: stat.size };
    });
}

function createBackupIfNeeded(appPath, backupDir, version) {
  fs.mkdirSync(backupDir, { recursive: true });
  const sha = hashFile(appPath).slice(0, 12);
  const backupName = 'app-' + version + '-' + sha + '-original.asar';
  const backupPath = path.join(backupDir, backupName);
  if (fs.existsSync(backupPath)) {
    if (hashFile(backupPath) === hashFile(appPath)) return { path: backupPath, created: false };
    const alt = path.join(backupDir, 'app-' + version + '-' + sha + '-' + Date.now().toString(36) + '-original.asar');
    fs.copyFileSync(appPath, alt);
    return { path: alt, created: true };
  }
  fs.copyFileSync(appPath, backupPath);
  if (hashFile(backupPath) !== hashFile(appPath)) {
    try { fs.unlinkSync(backupPath); } catch (_) { /* ignore */ }
    throw new Error('备份校验失败');
  }
  return { path: backupPath, created: true };
}

function cmdStatus(args) {
  if (!fs.existsSync(args.app)) throw new Error('找不到 app.asar: ' + args.app);
  const asar = openAsar(args.app);
  try {
    const state = detectState(asar);
    const backups = listBackups(args.backupDir);
    console.log('app: ' + args.app);
    console.log('version: ' + state.version);
    console.log('patched: ' + (state.patched ? 'yes' : 'no'));
    console.log('marker: ' + (state.marker ? 'yes' : 'no'));
    console.log('payload-js: ' + (state.hasJs ? 'yes' : 'no'));
    console.log('payload-css: ' + (state.hasCss ? 'yes' : 'no'));
    console.log('main-entry: ' + (state.hasMainEntry ? 'yes' : 'no'));
    const fuse = detectAsarIntegrityFuse(args.app);
    if (fuse.available) {
      console.log('asar-integrity-fuse: ' + (fuse.enabled === true ? 'ENABLED (直接改 app.asar 会导致无法启动)' : fuse.enabled === false ? 'disabled' : 'unknown'));
    }
    console.log('backups: ' + backups.length);
    for (const b of backups) console.log('  - ' + b.name + ' (' + b.size + ' bytes)');
    return 0;
  } finally {
    closeAsar(asar);
  }
}

function cmdVerify(args) {
  if (!fs.existsSync(args.app)) throw new Error('找不到 app.asar: ' + args.app);
  const asar = openAsar(args.app);
  try {
    const state = detectState(asar);
    const problems = [];
    if (!state.patched) problems.push('未检测到补丁标记或资源');
    if (!state.hasMainEntry) problems.push('index.html 缺少原始主入口脚本');
    if (state.hasJs) {
      const buf = extractFile(asar, ['.vite', 'renderer', 'main_window', 'assets', ASSET_JS]);
      const entry = getNode(asar.header, ['.vite', 'renderer', 'main_window', 'assets', ASSET_JS]);
      if (entry.integrity && entry.integrity.hash !== hashBuffer(buf)) problems.push('JS 资源 integrity 不匹配');
      if (buf.length < 100) problems.push('JS 资源内容异常');
    }
    if (state.hasCss) {
      const buf = extractFile(asar, ['.vite', 'renderer', 'main_window', 'assets', ASSET_CSS]);
      const entry = getNode(asar.header, ['.vite', 'renderer', 'main_window', 'assets', ASSET_CSS]);
      if (entry.integrity && entry.integrity.hash !== hashBuffer(buf)) problems.push('CSS 资源 integrity 不匹配');
    }
    const indexEntry = getNode(asar.header, ['.vite', 'renderer', 'main_window', 'index.html']);
    const indexBuf = extractFile(asar, ['.vite', 'renderer', 'main_window', 'index.html']);
    if (indexEntry.integrity && indexEntry.integrity.hash !== hashBuffer(indexBuf)) {
      problems.push('index.html integrity 不匹配');
    }
    if (problems.length) {
      console.error('VERIFY FAILED: ' + problems.join('; '));
      return 1;
    }
    console.log('verify ok: ' + args.app + ' (v' + state.version + ')');
    return 0;
  } finally {
    closeAsar(asar);
  }
}

function cmdApply(args) {
  if (!fs.existsSync(args.app)) throw new Error('找不到 app.asar: ' + args.app);
  const assets = [
    { name: ASSET_JS, source: path.join(PACKAGE_ROOT, 'payload', ASSET_JS) },
    { name: ASSET_CSS, source: path.join(PACKAGE_ROOT, 'payload', ASSET_CSS) }
  ];
  for (const asset of assets) {
    if (!fs.existsSync(asset.source)) throw new Error('补丁资源缺失: ' + asset.source);
  }
  const fuse = detectAsarIntegrityFuse(args.app);
  if (fuse.enabled === true && !args.skipFuseCheck) {
    throw new Error('检测到 Cindy.exe 已启用 Electron ASAR 完整性校验（EnableEmbeddedAsarIntegrityValidation）。直接修改 app.asar 会导致 Cindy 无法启动，已停止写入。需要先关闭该校验或改用不修改安装包的方案。');
  }
  const asar = openAsar(args.app);
  let state;
  let version;
  try {
    state = detectState(asar);
    version = state.version;
    if (!state.hasMainEntry) {
      throw new Error('index.html 结构不受支持（未找到主入口脚本），已停止修改');
    }
    let backup = null;
    if (!state.patched) {
      backup = createBackupIfNeeded(args.app, args.backupDir, version);
    }
    const newIndex = injectIntoIndexHtml(state.indexText);
    writePatchedAsar(args.app, asar, {
      indexHtml: newIndex,
      addAssets: assets,
      expectPatched: true
    });
    if (!args.quiet) {
      console.log((state.patched ? '补丁已更新' : '补丁已应用') + ': ' + args.app);
      console.log('version: ' + version);
      if (backup) {
        console.log('原始备份: ' + backup.path + (backup.created ? '（新建）' : '（已存在，内容一致）'));
      } else {
        console.log('原始备份: 已存在（当前已是补丁状态，未覆盖备份）');
      }
      console.log('提示: 需要完全退出并重新启动 Cindy 后生效。');
    }
    return 0;
  } finally {
    closeAsar(asar);
  }
}

function cmdRestore(args) {
  if (args.fromBackup) {
    const from = path.resolve(args.fromBackup);
    if (!fs.existsSync(from)) throw new Error('找不到备份文件: ' + from);
    if (!fs.existsSync(args.app)) throw new Error('找不到 app.asar: ' + args.app);
    if (!args.quiet) console.log('将使用备份覆盖 app.asar: ' + from);
    fs.copyFileSync(from, args.app);
    if (!args.quiet) console.log('已恢复: ' + args.app);
    return 0;
  }
  if (!fs.existsSync(args.app)) throw new Error('找不到 app.asar: ' + args.app);
  const asar = openAsar(args.app);
  try {
    const state = detectState(asar);
    if (!state.patched) {
      if (!args.quiet) console.log('当前未安装补丁，无需恢复: ' + args.app);
      return 0;
    }
    const cleanIndex = stripInjection(state.indexText);
    writePatchedAsar(args.app, asar, {
      indexHtml: cleanIndex,
      removedPaths: [
        '.vite/renderer/main_window/assets/' + ASSET_JS,
        '.vite/renderer/main_window/assets/' + ASSET_CSS
      ],
      expectPatched: false
    });
    if (!args.quiet) {
      console.log('已移除补丁: ' + args.app);
      console.log('提示: 需要完全退出并重新启动 Cindy 后生效。');
    }
    return 0;
  } finally {
    closeAsar(asar);
  }
}

function printHelp() {
  console.log('Cindy Buddy Groups patch tool');
  console.log('  node apply.mjs status  [--app <app.asar>]');
  console.log('  node apply.mjs apply   [--app <app.asar>] [--backup-dir <dir>]');
  console.log('  node apply.mjs restore [--app <app.asar>] [--from-backup <orig.asar>]');
  console.log('  node apply.mjs verify  [--app <app.asar>]');
  console.log('  --app 缺省: %LOCALAPPDATA%/Programs/Cindy/resources/app.asar 或 CINDY_APP_ASAR');
}

export async function main(argv) {
  const args = parseArgs(argv || process.argv.slice(2));
  if (args.help || !args.command) {
    printHelp();
    return args.command ? 0 : 1;
  }
  if (args.command === 'status') return cmdStatus(args);
  if (args.command === 'verify') return cmdVerify(args);
  if (args.command === 'apply') return cmdApply(args);
  if (args.command === 'restore') return cmdRestore(args);
  throw new Error('未知命令: ' + args.command);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code || 0;
  }).catch((err) => {
    console.error('ERROR: ' + (err && err.message ? err.message : String(err)));
    process.exitCode = 1;
  });
}
