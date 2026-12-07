# dsh-video-channel

给 DSH 补一个**原生视频输入通道**的 Host-only 插件。DSH 的消息词汇只有 text/image，
附件在任何适配器看到之前就变成路径句柄。插件把消息里的视频句柄 / `@path` 改写成
`video_url` content part，端点的视觉管线直接解码原始视频字节——不抽帧、不转码、不转写。

默认的 **fetch 模式**在 DSH 进程内包装 `globalThis.fetch`，只在「请求体里出现能解析到
本机视频文件的句柄或 `@路径`」时改写，其余请求原样放行。所以装完重启就能用：
**不需要改 provider 的 baseURL，不需要新端口，不需要动隧道映射**。另保留 proxy 模式
（loopback 监听）给非 DSH 客户端或高级用法。

## 安装

```powershell
# GitHub（推荐）
dsh plugin --profile desktop add git+https://github.com/Hahn123offline/dsh-video-channel
# 或本地目录
dsh plugin --profile desktop add link:C:\path\to\dsh-video-channel
```

要求 DSH `>=0.2.2-rc.5 <0.3.0`（`engines.dsh`），Node ≥ 20。尚未发布 npm。

**确认版本**：插件启动时打印 `[video-channel] v0.1.1 loaded (mode=…, maxFrames=…, …)`，
并往 JSONL 日志写一条 `{"kind":"startup","version":"0.1.1",…}`。升级后如果启动日志里的
版本号没变，说明还是旧代码（没重启、或装到了另一个 profile）——别再靠行为猜。

## 配置

默认 `mode: "both"`（fetch 零配置 + 8799 代理）。改配置写 `$DSH_HOME/video-channel/settings.json`，
全部字段都可省略：

```json
{
  "mode": "both",
  "upstream": "http://127.0.0.1:8088",
  "listenHost": "127.0.0.1",
  "listenPort": 8799,
  "models": [],
  "maxInlineBytes": 134217728,
  "maxFrames": 256,
  "fps": 0,
  "coverageNote": true,
  "logFile": "C:\\Users\\you\\.dsh\\logs\\video-channel.log"
}
```

- `mode`：`fetch`（只做进程内拦截，零配置）/ `proxy`（只开 8799 监听）/ `both`（默认）。
- `models`：空数组 = 所有模型都改写；填了 id 就只对 allowlist 生效。
- `coverageNote`：默认 true。改写时给模型注入一条来源说明（时长、采样上限、平均间隔、源文件路径），
  并明确「你只看到采样帧，不是每一帧」，需要细节时按时间戳要求放大。**这是防止模型误以为看全片的
  关键**；对不能看视频的模型则注入「请用 video_storyboard/video_zoom 读」的提示。
- `maxInlineBytes`：单个视频内联上限（默认 128 MiB）。超限会在消息里留一条说明而不是附件。
  过隧道时建议压到 32–64 MiB。
- `maxFrames`：每个视频最多抽多少帧（默认 256，4–768，0 关闭）。**长视频必看**：Basalt 引擎
  一个会话最多缓存 256 张「picture」，而视频每 2 帧算 1 张 picture——默认 2 fps 下约 256 秒
  （4.3 分钟）就会触顶报 `the conversation holds 256 pictures already`。设 256 帧后，
  任意长度的视频都会被均匀降采样到 ≤256 帧（≈≤128 张 picture），整段仍有覆盖。
- `fps`：可选，显式指定抽帧率（0 表示交给引擎按 2 fps + maxFrames 处理；上限 60）。
- `upstream` 仅 proxy 模式用，必须是不含 `/v1` 的根地址。

环境变量 `DVC_MODE` / `DVC_UPSTREAM` / `DVC_HOST` / `DVC_PORT` / `DVC_MODELS` / `DVC_MAX_BYTES` / `DVC_MAX_FRAMES` / `DVC_FPS` 可覆盖，便于测试。

## 在 DSH 里用

1. 装插件、重启 DSH。
2. **什么都不用改**：用现有 provider（本机 8088、局域网、隧道 URL 都行）选中模型，
   拖视频 / `+` 上传 / `@` 提及，然后提问。插件把附件句柄或 `@视频路径` 改写为
   `video_url`，请求照常发往你的 baseURL。路径带空格时用 DSH 的引号写法
   `@"C:\my clips\a.mp4"`（0.1.1 修复了这类消息在 JSON 转义后漏识别的问题）。
   视频读不到（文件不存在 / 超过 `maxInlineBytes` / 不可读）时，原位置会留下
   `[video attachment … omitted: …]` 说明，不会静默丢掉。
3. 如果还想给非 DSH 客户端一个视频端点，proxy 模式会另外监听
   `http://127.0.0.1:8799/v1`（上游默认本机 8088），把它当普通 OpenAI 兼容 provider 用即可。
4. **能力感知**：改写前会读该端点的 `/v1/models`（60s 缓存）判断模型是否声明视频输入。
   能看 → 改写 `video_url` + 注入来源说明；不能看（如 Spark-X2.6 只支持 text）→ 不改写，
   注入「用 video_storyboard / video_zoom 抽帧拼格阅读」的提示，避免向端点发它不接受的 part。

端点要真的接受 `video_url`（llama.cpp + 视频 mmproj，或本机 Basalt——已在
Basalt 0.7.0 上实测）。

## 长视频怎么读（实测与文档）

- Basalt 文档（`docs/running.md#video`）：帧按模型处理器采样，**2 帧/秒、4–768 帧、均匀间隔**；
  一个 part 可设 `fps`（≤60）和 `max_frames`（4–768）；所有帧缩放到同一尺寸，使整段视频不超过
  `video-max-tokens`（默认 8192；本机配置 12288）；单个视频最大 1 GiB，**没有按时长设上限**。
  也就是说时长不是硬限制，采样帧数和 token 预算才是。
- 引擎实测的隐藏上限：**一个会话最多 256 张 picture**（视频每两帧 = 一张 picture）。
  5 分 51 秒 1080p 视频在默认 2 fps 下是 703 帧 = 351 张 picture → 报
  `the conversation holds 256 pictures already`。修复办法就是 `max_frames: 256`
  （128 张 picture），本插件默认已带。
- 服务端还需要 `fit-max-tokens: true`（Basalt 配置项）：否则客户端把 `max_tokens` 设成接近上下文
  （例如模型卡 maxTokens=上下文窗口）时，prompt + max_tokens > 上下文会直接 400；开启后改为
  截到剩余空间。本机 4 个 gear 已开启。
- 2026-12-07 实测：同一段 5 分 51 秒视频，经本插件（`maxFrames: 256`）+ `fit-max-tokens`：
  `200`，`prompt_tokens: 12961`，模型正确概括出「RTX 3060 8G 上跑 Qwen4-35B-A3B、decode ~70-87 t/s、
  prefill ~1485 t/s」等内容。

## 已验证（2026-12-07）

- `node --test`：22 个用例全绿——fetch 模式（句柄改写、`@path` 提及、带空格的引号
  `@"…"` 提及、不可附加的视频留下说明、非视频句柄放行、restore、mode 校验、来源说明、
  非视频模型降级、版本自检）、MP4 时长探测、proxy 模式（句柄改写、`@path` 相对 cwd 解析、
  assistant 消息不改写、超限/哈希不匹配降级为文本说明、模型 allowlist、
  `GET /v1/models` 透传、无匹配时 no-op）。
- **远程机修复（2026-12-07，0.1.1）**：raw body 是 JSON 转义的，旧预过滤器在原始字符串上
  匹配 `@"…"`，`@\"…\"` 会漏掉引号分支、无引号分支又在第一个空格处截断——带空格的路径
  因此整条被跳过，模型只看到文件路径。现在预过滤只做廉价信号（`@` + 视频扩展名），
  真正的判断在解码后的文本上做；`@` 提及无法附加时也像句柄分支一样留下可见说明。
  远程机装 0.1.1 后已实测正常看视频。
- **P0 实测**：1M 模型收到 2s 红视频 → 请求体 `text,video_url,text,text`，来源说明含
  「2.0s、at most 256 frames、source path」；spark 收到同一视频 → 请求体无 `video_url`，
  提示用 `video_storyboard / video_zoom` 读（`FALLBACK: yes`）。
- **零配置实测（关键）**：headless DSH 的 provider baseURL 直接写隧道
  `https://ai.u4123847.nyat.app:54401/v1`（映射 8088，没有本地 8799 provider），
  只装本插件；`@C:\...\test-red.mp4` → `fetch interception on` → 模型看到红色帧、答「红色」。
  证明「第二台装上重启就能发视频」成立，不需要端口/baseURL/隧道任何配置。
- 真实 Basalt（`qwen4-35b-a3b-basalt-1m`，3 KB 纯红 2 秒 mp4）：
  - 非流式：`content: "Red"`，`prompt_tokens: 253`（视频真的进了模型输入）；
  - 流式：SSE 透传，`content: "Red"`，reasoning 71 字符；
  - DSH headless 走完整链路（DSH → 8799 → 抓包 → 8088）：模型回答时描述了
    「0.0 秒和 1.6 秒都是纯红」，最终答「红色」；上游请求体为
    `text,video_url,text,…`，句柄文本已被替换，`data:video/mp4;base64,…` 完整。

## 边界

- fetch 模式依赖 pi-ai（OpenAI SDK）默认取 `globalThis.fetch`；如果以后上游改成传自定义
  fetch，进程内拦截会失效，用 proxy 模式兜底（或等插件适配）。
- proxy 模式需要 provider 的 baseURL 指向本代理，只适合非 DSH 客户端或显式配置的场景。
- 只改写 user 消息；工具结果/助手消息里的路径不会被动。
- 现有版本没有 client 面板（用 `settings.json` 配置）；也没有 audio part，先只做 video。
- 大视频会显著增大请求体；`maxInlineBytes` 要低于网关/隧道的请求体上限。
- 上游必须从 Host 进程可达；鉴权头、SSE、错误原样透传。

MIT。

