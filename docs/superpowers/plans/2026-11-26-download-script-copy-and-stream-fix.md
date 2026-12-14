# 大文件下载改复制命令 + 代理流崩溃修复 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ≤50MB 文件保持浏览器直连下载；>50MB 文件与文件夹的下载入口改为复制 `obsutil cp` 命令；同时修复 `/api/download` 与 trajectory 代理流的进程崩溃 bug，并给服务端加同阈值硬上限。

**Architecture:** 新建 `src/stream.mjs` 提供 `pipeBodyToResponse()`（pipeline + 就地消化错误），替换 `server.mjs` 两处裸 `.pipe(res)`；`/api/download` 加 413 大小门槛；前端 `public/app.js` 抽 `buildObsutilCommand()` / `downloadOrCopyCommand()` 统一三处下载入口并为文件夹行新增按钮。

**Tech Stack:** Node 20+ 原生 http/stream（无新依赖）、node:test、原生 JS 前端（无构建步骤）

**Spec:** `docs/superpowers/specs/2026-11-26-download-script-copy-and-stream-fix-design.md`

## Global Constraints

- 不新增任何 npm 依赖；Node >= 20（`package.json` engines）
- 前端是原生 JS，无测试设施：前端改动用 `node --check` + 真实服务器手工验证
- 阈值 50 MiB = `52_428_800` 字节；服务端环境变量 `OBS_DOWNLOAD_MAX_BYTES`（clamp：min 1 MiB，max 1 TiB，默认 50 MiB）
- 命令格式（spec 已定）：注释行 + `obsutil cp '<obs路径>' './<原名>'`，文件夹追加 ` -r -f`；obs 路径为文件夹时去掉结尾 `/`
- 提交信息用仓库现有 conventional 风格（`feat:` / `fix:`），结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- 在分支 `feat/download-script-copy` 上工作（Task 1 第一步创建）

## Review Focus

按可能性排序，每个都标了钉住它的测试：

1. **文件名含单引号/空格** → 命令里的路径必须转义单引号（`'` → `'\''`），否则复制出去的命令直接语法错误。Task 4 `buildObsutilCommand` 的转义逻辑 + 手工验证步骤。
2. **sizeBytes 未知（null）的文件** → 前端回退为直连下载（由服务端 413 兜底）；服务端 `?? 0` 放行。Task 3 判定行 + Task 4 判定行。
3. **客户端在 pipe 建立前就已断开**（res 已 destroyed）→ helper 必须取消 body 且不写已销毁的 res。Task 1 测试 5。
4. **上游中途报错/超时中断**（600s / 120s 定时器、OBS 掐断）→ handler 早已 return，任何错误都不得逃逸出 helper。Task 1 测试 3、4。
5. **文件夹 obs 路径以 `/` 结尾**（列表数据如此）→ 命令源路径必须去掉结尾 `/`，否则 `obsutil cp -r` 语义变化（拷内容而非整个文件夹）。Task 4 手工验证剪贴板内容。

## 与 spec 的两处已定偏差（实现层面，观测行为不变）

- spec 写的「客户端断开 → AbortController 联动 abort」：改为依赖 `pipeline()` 失败时自动销毁源流（`Readable.fromWeb` 适配器的 destroy 会触发 web stream cancel → undici 中止上游连接）。观测契约相同（无僵尸连接、无崩溃），机器更少。Task 1 测试 2 钉住「源流确实被销毁」。
- spec 写的「上游错误时若响应头未发则回 502」：两个调用点都是在 `writeHead` 之后才调 helper，该分支不会出现；helper 契约定为「永不抛出，上游错误时 destroy res」。

---

### Task 1: `src/stream.mjs` 的 `pipeBodyToResponse` + 单元测试

**Files:**
- Create: `src/stream.mjs`
- Create: `test/stream.test.mjs`
- Modify: 无（本任务只加新文件）

**Interfaces:**
- Produces: `pipeBodyToResponse(res: http.ServerResponse, webBody: web ReadableStream | null) -> Promise<void>`；永不 reject；客户端断开时取消源流；上游错误时 destroy res；`webBody` 为 null 时 `res.end()`。

- [ ] **Step 0: 建分支**

```bash
git checkout -b feat/download-script-copy
```

- [ ] **Step 1: 写失败测试 `test/stream.test.mjs`**

测试骨架（真实 http server + 真实 ServerResponse，不用 mock）：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeBodyToResponse } from '../src/stream.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function httpGet(server) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path: '/' }, resolve);
    req.on('error', reject);
  });
}

async function waitFor(predicate, ms = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function endlessSource() {
  // 持续推数据的源流，模拟大文件下载
  return new Readable({
    read() { this.push(Buffer.alloc(64 * 1024)); },
  });
}
```

用例（每个一个 `test()`）：

1. `streams body fully and ends response` — 源 `Readable.from(['hello', ' ', 'world'])` 经 `Readable.toWeb()` 传入；handler `await pipeBodyToResponse(res, body)` 后结束；客户端收到的全部数据 === `'hello world'`。
2. `cleans up source when client aborts mid-stream` — 源为 `endlessSource()`，监听 `close` 事件置 `closed = true`；客户端收到首个 `data` 后 `req.destroy()`；`await waitFor(() => handlerDone && closed)`，并断言 `source.destroyed === true`。`handlerDone` 在 handler `await pipeBodyToResponse(...)` 之后置 true。
3. `swallows upstream errors without throwing` — 源 `endlessSource()`，50ms 后 `source.destroy(new Error('boom'))`；handler `await pipeBodyToResponse(...)` 必须正常完成（`handlerDone === true`）；客户端请求以错误收场（不完整响应）。
4. `swallows abort-class upstream errors` — 同用例 3，但 `source.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))`；断言同 3。
5. `cancels body when response already destroyed` — handler 先 `res.destroy()` 再 `await pipeBodyToResponse(res, Readable.toWeb(endlessSource()))`；断言源流 `destroyed === true`（`waitFor` 内）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/stream.test.mjs`
Expected: FAIL（`Cannot find module '../src/stream.mjs'`）

- [ ] **Step 3: 实现 `src/stream.mjs`**

```js
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * 把 fetch 返回的 web ReadableStream 用 pipeline 推给响应。
 * HTTP handler 通常在 pipe 建立后就已经 return，这里的任何错误都不允许抛出：
 * - 客户端中途断开：pipeline 以 ERR_STREAM_PREMATURE_CLOSE 收场并销毁源流，
 *   fromWeb 适配器的销毁会 cancel web stream，undici 随之中止上游连接（不留僵尸连接）。
 * - 上游中途出错（含 fetch 超时的 AbortError）：销毁响应，就地消化，进程不倒。
 */
export async function pipeBodyToResponse(res, webBody) {
  if (!webBody) {
    res.end();
    return;
  }
  if (res.destroyed) {
    await webBody.cancel().catch(() => {});
    return;
  }
  try {
    await pipeline(Readable.fromWeb(webBody), res);
  } catch (error) {
    if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || res.destroyed || res.writableEnded) return;
    res.destroy();
  }
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/stream.test.mjs`
Expected: 5 个用例全部 PASS，无 unhandled rejection 警告

- [ ] **Step 5: 提交**

```bash
git add src/stream.mjs test/stream.test.mjs
git commit -m "fix: add safe stream pipe helper for proxied fetch bodies

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: server.mjs 两处调用点接入 helper

**Files:**
- Modify: `server.mjs`（import 区、trajectory 站点 ~597-603、download 站点 ~1257-1262）

**Interfaces:**
- Consumes: Task 1 的 `pipeBodyToResponse(res, webBody)`
- Produces: 两处代理流不再抛未处理异常；客户端断开后上游连接被取消

- [ ] **Step 1: 加 import**

在 `server.mjs` 现有 `./src/...` import 附近加：

```js
import { pipeBodyToResponse } from './src/stream.mjs';
```

- [ ] **Step 2: 替换 trajectory 站点（~597-603）**

现状：

```js
  res.writeHead(upstream.status === 206 ? 206 : 200, headers);
  if (req.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  Readable.fromWeb(upstream.body).pipe(res);
```

改为（HEAD 保留 cancel 语义；空 body 交给 helper 的 `!webBody` 分支）：

```js
  res.writeHead(upstream.status === 206 ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  await pipeBodyToResponse(res, upstream.body);
```

- [ ] **Step 3: 替换 download 站点（~1257-1262）**

现状：

```js
      res.writeHead(200, headers);
      if (!upstream.body) {
        res.end();
        return;
      }
      Readable.fromWeb(upstream.body).pipe(res);
      return;
```

改为：

```js
      res.writeHead(200, headers);
      await pipeBodyToResponse(res, upstream.body);
      return;
```

- [ ] **Step 4: 清理与静态检查**

Run: `grep -n "Readable" server.mjs`
Expected: 若 `Readable` 已无使用处，从 import 中移除（`createReadStream().pipe(res)` 在 `serveStatic` 用的是 fs 流，不需要 `Readable` 标识符）。再跑 `node --check server.mjs`。

注意：`server.mjs:500` 的 `createReadStream(fullPath).pipe(res)`（本地静态文件）**不改**——它没有上游网络连接，不在本 spec 范围。

- [ ] **Step 5: 跑全量测试确认无回归**

Run: `npm test`
Expected: 全部 PASS（含 Task 1 新增用例）

- [ ] **Step 6: 真实服务器冒烟**

重启后台服务器（kill 旧进程后 `npm start`），然后：

```bash
curl -s -b /tmp/obs-cookies.txt "http://127.0.0.1:4318/api/download?path=obs%3A%2F%2Fs3-asset-b-hd-cce-aifm-nlp-exp%2Fserper_all_skills.zip" -o /tmp/obs-dl-repro/dl.bin -w "%{http_code} %{size_download}\n"
```

Expected: `200 858029`（字节数与列表一致）。服务器日志无 `Unhandled error`。

- [ ] **Step 7: 提交**

```bash
git add server.mjs
git commit -m "fix: route proxied OBS streams through safe pipeline helper

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: `/api/download` 50MB 服务端硬上限

**Files:**
- Modify: `server.mjs`（常量区 ~44-47、download handler ~1229-1233）
- Modify: `.env.example`（"# Optional limits." 块末尾）
- Modify: `README.md`（~90-99 的 env 代码块 + ~110-122 的环境变量表）

**Interfaces:**
- Consumes: 无
- Produces: `DOWNLOAD_MAX_BYTES`（模块常量）；`/api/download` 对超过阈值的对象返回 413 + JSON `{"error": "..."}`（`fail()` 的既有格式）

- [ ] **Step 1: 加常量**

在 `BATCH_CONCURRENCY`（`server.mjs:45`）之后加：

```js
const DOWNLOAD_MAX_BYTES = clampNumber(
  process.env.OBS_DOWNLOAD_MAX_BYTES,
  1_048_576,
  1_099_511_627_776,
  52_428_800,
);
```

- [ ] **Step 2: 加 413 门槛**

在 download handler 的文件夹检查（`if (stat.type === 'folder') {...}`）之后、`obs.downloadUrl` 之前加：

```js
      if ((stat.sizeBytes ?? 0) > DOWNLOAD_MAX_BYTES) {
        const limitMb = Math.round(DOWNLOAD_MAX_BYTES / 1024 / 1024);
        fail(
          res,
          413,
          `对象大小 ${stat.sizeLabel ?? `${stat.sizeBytes}B`} 超过 ${limitMb} MB 代理下载上限，请在页面复制 obsutil 下载命令，或调大 OBS_DOWNLOAD_MAX_BYTES`,
        );
        return;
      }
```

- [ ] **Step 3: 文档同步**

`.env.example` 的 `# Optional limits.` 块末尾加一行：

```
# OBS_DOWNLOAD_MAX_BYTES=52428800
```

`README.md` 同样的 env 代码块加同一行；环境变量表加一行：

```markdown
| `OBS_DOWNLOAD_MAX_BYTES` | `/api/download` 代理下载的对象大小上限（字节），超过返回 413，页面会引导改用复制 obsutil 命令 | `52428800`（50 MB） |
```

- [ ] **Step 4: 静态检查 + 全量测试**

Run: `node --check server.mjs && npm test`
Expected: 全部 PASS

- [ ] **Step 5: 真实服务器验证**

重启服务器后（`.env` 无需改动）：

```bash
curl -s -b /tmp/obs-cookies.txt "http://127.0.0.1:4318/api/download?path=obs%3A%2F%2Fs3-asset-b-hd-cce-aifm-nlp-exp%2Fppt-sample5-20261114-evalhub.zip"
```

Expected: 413 JSON，error 文案含「84.0 MB」（或相近）与「OBS_DOWNLOAD_MAX_BYTES」。再跑一次 Task 2 Step 6 的小文件下载确认仍 200。

- [ ] **Step 6: 提交**

```bash
git add server.mjs .env.example README.md
git commit -m "feat: cap proxied downloads at 50MB by default (OBS_DOWNLOAD_MAX_BYTES)

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 前端下载入口切换 + 文件夹下载按钮

**Files:**
- Modify: `public/app.js`（常量区、`renderInspector` ~3232、`closeInspector` ~3212、行按钮 ~2796-2806、action 分发 ~4059、preview-notice 分发 ~3941、`downloadButton` 点击 ~3908、新增 `buildObsutilCommand` / `downloadOrCopyCommand` 放在 `downloadEntry`（~3738）旁边）

**Interfaces:**
- Consumes: 现有 `copyText(text, successMessage)`、`downloadEntry(entry)`、`svg(name)`、`actionButton(action, label, iconName)`；服务端 413（仅作兜底，不依赖其文案）
- Produces: `DOWNLOAD_LIMIT_BYTES`（常量 `50 * 1024 * 1024`）、`buildObsutilCommand(entry) -> string`、`downloadOrCopyCommand(entry) -> void`

- [ ] **Step 1: 新增常量与两个函数（`downloadEntry` 之后）**

```js
const DOWNLOAD_LIMIT_BYTES = 50 * 1024 * 1024;

/** 生成用户在自己机器上执行的 obsutil 下载命令。 */
function buildObsutilCommand(entry) {
  const name = entry.name || entry.path.split('/').filter(Boolean).pop() || 'download';
  const source = entry.type === 'folder' ? entry.path.replace(/\/+$/, '') : entry.path;
  const flags = entry.type === 'folder' ? ' -r -f' : '';
  const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
  return [
    '# 从 OBS Explorer 复制；执行前需已配置 obsutil（obsutil config）',
    `obsutil cp ${quote(source)} ${quote(`./${name}`)}${flags}`,
  ].join('\n');
}

/** ≤50MB 文件走浏览器直连下载；大文件与文件夹改为复制 obsutil 命令。 */
function downloadOrCopyCommand(entry) {
  if (!entry) return;
  const oversized = entry.type !== 'folder'
    && entry.sizeBytes != null
    && entry.sizeBytes > DOWNLOAD_LIMIT_BYTES;
  if (entry.type === 'folder' || oversized) {
    copyText(buildObsutilCommand(entry), '下载命令已复制，粘贴到终端执行');
  } else {
    downloadEntry(entry);
  }
}
```

- [ ] **Step 2: 行按钮判定（~2801-2806）**

文件行分支里，`download` 按钮的 label 按大小切换：

```js
  } else {
    const needsScript = (entry.sizeBytes ?? 0) > DOWNLOAD_LIMIT_BYTES;
    actions.append(actionButton('preview', '预览对象', 'eye'));
    actions.append(actionButton('copy', '复制对象路径', 'copy'));
    actions.append(actionButton('download', needsScript ? '复制下载命令' : '下载对象', 'download'));
    actions.append(actionButton('delete', '删除对象', 'trash'));
  }
```

文件夹行分支（~2796-2800）在 `trajectory` 按钮之后、`open` 之前插入：

```js
    actions.append(actionButton('download', '复制下载命令', 'download'));
```

- [ ] **Step 3: 行动作分发（~4059）**

```js
  else if (action === 'download') downloadOrCopyCommand(entry);
```

（去掉原来的 `entry.type === 'file'` 限制，文件夹由 `downloadOrCopyCommand` 内部处理）

- [ ] **Step 4: 详情面板主按钮（`renderInspector` ~3232、`closeInspector` ~3212）**

`renderInspector` 中把现在的 `dom.downloadButton.href = ...` 两行替换为：

```js
  const oversized = (stat?.sizeBytes ?? entry.sizeBytes ?? 0) > DOWNLOAD_LIMIT_BYTES;
  if (oversized) {
    dom.downloadButton.dataset.mode = 'script';
    dom.downloadButton.removeAttribute('href');
    dom.downloadButton.innerHTML = `${svg('copy')}复制下载命令`;
  } else {
    dom.downloadButton.dataset.mode = 'direct';
    dom.downloadButton.href = `/api/download?path=${encodeURIComponent(entry.path)}`;
    dom.downloadButton.innerHTML = `${svg('download')}下载对象`;
  }
  dom.downloadButton.removeAttribute('aria-disabled');
```

`closeInspector` 的 `dom.downloadButton.href = '#';` 替换为：

```js
  dom.downloadButton.dataset.mode = 'direct';
  dom.downloadButton.removeAttribute('href');
  dom.downloadButton.innerHTML = `${svg('download')}下载对象`;
```

- [ ] **Step 5: 主按钮点击处理（~3908）**

```js
  dom.downloadButton.addEventListener('click', (event) => {
    if (!state.inspector.entry) {
      event.preventDefault();
      return;
    }
    if (dom.downloadButton.dataset.mode === 'script') {
      event.preventDefault();
      copyText(buildObsutilCommand(state.inspector.entry), '下载命令已复制，粘贴到终端执行');
      return;
    }
    showToast('正在准备下载对象…');
  });
```

- [ ] **Step 6: 预览兜底按钮分发（~3941）**

```js
    if (action?.dataset.action === 'download' && state.inspector.entry) {
      downloadOrCopyCommand(state.inspector.entry);
    }
```

- [ ] **Step 7: 静态检查 + 真实服务器手工验证**

Run: `node --check public/app.js`

重启服务器后浏览器打开 <http://127.0.0.1:4318>（`?token=<OBS_AUTH_TOKEN>` 登录），逐项核对：

1. 小文件（如 `serper_all_skills.zip`，0.8MB）行按钮 → 浏览器直连下载开始
2. 大文件（`ppt-sample5-20261114-evalhub.zip`，84MB）行按钮 → toast「下载命令已复制」，剪贴板为两行：注释 + `obsutil cp 'obs://s3-asset-b-hd-cce-aifm-nlp-exp/ppt-sample5-20261114-evalhub.zip' './ppt-sample5-20261114-evalhub.zip'`
3. 任意文件夹行按钮「复制下载命令」→ 剪贴板命令以 ` -r -f` 结尾且源路径无结尾 `/`
4. 大文件详情面板主按钮显示「复制下载命令」，点击复制；小文件显示「下载对象」，点击直连下载
5. 直接访问 `/api/download?path=<大文件>` → 413 提示文案（服务端兜底生效）

- [ ] **Step 8: 提交**

```bash
git add public/app.js
git commit -m "feat: copy obsutil download command for large files and folders

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 全量回归验证

**Files:** 无新改动（只验证 + 可能的微调）

- [ ] **Step 1: 全量测试**

Run: `npm test`
Expected: 全部 PASS

- [ ] **Step 2: 崩溃回归检查（真实服务器）**

重启服务器；连续 5 次 `timeout 1.5 curl -s -b /tmp/obs-cookies.txt -o /dev/null "<…>/api/download?path=…serper_all_skills.zip"`（模拟点下载后取消），然后确认：进程仍存活（`pgrep -f "node server.mjs"`）、服务器日志无 `Unhandled error`、随后一次正常请求返回 200。

（注：老 bug 的完整引爆需要 >10 分钟的传输，单测已覆盖流语义；这里验证的是常用路径无回归。）

- [ ] **Step 3: 向用户汇报手工验证清单结果**

Task 4 Step 7 的浏览器五项如由用户执行，收集结果；任何一项不符回到对应任务修复。
