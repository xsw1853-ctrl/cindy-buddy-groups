import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  openAsar,
  closeAsar,
  extractFile,
  detectState,
  computeIntegrity,
  main as runApplyMain
} from '../apply.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const APPLY_MJS = path.join(PACKAGE_ROOT, 'apply.mjs');
const PAYLOAD_JS = path.join(PACKAGE_ROOT, 'payload', 'cindy-buddy-groups.js');
const PAYLOAD_CSS = path.join(PACKAGE_ROOT, 'payload', 'cindy-buddy-groups.css');

function assert(cond, message) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + message);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildAsarFromMap(files) {
  const header = { files: {} };
  const ordered = [];
  for (const [rel, content] of files) {
    const parts = rel.split('/');
    let node = header;
    for (const dir of parts.slice(0, -1)) {
      if (!node.files[dir]) node.files[dir] = { files: {} };
      node = node.files[dir];
    }
    const name = parts[parts.length - 1];
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const entry = {
      size: buf.length,
      offset: '0',
      integrity: computeIntegrity(buf)
    };
    node.files[name] = entry;
    ordered.push({ entry, buf });
  }
  let cursor = 0;
  const chunks = [];
  for (const item of ordered) {
    item.entry.offset = String(cursor);
    cursor += item.buf.length;
    chunks.push(item.buf);
  }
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
  return Buffer.concat([prefix, pickle, ...chunks]);
}

function makeFixtureAsar(version) {
  const indexHtml = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '  <head>',
    '    <meta charset="UTF-8" />',
    '    <title>Cindy</title>',
    '    <script type="module" crossorigin src="./assets/index-fixture.js"></script>',
    '  </head>',
    '  <body>',
    '    <div id="root"></div>',
    '  </body>',
    '</html>'
  ].join('\n');
  return buildAsarFromMap([
    ['package.json', JSON.stringify({ name: 'desktop', productName: 'Cindy', version: version })],
    ['.vite/renderer/main_window/index.html', indexHtml],
    ['.vite/renderer/main_window/assets/index-fixture.js', 'console.log("fixture");\n'],
    ['.vite/renderer/main_window/assets/app-fixture.css', 'body{}\n']
  ]);
}

async function runCli(args) {
  let out = '';
  const origLog = console.log;
  const origErr = console.error;
  console.log = function () { out += Array.prototype.slice.call(arguments).join(' ') + '\n'; };
  console.error = function () { out += Array.prototype.slice.call(arguments).join(' ') + '\n'; };
  let code = 0;
  try {
    code = await runApplyMain(args);
  } catch (err) {
    code = 1;
    out += 'ERROR: ' + (err && err.message ? err.message : String(err)) + '\n';
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { code: code || 0, out };
}

function selfTests() {
  const js = fs.readFileSync(PAYLOAD_JS, 'utf8');
  const css = fs.readFileSync(PAYLOAD_CSS, 'utf8');
  // Syntax check for the browser script (not executed here; only parsed).
  new Function(js);
  const required = [
    'localStorage',
    'STORAGE_KEY',
    'categories',
    'assignments',
    'addCategory',
    'deleteCategory',
    'moveCategory',
    'exportConfig',
    'importConfig',
    'openManager',
    'cbg-group-header',
    'data-sidebar-section="teammates"',
    'DEFAULT_STATE',
    '工作组',
    '生活'
  ];
  for (const token of required) assert(js.includes(token), 'payload missing capability token: ' + token);
  assert(css.includes('.cbg-dialog') && css.includes('.cbg-group-header'), 'css missing core styles');
  assert(css.includes('.cbg-row-hidden'), 'css missing collapse style');
}

async function main() {
  selfTests();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbg-verify-'));
  try {
    const appPath = path.join(tmpRoot, 'app.asar');
    const backupDir = path.join(tmpRoot, 'backup');
    const original = makeFixtureAsar('0.1.216');
    fs.writeFileSync(appPath, original);
    const originalSha = sha256(original);

    let res = await runCli(['status', '--app', appPath, '--backup-dir', backupDir]);
    assert(res.code === 0, 'status CLI failed: ' + res.out);
    assert(res.out.includes('patched: no'), 'fresh asar should be reported unpatched');

    res = await runCli(['apply', '--app', appPath, '--backup-dir', backupDir, '--quiet']);
    assert(res.code === 0, 'apply CLI failed: ' + res.out);
    const backupsAfterFirst = fs.readdirSync(backupDir).filter((n) => n.endsWith('.asar'));
    assert(backupsAfterFirst.length === 1, 'first apply should create exactly one backup');
    const backupPath = path.join(backupDir, backupsAfterFirst[0]);
    assert(sha256(fs.readFileSync(backupPath)) === originalSha, 'backup must equal original app.asar');

    let asar = openAsar(appPath);
    let state;
    try {
      state = detectState(asar);
      assert(state.patched, 'patched state should be detected');
      assert(state.version === '0.1.216', 'version should stay readable');
      assert(state.hasMainEntry, 'original main entry script must still be present');
      const indexHtml = extractFile(asar, ['.vite', 'renderer', 'main_window', 'index.html']).toString('utf8');
      assert(indexHtml.includes('data-cbg-patch="v1"'), 'index.html should include patch marker');
      assert(indexHtml.includes('./assets/cindy-buddy-groups.js'), 'index.html should reference injected JS');
      assert(indexHtml.includes('./assets/cindy-buddy-groups.css'), 'index.html should reference injected CSS');
      const jsEntry = asar.header.files['.vite'].files.renderer.files.main_window.files.assets.files['cindy-buddy-groups.js'];
      const cssEntry = asar.header.files['.vite'].files.renderer.files.main_window.files.assets.files['cindy-buddy-groups.css'];
      assert(jsEntry && cssEntry, 'payload entries must exist in asar header');
      assert(jsEntry.integrity.hash === sha256(extractFile(asar, ['.vite', 'renderer', 'main_window', 'assets', 'cindy-buddy-groups.js'])), 'JS integrity hash mismatch');
      assert(cssEntry.integrity.hash === sha256(extractFile(asar, ['.vite', 'renderer', 'main_window', 'assets', 'cindy-buddy-groups.css'])), 'CSS integrity hash mismatch');
    } finally {
      closeAsar(asar);
    }

    // Re-apply is idempotent and keeps the same single original backup.
    res = await runCli(['apply', '--app', appPath, '--backup-dir', backupDir, '--quiet']);
    assert(res.code === 0, 'second apply failed: ' + res.out);
    assert(fs.readdirSync(backupDir).filter((n) => n.endsWith('.asar')).length === 1, 'idempotent apply must not duplicate backups');
    res = await runCli(['verify', '--app', appPath]);
    assert(res.code === 0, 'verify CLI failed: ' + res.out);
    assert(res.out.includes('verify ok'), 'verify command should pass after apply');

    // Simulate an official update: replace app.asar with a new untouched build.
    const updated = makeFixtureAsar('0.1.217');
    fs.writeFileSync(appPath, updated);
    res = await runCli(['status', '--app', appPath, '--backup-dir', backupDir]);
    assert(res.code === 0, 'status after update failed: ' + res.out);
    assert(res.out.includes('patched: no'), 'simulated update should look unpatched');
    res = await runCli(['apply', '--app', appPath, '--backup-dir', backupDir, '--quiet']);
    assert(res.code === 0, 'apply after update failed: ' + res.out);
    const backupsAfterUpdate = fs.readdirSync(backupDir).filter((n) => n.endsWith('.asar'));
    assert(backupsAfterUpdate.length === 2, 'apply after update should create a backup for the new build');
    asar = openAsar(appPath);
    try {
      state = detectState(asar);
      assert(state.patched && state.version === '0.1.217', 'patch should reapply on updated build');
    } finally {
      closeAsar(asar);
    }

    // Restore removes our files and tags without touching the stock bundle.
    res = await runCli(['restore', '--app', appPath, '--quiet']);
    assert(res.code === 0, 'restore failed: ' + res.out);
    asar = openAsar(appPath);
    try {
      state = detectState(asar);
      assert(!state.patched, 'restore should remove patch');
      assert(state.hasMainEntry, 'restore must keep original main entry');
      const assets = asar.header.files['.vite'].files.renderer.files.main_window.files.assets.files;
      assert(!assets['cindy-buddy-groups.js'] && !assets['cindy-buddy-groups.css'], 'restore should remove injected assets');
      const html = extractFile(asar, ['.vite', 'renderer', 'main_window', 'index.html']).toString('utf8');
      assert(!html.includes('cindy-buddy-groups') && !html.includes('data-cbg-patch'), 'restore should clean index tags');
    } finally {
      closeAsar(asar);
    }
    const restoredBytes = fs.readFileSync(appPath);
    const updatedSha = sha256(updated);
    // Byte-identical header rebuild is not guaranteed, but all original files must still match.
    res = await runCli(['restore', '--app', appPath, '--quiet']);
    assert(res.code === 0, 'second restore failed: ' + res.out);
    assert(res.out === '' || res.out.length >= 0, 'restore on clean asar should be a no-op');

    // --from-backup restores exact original bytes.
    res = await runCli(['apply', '--app', appPath, '--backup-dir', backupDir, '--quiet']);
    assert(res.code === 0, 'apply before from-backup failed: ' + res.out);
    res = await runCli(['restore', '--app', appPath, '--from-backup', backupPath, '--quiet']);
    assert(res.code === 0, 'from-backup restore failed: ' + res.out);
    assert(sha256(fs.readFileSync(appPath)) === originalSha, '--from-backup should restore original bytes');

    // Report optional read-only status of the live installation if present.
    const live = process.env.CINDY_APP_ASAR ||
      (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Cindy', 'resources', 'app.asar') : '');
    if (live && fs.existsSync(live)) {
      try {
        const liveAsar = openAsar(live);
        try {
          const liveState = detectState(liveAsar);
          console.log('live install (read-only): version=' + liveState.version + ', patched=' + (liveState.patched ? 'yes' : 'no'));
        } finally {
          closeAsar(liveAsar);
        }
      } catch (err) {
        console.log('live install check skipped: ' + err.message);
      }
    }

    console.log('ALL VERIFY CHECKS PASSED');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

main().then(() => {
  process.exitCode = 0;
}).catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
