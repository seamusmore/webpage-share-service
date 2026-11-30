# 需求 #184 — 修复上传报错吞没 + 放行括号文件名

## 问题定性

主人 13860（带截图）反馈：上传带括号文件名（如 `xxx(1).html`）时前端提示「上传失败：服务暂时不可用」，真实原因是后端 400 拒绝、响应体含明确错误「文件名无效：xxx」。

两层根因（已核实）：
1. **后端文件名校验白名单正则不含括号**：`^[a-zA-Z0-9_\u4e00-\u9fa5\s-]+\.(html|htm)$`，三处同款——上传 `auth-server.js:621`、重命名 `:1107`、保存副本 `/api/shared/copy :1360`。括号属常见命名，应放行。
2. **前端错误分流吞掉具体报错**：`web/pages.html:1060`（需求 #166 提交 f93d57c 引入）用 `!res.ok || !ct.includes('application/json')` 兜底为「服务暂时不可用」。后端 400 响应是 `application/json` 且含 `error`，但 `!res.ok` 为 true，被错误兜底，未解析 JSON 中的具体 error。

## 改动范围

### 1. 后端：三处文件名校验正则放行括号

三处统一改为：

```
/^[a-zA-Z0-9_\u4e00-\u9fa5\s-()（）]+\.(html|htm)$/i
```

即白名单新增半角 `()` 与全角 `（）`，其余字符不变。

| 位置 | 现状 | 改后 |
|---|---|---|
| 上传 auth-server.js:621 | `filenameValid` 正则 | 加 `()（）` |
| 重命名 auth-server.js:1107 | `filenameValid` 正则 | 加 `()（）` |
| 保存副本 auth-server.js:1360 | 内联正则 | 加 `()（）` |

括号放行安全性依据：存储文件名带 `Date.now()` 时间戳前缀（safeFilename），括号不参与路径拼接，无路径穿越风险（上传/重命名/保存副本均走 resolveStorageFile 或时间戳前缀，已由 #161 加固）。

### 2. 前端：上传响应按 content-type 分流

`web/pages.html` 上传 fetch 响应处理（约 1059–1074 行）改为按 `content-type` 分流，不再用 `!res.ok` 作为「不解析 JSON」条件：

```js
const ct = res.headers.get('content-type') || '';
if (ct.includes('application/json')) {
  // JSON 响应（含 400/403 等非 2xx JSON 错误），解析展示具体 error
  const data = await res.json();   // 解析失败由外层 catch 兜底
  if (res.ok && data.success) {
    showToast('上传成功：' + file.name);
    loadPages();
  } else {
    showToast('上传失败：' + (data.error || '上传失败'), 'error');
  }
} else {
  // 非 JSON（网关错误页/服务崩溃）
  if (res.status === 413) {
    showToast('上传失败：文件超过大小限制', 'error');
  } else {
    showToast('上传失败：服务暂时不可用，请稍后重试', 'error');
  }
}
```

要点：
- 用 if/else 分支（不用提前 return），保证 `e.target.value = ''`（listener 末尾 1078 行）无条件执行，失败路径文件选择框仍重置（沿用 #166 已确立的约束）。
- 413 特判保留在非 JSON 分支（网关 413 是 HTML 错误页）；后端 413 JSON（若未来有）走 JSON 分支展示 data.error。
- res.json() 解析失败（content-type 声称 JSON 但 body 非法）由外层 try/catch 兜底，展示 err.message，不阻断。

## 排查结论

其余前端接口（list/shared/rename/delete 等）已正确走 `data.error`（#166 只改了上传一处），本次不动。后端重命名、保存副本的错误响应同样含具体 error（1109/1362 行），本次正则放行后其行为随之正确。

## 验收依据

1. 半角/全角括号文件名上传成功入库（如 `xxx(1).html`、`yyy（2）.html`）。
2. 上传非法文件名（如含 `%`）时前端展示后端具体错误「文件名无效：xxx」，不再出现「服务暂时不可用」。
3. 重命名与保存副本同样放行括号文件名。
4. 非 JSON 响应（网关错误页/服务崩溃）仍提示「服务暂时不可用」；413 仍提示「文件超过大小限制」。
5. 既有上传/重命名/保存副本正常行为回归，test_shared.js 31 项 + test_traversal.js 16 项全绿。
