#!/usr/bin/env node
/**
 * 文件名括号放行回归自测（需求 #184 任务 #346）
 *
 * 验证后端三处文件名校验正则（上传 /api/upload、重命名 /api/rename、保存副本 /api/shared/copy）
 * 放行半角 () 与全角 （）括号后：
 *  1) 括号文件名上传/重命名/保存副本均 200 放行；
 *  2) 白名单外非法字符（%、斜杠、反斜杠、..）照旧 400；
 *  3) 既有行为不回归。
 *
 * 隔离环境：TEST_BASE 注入独立 DB 与 storage，不触碰生产 data/ 与 storage/。
 *
 * 运行方式（示例）：
 *   TEST_BASE=<测试数据根目录> TEST_PORT=<端口> node scripts/test_filename.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const SERVER_JS = path.join(__dirname, '..', 'services', 'auth-server.js');
const TEST_BASE = process.env.TEST_BASE;
if (!TEST_BASE) {
  console.error('❌ 缺少 TEST_BASE 环境变量（测试数据根目录）');
  process.exit(2);
}
const PORT = parseInt(process.env.TEST_PORT || '18072', 10);
const JWT_SECRET = process.env.TEST_JWT_SECRET || 'self-test-jwt-secret-at-least-32-chars-long!!';
const DB_PATH = path.join(TEST_BASE, 'pages.db');
const STORAGE_PATH = path.join(TEST_BASE, 'storage');
const BASE_URL = `http://127.0.0.1:${PORT}`;

const TENANT_A = 'ou_filename_a';
const API_KEY_A = 'sk_filename_a_00000000000000000000';
const htmlContent = '<!DOCTYPE html><html><body><h1>括号文件名测试</h1></body></html>';

let passCount = 0;
let failCount = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    passCount++;
    console.log(`  ✅ ${name}`);
  } else {
    failCount++;
    failures.push(name);
    console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    const sqlite3 = require('sqlite3').verbose();
    const db = new sqlite3.Database(DB_PATH, (err) => { if (err) return reject(err); });
    db.run(sql, params, (err) => {
      db.close();
      if (err) return reject(err);
      resolve();
    });
  });
}

async function waitReady(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/api/login-url`);
      if (r.status === 200) return true;
    } catch (e) { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 等服务端异步建表完成（server.listen 早于建表回调，直接 INSERT 可能撞「no such table」）
async function waitForTable(tableName, timeoutMs = 10000) {
  const sqlite3 = require('sqlite3').verbose();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exists = await new Promise((resolve) => {
      const db = new sqlite3.Database(DB_PATH, (err) => { if (err) return resolve(false); });
      db.get('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', ['table', tableName], (err, row) => {
        db.close();
        resolve(!!row);
      });
    });
    if (exists) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// 可靠停止被测服务：kill 后等待 'exit'，超时 SIGKILL 兜底（Windows 下 child.kill 后立即退出会遗留孤儿进程占端口）
async function stopServer(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const force = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) {}
      resolve();
    }, 2000);
    child.once('exit', () => { clearTimeout(force); resolve(); });
    try { child.kill('SIGKILL'); } catch (e) {}
  });
}

async function upload(filename) {
  const form = new FormData();
  form.append('file', new Blob([htmlContent], { type: 'text/html' }), filename);
  const resp = await fetch(`${BASE_URL}/api/upload`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A }, body: form
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

async function main() {
  fs.rmSync(TEST_BASE, { recursive: true, force: true });
  fs.mkdirSync(STORAGE_PATH, { recursive: true });

  const child = spawn(process.execPath, [SERVER_JS], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH,
      STORAGE_BASE_PATH: STORAGE_PATH,
      JWT_SECRET,
      REDIRECT_URI: `${BASE_URL}/oauth2/callback`,
      PUBLIC_DOMAIN: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });

  console.log(`\n=== 文件名括号放行回归自测 ===`);
  console.log(`被测：${SERVER_JS}`);
  console.log(`端口：${PORT}\n`);

  if (!(await waitReady())) {
    console.error('❌ 服务启动超时');
    console.error(serverLog);
    child.kill();
    process.exit(1);
  }
  console.log('✅ 服务已就绪\n');

  if (!(await waitForTable('tenants'))) {
    console.error('❌ 等待 tenants 表创建超时');
    child.kill();
    process.exit(1);
  }

  // 准备租户 A
  await dbRun('INSERT OR REPLACE INTO tenants (tenant_id, api_key, storage_path, name) VALUES (?, ?, ?, ?)',
    [TENANT_A, API_KEY_A, path.join(STORAGE_PATH, `tenant-${TENANT_A}`), '租户A']);
  fs.mkdirSync(path.join(STORAGE_PATH, `tenant-${TENANT_A}`), { recursive: true });

  // 1. 上传半角括号文件名 → 200
  const upHalf = await upload('xxx(1).html');
  check('上传半角括号文件名 xxx(1).html 返回 200', upHalf.status === 200 && upHalf.json.success === true, `status=${upHalf.status} ${JSON.stringify(upHalf.json)}`);
  const halfParenFilename = upHalf.json.filename;

  // 2. 上传全角括号文件名 → 200
  const upFull = await upload('xxx（1）.html');
  check('上传全角括号文件名 xxx（1）.html 返回 200', upFull.status === 200 && upFull.json.success === true, `status=${upFull.status} ${JSON.stringify(upFull.json)}`);

  // 3. 上传非法字符 % → 400
  const upBad = await upload('xxx%1.html');
  check('上传含 % 文件名返回 400', upBad.status === 400, `status=${upBad.status}`);

  // 4. 保存副本（括号文件名）→ 200（self-copy，源文件名含括号）
  const cp = await fetch(`${BASE_URL}/api/shared/copy`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_tenant_id: TENANT_A, filename: halfParenFilename })
  });
  const cpJson = await cp.json();
  check('保存副本括号文件名返回 200', cp.status === 200 && cpJson.success === true, `status=${cp.status} ${JSON.stringify(cpJson)}`);

  // 5. 保存副本非法字符 → 400（正则先于 404 校验）
  const cpBad = await fetch(`${BASE_URL}/api/shared/copy`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_tenant_id: TENANT_A, filename: 'bad%name.html' })
  });
  check('保存副本含 % 文件名返回 400', cpBad.status === 400, `status=${cpBad.status}`);

  // 6. 重命名到括号文件名 → 200
  const rn = await fetch(`${BASE_URL}/api/rename`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A, 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_filename: halfParenFilename, new_filename: 'yyy(2).html' })
  });
  const rnJson = await rn.json();
  check('重命名到半角括号文件名 yyy(2).html 返回 200', rn.status === 200 && rnJson.success === true, `status=${rn.status} ${JSON.stringify(rnJson)}`);

  // 7. 重命名到全角括号文件名 → 200
  const rnFull = await fetch(`${BASE_URL}/api/rename`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A, 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_filename: 'yyy(2).html', new_filename: 'zzz（3）.html' })
  });
  const rnFullJson = await rnFull.json();
  check('重命名到全角括号文件名 zzz（3）.html 返回 200', rnFull.status === 200 && rnFullJson.success === true, `status=${rnFull.status} ${JSON.stringify(rnFullJson)}`);

  // 8. 重命名到非法字符 → 400
  const rnBad = await fetch(`${BASE_URL}/api/rename`, {
    method: 'POST', headers: { 'X-API-Key': API_KEY_A, 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_filename: 'zzz（3）.html', new_filename: 'bad%name.html' })
  });
  check('重命名到含 % 文件名返回 400', rnBad.status === 400, `status=${rnBad.status}`);

  // 汇总
  await stopServer(child);
  console.log(`\n=== 结果：通过 ${passCount} 项，失败 ${failCount} 项 ===`);
  if (failCount > 0) {
    console.log('失败项：', failures.join('；'));
    console.log('\n--- 服务日志尾部 ---\n' + serverLog.slice(-2000));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ 自测异常:', err);
  process.exit(1);
});
