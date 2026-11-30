/**
 * 网页分享公共服务 - 多租户版
 * 支持飞书 OAuth 认证 + JWT Token + API_KEY 鉴权
 * 
 * 修复内容：
 * 1. 使用 JWT Token 替代内存 Session，解决服务重启后登录状态丢失问题
 * 2. 修复 multipart/form-data 解析逻辑，正确处理 boundary 提取
 * 3. 增强错误处理和日志记录
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();

// 服务配置（全部从环境变量读取）
const PORT = process.env.PORT || 9080;
const CLIENT_ID = process.env.FEISHU_APP_ID;
const CLIENT_SECRET = process.env.FEISHU_APP_SECRET;
const PUBLIC_DOMAIN = process.env.PUBLIC_DOMAIN || '';
const BASE_URL = PUBLIC_DOMAIN ? `https://${PUBLIC_DOMAIN}` : '';
const REDIRECT_URI = process.env.REDIRECT_URI || (BASE_URL ? `${BASE_URL}/oauth2/callback` : '');
const STORAGE_BASE_PATH = process.env.STORAGE_BASE_PATH || path.join(__dirname, '..', 'storage');

// SQLite 数据库路径（可用环境变量覆盖，便于隔离测试环境）
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'pages.db');

// 初始化数据库
let db;
try {
  console.log('🔧 正在初始化数据库:', DB_PATH);
  const dbDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dbDir)) {
    console.log('📁 创建数据库目录:', dbDir);
    fs.mkdirSync(dbDir, { recursive: true });
  }
  
  // 直接打开数据库，如果文件不存在 SQLite 会自动创建
  db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
      console.error('❌ 数据库连接失败:', err.message);
      process.exit(1);
    }
    console.log('✅ 数据库连接成功');
    
    // 创建表
    db.run('CREATE TABLE IF NOT EXISTS page_display_names (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, filename TEXT NOT NULL, display_name TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(tenant_id, filename))', function(err) {
      if (err) {
        console.error('❌ 创建表失败:', err.message);
        process.exit(1);
      }
    });
    
    // 创建租户表
    db.run('CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY, api_key TEXT NOT NULL, storage_path TEXT NOT NULL, name TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)', function(err) {
      if (err) {
        console.error('❌ 创建租户表失败:', err.message);
        process.exit(1);
      }
      console.log('✅ SQLite 数据库已初始化');
    });

    db.run('CREATE TABLE IF NOT EXISTS page_favorites (tenant_id TEXT NOT NULL, filename TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (tenant_id, filename))', function(err) {
      if (err) {
        console.error('❌ 创建收藏表失败:', err.message);
      } else {
        console.log('✅ page_favorites 表已就绪');
      }
    });

    db.run('CREATE TABLE IF NOT EXISTS page_categories (tenant_id TEXT NOT NULL, filename TEXT NOT NULL, category TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (tenant_id, filename))', function(err) {
      if (err) {
        console.error('❌ 创建分类表失败:', err.message);
      } else {
        console.log('✅ page_categories 表已就绪');
      }
    });

    // 共享记录表：接收方打开他人租户页面时自动记录，(owner_id, source_tenant_id, filename) 为幂等键
    db.run('CREATE TABLE IF NOT EXISTS page_shares (owner_id TEXT NOT NULL, source_tenant_id TEXT NOT NULL, filename TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (owner_id, source_tenant_id, filename))', function(err) {
      if (err) {
        console.error('❌ 创建共享表失败:', err.message);
      } else {
        console.log('✅ page_shares 表已就绪');
      }
    });

    // 迁移：为旧 tenants 表添加 name 列（幂等，已存在则跳过）
    db.run('ALTER TABLE tenants ADD COLUMN name TEXT', function(err) {
      if (err && !err.message.includes('duplicate column')) {
        console.error('⚠️  迁移 tenants 表失败:', err.message);
      } else if (!err) {
        console.log('✅ tenants 表已迁移：添加 name 列');
      }
    });

    // 迁移：为 tenants 表添加 theme 列（主题偏好，默认 classic）
    db.run('ALTER TABLE tenants ADD COLUMN theme TEXT DEFAULT "classic"', function(err) {
      if (err && !err.message.includes('duplicate column')) {
        console.error('⚠️  迁移 tenants.theme 失败:', err.message);
      } else if (!err) {
        console.log('✅ tenants 表已迁移：添加 theme 列');
      }
    });
    
    // 查询并打印租户总数
    db.get('SELECT COUNT(*) as count FROM tenants', function(err, row) {
      if (err) {
        console.error('❌ 查询租户表失败:', err.message);
        return;
      }
      console.log(`📊 数据库租户总数：${row.count}`);
    });
  });
} catch (err) {
  console.error('❌ 数据库初始化失败:', err);
  process.exit(1);
}

// JWT 配置（必须从环境变量读取，禁止硬编码）
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRY = '7d'; // JWT 有效期 7 天

// 必要配置校验
if (!JWT_SECRET) {
  console.error('❌ 错误：JWT_SECRET 未配置');
  console.error('   请设置环境变量 JWT_SECRET');
  process.exit(1);
}

if (!REDIRECT_URI) {
  console.error('❌ 错误：REDIRECT_URI 未配置');
  console.error('   请设置环境变量 REDIRECT_URI 或 PUBLIC_DOMAIN');
  process.exit(1);
}

console.log('🔐 网页分享公共服务（多租户版 - JWT 增强）');
console.log(`   Port: ${PORT}`);
console.log(`   Redirect URI: ${REDIRECT_URI}`);
console.log(`   存储路径：${STORAGE_BASE_PATH}`);
console.log(`   JWT 有效期：${JWT_EXPIRY}`);

// JWT 工具函数（使用 Node 内置 crypto 实现 HMAC-SHA256 签名）
function base64UrlEncode(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function generateJWT(payload) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const exp = Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60); // 7 天
  const fullPayload = { ...payload, exp, iat: Math.floor(Date.now() / 1000) };
  
  const headerB64 = base64UrlEncode(Buffer.from(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(fullPayload)));
  const signature = crypto.createHmac('sha256', JWT_SECRET)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  
  return `${headerB64}.${payloadB64}.${signature}`;
}

function verifyJWT(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    
    const [headerB64, payloadB64, signature] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
    
    // 验证签名
    const expectedSig = crypto.createHmac('sha256', JWT_SECRET)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    
    if (signature !== expectedSig) return null;
    
    // 验证过期时间
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      console.log('⚠️ JWT 已过期');
      return null;
    }
    
    return payload;
  } catch (err) {
    console.error('❌ JWT 验证失败:', err.message);
    return null;
  }
}

// Cookie 处理
function parseCookies(req) {
  const cookies = {};
  if (req.headers.cookie) {
    req.headers.cookie.split(';').forEach(c => {
      const [k, v] = c.trim().split('=');
      if (k && v) cookies[k] = decodeURIComponent(v);
    });
  }
  return cookies;
}

function setCookie(name, value, maxAge = 604800) {
  const expires = new Date(Date.now() + maxAge * 1000).toUTCString();
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Expires=${expires}; SameSite=Lax`;
}

// 获取租户配置（从数据库查询）
function getTenantByApiKey(apiKey) {
  return new Promise((resolve, reject) => {
    db.get('SELECT tenant_id, api_key, storage_path FROM tenants WHERE api_key = ?', [apiKey], function(err, row) {
      if (err) {
        reject(err);
        return;
      }
      if (row) {
        resolve({ id: row.tenant_id, api_key: row.api_key, storage_path: row.storage_path });
      } else {
        resolve(null);
      }
    });
  });
}

// 根据 open_id 获取租户（从数据库查询）
function getTenantByOpenId(openId) {
  return new Promise((resolve, reject) => {
    db.get('SELECT tenant_id, api_key, storage_path FROM tenants WHERE tenant_id = ?', [openId], function(err, row) {
      if (err) {
        reject(err);
        return;
      }
      if (row) {
        resolve({ id: row.tenant_id, api_key: row.api_key, storage_path: row.storage_path });
      } else {
        resolve(null);
      }
    });
  });
}

// 获取来源租户的显示信息（name + storage_path），供共享列表与保存副本使用
function getSourceTenantInfo(sourceTenantId) {
  return new Promise((resolve) => {
    db.get('SELECT name, storage_path FROM tenants WHERE tenant_id = ?', [sourceTenantId], function(err, row) {
      if (err || !row) {
        resolve(null);
        return;
      }
      resolve({ name: row.name || null, storage_path: row.storage_path });
    });
  });
}

// 正确提取 boundary（处理分号后的额外参数）
function extractBoundary(contentType) {
  if (!contentType) return null;
  const match = contentType.match(/boundary=([^;]+)/i);
  return match ? match[1].trim().replace(/['"]/g, '') : null;
}

// 获取 app_access_token
async function getAppAccessToken() {
  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      app_id: CLIENT_ID,
      app_secret: CLIENT_SECRET
    })
  });
  const data = await res.json();
  if (data.code !== 0) {
    throw new Error(`获取 app_access_token 失败：${data.msg}`);
  }
  return data.app_access_token;
}

// 用 code 换取 user_access_token
async function getUserAccessToken(code, appAccessToken) {
  const res = await fetch('https://open.feishu.cn/open-apis/authen/v1/access_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${appAccessToken}`
    },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code: code
    })
  });
  const data = await res.json();
  if (data.code !== 0) {
    throw new Error(`获取 user_access_token 失败：${data.msg}`);
  }
  return data.data;
}

// 获取用户信息
async function getUserInfo(userAccessToken) {
  const res = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
    headers: {
      'Authorization': `Bearer ${userAccessToken}`,
      'Content-Type': 'application/json'
    }
  });
  const data = await res.json();
  if (data.code !== 0) {
    throw new Error(`获取用户信息失败：${data.msg}`);
  }
  return data.data;
}

// 读取 HTML 文件
function readHtml(filename) {
  const filepath = path.join(__dirname, '..', 'web', filename);
  if (fs.existsSync(filepath)) {
    return fs.readFileSync(filepath, 'utf-8');
  }
  return null;
}

// 解析租户存储内的文件绝对路径，防路径穿越；越界返回 null。
// path.resolve 会归一化 ../ 与 ..\（Windows 反斜杠），startsWith(root + sep) 白名单同时拦截两种分隔符变体。
function resolveStorageFile(storagePath, filename) {
  if (!filename || typeof filename !== 'string') return null;
  const root = path.resolve(storagePath);
  const target = path.resolve(storagePath, filename);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return null; // 穿越 storage_path 之外
  }
  return target;
}

// 设置安全响应头
function setSecurityHeaders(res) {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const cookies = parseCookies(req);
  
  // CORS 支持
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
  
  setSecurityHeaders(res);
  
  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }
  
  try {
    // 1. 首页
    if (url.pathname === '/') {
      const html = readHtml('index.html');
      if (html) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 Not Found</h1>');
      }
      return;
    }
    
    // 2. API - 检查登录状态（JWT Token 验证）
    if (url.pathname === '/api/check') {
      const jwtToken = cookies.jwt_token;
      if (jwtToken) {
        const payload = verifyJWT(jwtToken);
        if (payload) {
          const tenant = await getTenantByOpenId(payload.open_id);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 
            authenticated: true, 
            user: {
              open_id: payload.open_id,
              name: payload.name,
              tenant_id: payload.tenant_id
            },
            api_key: tenant?.api_key || null
          }));
          return;
        }
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ authenticated: false }));
      return;
    }
    
    // 3. API - 获取登录 URL
    if (url.pathname === '/api/login-url') {
      const state = crypto.randomBytes(16).toString('hex');
      let redirectUrl = url.searchParams.get('redirect') || '/pages.html';
      
      // 将 redirectUrl 存入临时 state（用于 OAuth 回调后跳转）
      const tempState = {
        redirectUrl: redirectUrl,
        created: Date.now()
      };
      
      // 简单内存存储 state（仅用于 OAuth 流程，不存储用户会话）
      if (!global.oauthStates) global.oauthStates = new Map();
      global.oauthStates.set(`state:${state}`, tempState);
      
      const authUrl = new URL('https://open.feishu.cn/open-apis/authen/v1/authorize');
      authUrl.searchParams.set('app_id', CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
      authUrl.searchParams.set('state', state);
      
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 
        url: authUrl.toString(),
        state: state
      }));
      return;
    }
    
    // 4. API - 退出登录
    if (url.pathname === '/api/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'jwt_token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; HttpOnly'
      });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    
    // 5. OAuth 回调
    if (url.pathname === '/oauth2/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>❌ 授权失败：缺少授权码</h1>');
        return;
      }
      
      try {
        const appAccessToken = await getAppAccessToken();
        const tokenData = await getUserAccessToken(code, appAccessToken);
        const userInfo = await getUserInfo(tokenData.access_token);
        
        console.log(`✅ 用户登录成功：${userInfo.name} (${userInfo.open_id})`);
        
        // 自动注册：首次登录自动创建租户
        const openId = userInfo.open_id;
        let tenant = await getTenantByOpenId(openId);
        if (!tenant) {
          const apiKey = 'sk_' + openId + '_' + crypto.randomBytes(16).toString('hex');
          const storagePath = path.join(STORAGE_BASE_PATH, `tenant-${openId}`);
          
          // 保存到数据库（含用户名）
          await new Promise((resolve, reject) => {
            db.run('INSERT OR REPLACE INTO tenants (tenant_id, api_key, storage_path, name) VALUES (?, ?, ?, ?)', [openId, apiKey, storagePath, userInfo.name], function(err) {
              if (err) {
                reject(err);
                return;
              }
              console.log(`✅ 租户已保存到数据库：${openId}`);
              resolve();
            });
          });
          
          // 创建存储目录
          if (!fs.existsSync(storagePath)) {
            fs.mkdirSync(storagePath, { recursive: true });
          }
          
          console.log(`✅ 自动创建租户：${openId}`);
          tenant = { id: openId, api_key: apiKey, storage_path: storagePath };
        } else {
          // 已有用户：更新 name（飞书昵称可能变更）
          db.run('UPDATE tenants SET name = ? WHERE tenant_id = ?', [userInfo.name, openId], function(err) {
            if (err) {
              console.error(`⚠️  更新用户 name 失败：${err.message}`);
            }
          });
        }
        
        // 生成 JWT Token（包含用户信息和 API_KEY）
        const jwtToken = generateJWT({
          open_id: openId,
          name: userInfo.name,
          email: userInfo.email || '',
          avatar: userInfo.avatar || '',
          tenant_id: openId,
          api_key: tenant.api_key
        });
        
        // 获取跳转地址
        let redirectUrl = '/pages.html';
        if (global.oauthStates && global.oauthStates.has(`state:${state}`)) {
          const stateData = global.oauthStates.get(`state:${state}`);
          redirectUrl = stateData.redirectUrl || '/pages.html';
          global.oauthStates.delete(`state:${state}`);
        }
        
        res.writeHead(302, {
          'Location': redirectUrl,
          'Set-Cookie': setCookie('jwt_token', jwtToken)
        });
        res.end();
        
      } catch (err) {
        console.error('❌ OAuth 错误:', err.message);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<h1>❌ 授权失败</h1><p>${err.message}</p>`);
      }
      return;
    }
    
    // 6. API - 文件上传（需要 API_KEY）
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      const contentType = req.headers['content-type'] || '';
      console.log('📝 上传请求 content-type:', contentType);
      
      if (!contentType.includes('multipart/form-data')) {
        console.log('❌ 不是 multipart 格式');
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid content type' }));
        return;
      }
      
      const boundary = extractBoundary(contentType);
      console.log('📝 boundary:', boundary);
      if (!boundary) {
        console.log('❌ boundary 提取失败');
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid boundary' }));
        return;
      }
      
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks);
          console.log('📝 请求体长度:', body.length);
          const boundaryStr = Buffer.from('--' + boundary);
          
          // 使用 Buffer 分割，保留原始字节
          const parts = [];
          let start = 0;
          let idx;
          while ((idx = body.indexOf(boundaryStr, start)) !== -1) {
            parts.push(body.slice(start, idx));
            start = idx + boundaryStr.length;
          }
          console.log('📝 parts 数量:', parts.length);
          
          let filename = null;
          let fileData = null;
          
          for (const part of parts) {
            if (part.length === 0) continue;
            
            // 将 header 部分转为 UTF-8 字符串来解析 filename
            const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
            if (headerEnd === -1) continue;
            
            const headerStr = part.slice(0, headerEnd).toString('utf8');
            console.log('📝 header:', headerStr.substring(0, 200));
            
            const filenameMatch = headerStr.match(/filename="([^"]+)"/);
            if (filenameMatch) {
              filename = filenameMatch[1];
              console.log('📝 解析出的文件名:', filename, '(长度:', filename.length, ')');
            }
            
            // 文件数据保留为 Buffer
            const dataStart = headerEnd + 4; // \r\n\r\n 长度
            fileData = part.slice(dataStart);
            
            // 移除末尾的 boundary 标记和换行
            const trailingBoundary = Buffer.from('\r\n--');
            const trailingNewline = Buffer.from('\r\n');
            if (fileData.slice(-trailingBoundary.length).equals(trailingBoundary)) {
              fileData = fileData.slice(0, -trailingBoundary.length);
            }
            if (fileData.slice(-trailingNewline.length).equals(trailingNewline)) {
              fileData = fileData.slice(0, -trailingNewline.length);
            }
          }
          
          console.log('📝 最终 filename:', filename, 'fileData 长度:', fileData ? fileData.length : 0);
          
          if (!filename || !fileData) {
            console.log('❌ 文件解析失败：filename=', filename, 'fileData=', fileData ? 'has data' : 'empty');
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'No file found' }));
            return;
          }
          
          // 文件名校验（添加调试日志）
          const filenameValid = /^[a-zA-Z0-9_\u4e00-\u9fa5\s-()（）]+\.(html|htm)$/i.test(filename);
          console.log('📝 文件名验证:', filename, '有效=', filenameValid);
          if (!filenameValid) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '文件名无效：' + filename }));
            return;
          }
          
          const timestamp = Date.now();
          const safeFilename = `${timestamp}-${filename}`;
          
          // 确保存储目录存在
          if (!fs.existsSync(tenant.storage_path)) {
            fs.mkdirSync(tenant.storage_path, { recursive: true });
          }
          
          const filePath = path.join(tenant.storage_path, safeFilename);
          fs.writeFileSync(filePath, fileData);  // fileData 已经是 Buffer
          
          // 计算 display_name：去掉时间戳前缀，用原始文件名
          const displayName = filename.replace(/^upload-/, '');
          
          console.log(`✅ 文件上传成功：${tenant.id}/${safeFilename}`);
          
          // 在数据库中创建记录（display_name 直接用原始文件名）
          db.run('INSERT OR IGNORE INTO page_display_names (tenant_id, filename, display_name) VALUES (?, ?, ?)', [tenant.id, safeFilename, displayName], function(err) {
            if (err) {
              console.error('❌ 数据库写入失败:', err.message);
            } else {
              console.log(`✅ 数据库记录已创建：${tenant.id}/${safeFilename} -> ${displayName}`);
            }
          });
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 
            success: true, 
            filename: safeFilename,
            url: BASE_URL ? `${BASE_URL}/${tenant.id}/pages/${safeFilename}` : `/${tenant.id}/pages/${safeFilename}`
          }));
        } catch (err) {
          console.error('❌ 上传错误:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '文件解析失败：' + err.message }));
        }
      });
      return;
    }
    
    // 6.5. API - 替换文件（需要 API_KEY）
    if (url.pathname === '/api/replace' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }

      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }

      const targetFilename = url.searchParams.get('filename');
      if (!targetFilename) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 filename 参数' }));
        return;
      }

      const targetPath = resolveStorageFile(tenant.storage_path, targetFilename);
      if (!targetPath || !fs.existsSync(targetPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '文件不存在: ' + targetFilename }));
        return;
      }

      const contentType = req.headers['content-type'] || '';
      if (!contentType.includes('multipart/form-data')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid content type' }));
        return;
      }

      const boundary = extractBoundary(contentType);
      if (!boundary) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid boundary' }));
        return;
      }

      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks);
          const boundaryStr = Buffer.from('--' + boundary);

          const parts = [];
          let start = 0;
          let idx;
          while ((idx = body.indexOf(boundaryStr, start)) !== -1) {
            parts.push(body.slice(start, idx));
            start = idx + boundaryStr.length;
          }

          let fileData = null;

          for (const part of parts) {
            if (part.length === 0) continue;
            const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
            if (headerEnd === -1) continue;

            const dataStart = headerEnd + 4;
            fileData = part.slice(dataStart);

            const trailingBoundary = Buffer.from('\r\n--');
            const trailingNewline = Buffer.from('\r\n');
            if (fileData.slice(-trailingBoundary.length).equals(trailingBoundary)) {
              fileData = fileData.slice(0, -trailingBoundary.length);
            }
            if (fileData.slice(-trailingNewline.length).equals(trailingNewline)) {
              fileData = fileData.slice(0, -trailingNewline.length);
            }
          }

          if (!fileData) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'No file data found' }));
            return;
          }

          // 直接覆盖原文件
          fs.writeFileSync(targetPath, fileData);
          console.log(`✅ 文件已替换：${tenant.id}/${targetFilename} (${fileData.length} bytes)`);

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            filename: targetFilename,
            url: BASE_URL ? `${BASE_URL}/${tenant.id}/pages/${targetFilename}` : `/${tenant.id}/pages/${targetFilename}`
          }));
        } catch (err) {
          console.error('❌ 替换文件错误:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '文件替换失败：' + err.message }));
        }
      });
      return;
    }

    // 6.6. API - 收藏切换（需要 API_KEY）
    if (url.pathname === '/api/favorites' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }

      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }

      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const filename = body.filename;
          if (!filename) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少 filename' }));
            return;
          }

          db.get('SELECT 1 FROM page_favorites WHERE tenant_id = ? AND filename = ?', [tenant.id, filename], (err, row) => {
            if (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
              return;
            }
            if (row) {
              // 取消收藏
              db.run('DELETE FROM page_favorites WHERE tenant_id = ? AND filename = ?', [tenant.id, filename], (err) => {
                if (err) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: err.message }));
                  return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, is_favorite: false }));
              });
            } else {
              // 添加收藏
              db.run('INSERT OR IGNORE INTO page_favorites (tenant_id, filename) VALUES (?, ?)', [tenant.id, filename], (err) => {
                if (err) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: err.message }));
                  return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, is_favorite: true }));
              });
            }
          });
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '请求解析失败' }));
        }
      });
      return;
    }

    // 6.6 API - 分类（POST 设置/清空）
    if (url.pathname === '/api/categories' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }

      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }

      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const filename = body.filename;
          const category = (body.category || '').trim();
          if (!filename) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少 filename' }));
            return;
          }

          // 空分类 = 删除记录（归为"+ 分类"组）
          if (!category) {
            db.run('DELETE FROM page_categories WHERE tenant_id = ? AND filename = ?', [tenant.id, filename], (err) => {
              if (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, category: null }));
            });
          } else {
            db.run('INSERT OR REPLACE INTO page_categories (tenant_id, filename, category, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)', [tenant.id, filename, category], (err) => {
              if (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, category: category }));
            });
          }
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '请求解析失败' }));
        }
      });
      return;
    }

    // 6.5 API - 主题偏好（GET 读取 / POST 保存）
    const ALLOWED_THEMES = ['classic', 'light', 'dark', 'arknights', 'endfield', 'genshin'];

    if (url.pathname === '/api/theme' && req.method === 'GET') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      db.get('SELECT theme FROM tenants WHERE tenant_id = ?', [tenant.id], (err, row) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const theme = row && row.theme ? row.theme : 'classic';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, theme }));
      });
      return;
    }

    if (url.pathname === '/api/theme' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const theme = body.theme;
          if (!theme || !ALLOWED_THEMES.includes(theme)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '无效的主题，允许: ' + ALLOWED_THEMES.join(', ') }));
            return;
          }
          db.run('UPDATE tenants SET theme = ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ?', [theme, tenant.id], function(err) {
            if (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, theme }));
          });
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '请求解析失败' }));
        }
      });
      return;
    }

    // 7. API - 文件列表（需要 API_KEY）
    if (url.pathname === '/api/list' && req.method === 'GET') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      if (!fs.existsSync(tenant.storage_path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, pages: [] }));
        return;
      }
      
      const files = fs.readdirSync(tenant.storage_path)
        .filter(f => /\.(html|htm)$/i.test(f))
        .map(f => {
          const stats = fs.statSync(path.join(tenant.storage_path, f));
          
          // 从数据库读取 display_name
          let displayName = null;
          return new Promise((resolve) => {
            db.get('SELECT display_name FROM page_display_names WHERE tenant_id = ? AND filename = ?', [tenant.id, f], (err, row) => {
              if (row) {
                displayName = row.display_name;
              }
              db.get('SELECT 1 FROM page_favorites WHERE tenant_id = ? AND filename = ?', [tenant.id, f], (err, favRow) => {
                db.get('SELECT category FROM page_categories WHERE tenant_id = ? AND filename = ?', [tenant.id, f], (err, catRow) => {
                  resolve({
                    filename: f,
                    display_name: displayName,
                    url: BASE_URL ? `${BASE_URL}/${tenant.id}/pages/${f}` : `/${tenant.id}/pages/${f}`,
                    size: stats.size,
                    createdAt: stats.birthtime,
                    is_favorite: !!favRow,
                    category: catRow ? catRow.category : null
                  });
                });
              });
            });
          });
        });
      
      Promise.all(files).then(pages => {
        pages.sort((a, b) => {
          if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1;
          return new Date(b.createdAt) - new Date(a.createdAt);
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, pages: pages }));
      }).catch(err => {
        console.error('❌ 读取文件列表失败:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }
    
    // 8. API - 文件下载（需要 API_KEY）
    if (url.pathname === '/api/download' && req.method === 'GET') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      const filename = url.searchParams.get('filename');
      if (!filename) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 filename 参数' }));
        return;
      }
      
      const filePath = resolveStorageFile(tenant.storage_path, filename);
      
      if (!filePath || !fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'File not found' }));
        return;
      }
      
      const fileData = fs.readFileSync(filePath);
      const downloadName = filename.replace(/^\d+-upload-/, '').replace(/^\d+-/, '');
      
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(downloadName)}"`,
        'Content-Length': fileData.length
      });
      res.end(fileData);
      return;
    }
    
    // 9. API - 文件重命名（需要 API_KEY）
    if (url.pathname === '/api/rename' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString();
          const { old_filename, new_filename } = JSON.parse(body);
          
          if (!old_filename || !new_filename) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少 old_filename 或 new_filename' }));
            return;
          }
          
          // 文件名格式校验
          const filenameValid = /^[a-zA-Z0-9_\u4e00-\u9fa5\s-()（）]+\.(html|htm)$/i.test(new_filename);
          if (!filenameValid) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '新文件名无效，必须以 .html 或 .htm 结尾' }));
            return;
          }
          
          const oldPath = resolveStorageFile(tenant.storage_path, old_filename);
          const newPath = resolveStorageFile(tenant.storage_path, new_filename);
          
          if (!oldPath || !fs.existsSync(oldPath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '原文件不存在' }));
            return;
          }
          
          if (newPath && fs.existsSync(newPath)) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '目标文件名已存在' }));
            return;
          }
          
          fs.renameSync(oldPath, newPath);
          console.log(`✅ 文件重命名成功：${tenant.id}/${old_filename} -> ${new_filename}`);
          
          // 同步更新数据库中的 filename
          db.run('UPDATE page_display_names SET filename = ?, display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND filename = ?',
            [new_filename, '', tenant.id, old_filename], function(err) {
              if (err) {
                console.error('❌ 数据库更新文件名失败:', err.message);
              } else {
                console.log(`✅ 数据库文件名已更新：${old_filename} -> ${new_filename}`);
              }
            });
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, old_filename, new_filename }));
        } catch (err) {
          console.error('❌ 重命名错误:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    
    // 9.5 API - 更新显示名称（需要 API_KEY）
    if (url.pathname === '/api/rename-display' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString();
          const { filename, display_name } = JSON.parse(body);
          
          if (!filename || !display_name) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少 filename 或 display_name' }));
            return;
          }
          
          // 检查文件是否存在（resolveStorageFile 防穿越）
          const filePath = resolveStorageFile(tenant.storage_path, filename);
          if (!filePath || !fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '文件不存在' }));
            return;
          }
          
          // 更新或插入数据库记录
          db.run('INSERT OR REPLACE INTO page_display_names (tenant_id, filename, display_name, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)', [tenant.id, filename, display_name], function(err) {
            if (err) {
              console.error('❌ 数据库更新失败:', err.message);
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
              return;
            }
            
            console.log(`✅ 显示名称已更新：${tenant.id}/${filename} -> ${display_name}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, filename, display_name }));
          });
        } catch (err) {
          console.error('❌ 更新显示名称错误:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    
    // 10. API - 文件删除（需要 API_KEY）
    if (url.pathname === '/api/delete' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }
      
      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }
      
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString();
          const { filename } = JSON.parse(body);
          
          const filePath = resolveStorageFile(tenant.storage_path, filename);
          
          if (!filePath || !fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'File not found' }));
            return;
          }
          
          fs.unlinkSync(filePath);
          console.log(`✅ 文件删除成功：${tenant.id}/${filename}`);
          
          // 同步删除数据库记录
          db.run('DELETE FROM page_display_names WHERE tenant_id = ? AND filename = ?', [tenant.id, filename], function(err) {
            if (err) {
              console.error('❌ 数据库删除记录失败:', err.message);
            } else {
              console.log(`✅ 数据库记录已删除：${filename}`);
            }
          });
          
          // 级联清除下游共享记录（来源=当前租户，被删文件；失败仅记日志不阻断响应）
          db.run('DELETE FROM page_shares WHERE source_tenant_id = ? AND filename = ?', [tenant.id, filename], function(err) {
            if (err) {
              console.error('❌ 清除下游共享记录失败:', err.message);
            }
          });
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (err) {
          console.error('❌ 删除错误:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    
    // 11. API - 共享列表（需要 API_KEY）
    if (url.pathname === '/api/shared' && req.method === 'GET') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }

      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }

      db.all('SELECT source_tenant_id, filename, created_at FROM page_shares WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC', [tenant.id], async (err, rows) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }

        try {
          const shares = [];
          for (const row of (rows || [])) {
            const src = await getSourceTenantInfo(row.source_tenant_id);
            let sourceName = null;
            let sourceExists = false;
            if (src) {
              sourceName = src.name;
              const srcFilePath = resolveStorageFile(src.storage_path, row.filename);
              sourceExists = !!srcFilePath && fs.existsSync(srcFilePath);
            }
            const dnRow = await new Promise((resolve) => {
              db.get('SELECT display_name FROM page_display_names WHERE tenant_id = ? AND filename = ?', [row.source_tenant_id, row.filename], (e2, r2) => resolve(r2 || null));
            });
            shares.push({
              source_tenant_id: row.source_tenant_id,
              filename: row.filename,
              display_name: dnRow ? dnRow.display_name : null,
              source_name: sourceName,
              source_exists: sourceExists,
              created_at: row.created_at
            });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, shares: shares }));
        } catch (e2) {
          console.error('❌ 读取共享列表失败:', e2);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e2.message }));
        }
      });
      return;
    }

    // 12. API - 保存副本（需要 API_KEY）
    if (url.pathname === '/api/shared/copy' && req.method === 'POST') {
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '缺少 API_KEY' }));
        return;
      }

      const tenant = await getTenantByApiKey(apiKey);
      if (!tenant) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无效的 API_KEY' }));
        return;
      }

      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const { source_tenant_id, filename } = body;
          if (!source_tenant_id || !filename) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少 source_tenant_id 或 filename' }));
            return;
          }

          // 文件名格式校验（与上传校验一致，防路径穿越）
          if (!/^[a-zA-Z0-9_\u4e00-\u9fa5\s-()（）]+\.(html|htm)$/i.test(filename)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '文件名无效' }));
            return;
          }

          getSourceTenantInfo(source_tenant_id).then((src) => {
            if (!src) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: '来源租户不存在' }));
              return;
            }

            const srcPath = resolveStorageFile(src.storage_path, filename);
            if (!srcPath || !fs.existsSync(srcPath)) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: '来源文件不存在' }));
              return;
            }

            const content = fs.readFileSync(srcPath);

            // 副本命名：{Date.now()}-{原filename}，极端冲突（同毫秒同名）追加随机后缀
            let newFilename = `${Date.now()}-${filename}`;
            let newPath = path.join(tenant.storage_path, newFilename);
            if (fs.existsSync(newPath)) {
              newFilename = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${filename}`;
              newPath = path.join(tenant.storage_path, newFilename);
            }

            // 确保接收方存储目录存在
            if (!fs.existsSync(tenant.storage_path)) {
              fs.mkdirSync(tenant.storage_path, { recursive: true });
            }

            fs.writeFileSync(newPath, content);

            // 建立副本元数据：显示名优先来源显示名，否则取原文件名去时间戳前缀
            db.get('SELECT display_name FROM page_display_names WHERE tenant_id = ? AND filename = ?', [source_tenant_id, filename], (e2, dnRow) => {
              const displayName = (dnRow && dnRow.display_name) ? dnRow.display_name : filename.replace(/^\d+-/, '');
              db.run('INSERT OR REPLACE INTO page_display_names (tenant_id, filename, display_name, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)', [tenant.id, newFilename, displayName], (e3) => {
                if (e3) {
                  console.error('❌ 副本元数据写入失败:', e3.message);
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: e3.message }));
                  return;
                }
                console.log(`✅ 保存副本成功：${source_tenant_id}/${filename} -> ${tenant.id}/${newFilename}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: true,
                  filename: newFilename,
                  url: BASE_URL ? `${BASE_URL}/${tenant.id}/pages/${newFilename}` : `/${tenant.id}/pages/${newFilename}`
                }));
              });
            });
          }).catch((e2) => {
            console.error('❌ 保存副本失败:', e2);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e2.message }));
          });
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '请求解析失败' }));
        }
      });
      return;
    }
    
    // 9. 页面管理界面（JWT 验证）
    if (url.pathname === '/pages.html') {
      const jwtToken = cookies.jwt_token;
      if (!jwtToken) {
        res.writeHead(302, { 'Location': '/?redirect=/pages.html' });
        res.end();
        return;
      }
      
      const payload = verifyJWT(jwtToken);
      if (!payload) {
        res.writeHead(302, { 'Location': '/?redirect=/pages.html' });
        res.end();
        return;
      }
      
      const html = readHtml('pages.html');
      if (html) {
        // 注入租户信息
        const modifiedHtml = html.replace(
          '</head>',
          `<script>window.CURRENT_TENANT = ${JSON.stringify({id: payload.tenant_id, isAdmin: true})};</script></head>`
        );
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(modifiedHtml);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 Not Found</h1>');
      }
      return;
    }
    
    // 9.5 主题样式文件（无需登录，仅允许 .css）
    if (url.pathname.match(/^\/themes\/[a-zA-Z0-9_-]+\.css$/)) {
      const cssPath = path.join(__dirname, '..', 'web', url.pathname);
      // 防穿越
      const real = path.resolve(cssPath);
      const allowRoot = path.resolve(path.join(__dirname, '..', 'web', 'themes'));
      if (!real.startsWith(allowRoot) || !fs.existsSync(real)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Theme not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      res.end(fs.readFileSync(real));
      return;
    }

    // 10. 租户页面文件（JWT 验证）
    if (url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/pages\//)) {
      const match = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/pages\/(.+)$/);
      if (!match) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }
      
      const tenantId = match[1];
      const filename = decodeURIComponent(match[2]);
      const currentPath = url.pathname;
      
      // 检查 JWT 登录状态
      const jwtToken = cookies.jwt_token;
      if (!jwtToken) {
        res.writeHead(302, { 'Location': '/?redirect=' + encodeURIComponent(currentPath) });
        res.end();
        return;
      }
      
      const payload = verifyJWT(jwtToken);
      if (!payload) {
        res.writeHead(302, { 'Location': '/?redirect=' + encodeURIComponent(currentPath) });
        res.end();
        return;
      }
      
      const tenant = await getTenantByOpenId(tenantId);
      if (!tenant) {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 租户不存在</h1>');
        return;
      }
      
      const filePath = resolveStorageFile(tenant.storage_path, filename);
      
      if (!filePath || !fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<h1>404 文件不存在</h1>');
        return;
      }
      
      // 访问他人租户页面时自动记录共享关系（幂等：同一接收方+来源+文件名只记一条）
      if (payload.tenant_id !== tenantId) {
        db.run('INSERT OR IGNORE INTO page_shares (owner_id, source_tenant_id, filename) VALUES (?, ?, ?)', [payload.tenant_id, tenantId, filename], function(err) {
          if (err) {
            console.error('❌ 记录共享关系失败:', err.message);
          }
        });
      }
      
      // 根据文件扩展名设置 Content-Type
      const ext = path.extname(filename).toLowerCase();
      let contentType = 'text/html; charset=utf-8';
      if (ext === '.png') contentType = 'image/png';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.gif') contentType = 'image/gif';
      else if (ext === '.webp') contentType = 'image/webp';
      else if (ext === '.svg') contentType = 'image/svg+xml';
      else if (ext === '.css') contentType = 'text/css';
      else if (ext === '.js') contentType = 'application/javascript';
      
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
      return;
    }
    
    // 默认 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    
  } catch (error) {
    console.error('❌ 请求处理失败:', error);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: error.message }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('✅ 服务已启动');
  console.log(`📱 本地访问地址：http://localhost:${PORT}`);
  if (PUBLIC_DOMAIN) {
    console.log(`🌐 公网访问地址：https://${PUBLIC_DOMAIN}`);
  }
});

// 全局异常处理 - 防止进程意外退出
process.on('uncaughtException', (err) => {
  console.error('💥 [Uncaught Exception]', new Date().toISOString());
  console.error(err);
  // 不退出进程，继续服务
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('🔥 [Unhandled Rejection]', new Date().toISOString());
  console.error('Promise:', promise);
  console.error('Reason:', reason);
  // 不退出进程，继续服务
});

process.on('SIGINT', () => {
  console.log('\n✅ 服务已停止 (SIGINT)');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n✅ 服务已停止 (SIGTERM)');
  process.exit(0);
});
