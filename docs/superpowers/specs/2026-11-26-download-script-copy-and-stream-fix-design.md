# 设计：大文件下载改为复制 obsutil 命令 + 修复代理流崩溃

日期：2026-11-26
状态：待批准

## 意图与背景

`/api/download` 是服务器代理流：服务器从 OBS 拉流转发给浏览器。两个问题：

1. **崩溃 bug（已实证）**：`server.mjs:1262` 和 `server.mjs:603` 用裸 `Readable.fromWeb(upstream.body).pipe(res)`，无错误处理。传输超过 fetch 的超时（下载 600s / trajectory 120s）或客户端中途断开后，AbortError 在 handler 返回后发出，无人监听 → uncaught exception → 整个进程退出（已在真实服务器复现，exit 1）。
2. **带宽/稳定性**：大文件经服务器中转会长时间占用本机带宽并累积僵尸上游连接。

方案：≤50MB 的文件保持浏览器直连下载；>50MB 的文件与文件夹，下载入口改为「复制 obsutil 下载命令到剪贴板」，由用户在自己的机器上直接从 OBS 下载，绕过本服务。

## 目标

- >50MB 文件与所有文件夹：点击下载入口即复制 `obsutil cp` 命令，toast 提示成功
- ≤50MB 文件：行为不变（浏览器直连下载）
- 两处流代理改为 `pipeline` + 客户端断开联动 abort 上游，消除进程崩溃与僵尸连接
- 服务端对 `/api/download` 强制同样的大小上限，防止旧链接/直击 API 绕过前端

## 非目标

- 不做文件夹 zip 打包下载
- 不做批量（多选）下载脚本
- 不改 trajectory 页面自身的播放行为
- 不为 Windows cmd 生成专用语法（命令为 POSIX 风格，注释里说明）

## 反目标（出现即失败）

- 前端行为切换后，服务端仍可被旧链接触发大文件代理（必须有服务端兜底）
- 修复后仍然可能 uncaught error 打爆进程（测试必须覆盖客户端取消与上游错误路径）

## 约束

- 复制功能在 HTTP 非安全源下必须可用 → 用现有 `copyText()`（含 `execCommand` 兜底）
- obsutil 命令由用户在自己机器执行，需要用户已自行配置 obsutil 凭据；命令注释中提示
- 阈值需可通过 `.env` 调整（`OBS_DOWNLOAD_MAX_BYTES`，默认 50 MiB = 52_428_800）

## 方案取舍

- **方案 A（已选）：前端行为切换 + 服务端硬上限 + 捆绑流修复。** 用户明确选择捆绑，修复与功能互补：功能移走大文件流量，修复兜住剩余路径（10–50MB 慢链路传输、trajectory 资产）。
- 方案 B：仅做功能不修 bug —— 被否：trajectory 120s 超时路径仍在，慢链路 10–50MB 仍可能引爆进程。
- 方案 C：大文件改用 `/api/sign` 临时链接直接从 OBS 下载（不经服务器）—— 被否：签名 URL 需要服务器可达 OBS 的网络环境，用户本地不一定能访问 OBS 内网域名；且与本服务的内网部署模型不符。

## 已定细节

### 阈值与判定

- 常量 `50 * 1024 * 1024`；前端读 `entry.sizeBytes`（列表数据已含文件大小；文件夹无大小 → 一律走复制命令）
- 服务端：`/api/download` 在 `obs.stat` 后检查 `sizeBytes`，超限返回 413 + 错误文案（提示改用复制命令或调大 `OBS_DOWNLOAD_MAX_BYTES`）

### 复制的命令格式

```bash
# 从 OBS Explorer 复制（需先 obsutil config 配置凭据）
obsutil cp 'obs://bucket/path/file.zip' './file.zip'
# 文件夹：
obsutil cp 'obs://bucket/path/folder' './folder' -r -f
```

- 路径用单引号包裹（防空格/特殊字符）；目标为 `./<原名>`
- 文件夹加 `-r -f`（递归、覆盖同名本地文件）

### 前端改动点（三处下载入口 + 一处新增）

1. 文件列表行（`app.js:2804`）：文件 >50MB 时下载按钮行为改为复制命令（图标不变或换 `copy`，title 改为「复制下载命令」）
2. 文件夹行（`app.js:2796`）：新增下载按钮，仅复制命令（`-r -f` 形式）
3. 详情面板主按钮（`app.js:3232` + `index.html:409`）：>50MB 时点击改为复制命令（按钮文案同步变化）
4. 预览兜底按钮（`app.js:3529`）：跟随同样判定
5. 统一抽一个 `downloadOrCopyCommand(entry)`：≤50MB → `downloadEntry()`，否则 → 构建命令 + `copyText()`

### 服务端流修复（两处）

- 新建 `src/stream.mjs`：导出 `pipeBodyToResponse(res, webBody, { timeoutMs })`：
  - `pipeline(Readable.fromWeb(body), res)` 并 `.catch()` 吞掉客户端中断（`ERR_STREAM_PREMATURE_CLOSE` / abort）
  - 客户端断开（`res` close 且未写完）→ `AbortController.abort()` 联动中止上游 fetch
  - 超时用 `AbortSignal.any([AbortSignal.timeout(timeoutMs), controller.signal])` 保留现有 600s/120s 语义
  - 上游错误时若响应头未发则回 502，否则 destroy res；全程不抛未处理异常
- `server.mjs:1262`（下载）与 `server.mjs:603`（trajectory）改为调用该 helper

## 测试

- `src/stream.mjs` 用 `node --test` 单测覆盖：客户端中途断开（服务器存活、上游连接被中止）、上游中途报错（res 正确关闭、无 unhandled error）、正常传完、超时触发（短超时压缩等待）
- 前端无测试设施，手工验证：真实服务器上分别点 ≤50MB、>50MB 文件与文件夹的下载入口，核对剪贴板内容与 toast

## 留给实现者

- 按钮图标与文案微调（可用现有 `copy` 图标 + 「复制下载命令」）
- 413 错误文案措辞
