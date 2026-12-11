# dsh-video-channel

一个**序列化适配器**：DSH 的消息词汇只有 text/image，视频附件在适配器看到之前就变成了
本机路径句柄。插件把「用户确实给了模型一个本机视频」这件事，翻译成 OpenAI chat-completions
的 `video_url` content part——如果目标端点声明支持视频的话。不抽帧、不转码、不转写。

**唯一承诺**：消息里带着本机视频文件、且目标模型声明接受视频输入 → 把原始字节发过去；
其它任何情况 → 一个字节都不改。

默认的 **fetch 模式**在 DSH 进程内包装 `globalThis.fetch`，只在 POST chat-completions 且
请求体里出现可解析的视频附件时改写，其余请求原样放行。装完重启就能用：**不需要改
provider 的 baseURL，不需要新端口，不需要动隧道映射**。proxy 模式（loopback 监听）保留给
非 DSH 客户端。

## 安装

```powershell
# GitHub（推荐）
dsh plugin --profile desktop add git+https://github.com/Hahn123offline/dsh-video-channel
# 或本地目录
dsh plugin --profile desktop add link:C:\path\to\dsh-video-channel
```

要求 DSH `>=0.2.2-rc.5 <0.3.0`（`engines.dsh`），Node ≥ 20。尚未发布 npm。

**确认版本**：插件启动时打印
`[video-channel] v0.4.1 loaded (mode=…, mentions=…, resend=…, maxFrames=…, …)`，并往 JSONL 日志写一条
`{"kind":"startup","version":"0.4.1","resend":"once",…}`。升级后版本号没变 = 还是旧代码（没重启，或装到了
另一个 profile）。

## 配置

默认 `mode: "both"`（fetch 零配置 + 8799 代理）。配置写 `$DSH_HOME/video-channel/settings.json`，
所有字段可省略：

```json
{
  "mode": "both",
  "upstream": "http://127.0.0.1:8088",
  "listenHost": "127.0.0.1",
  "listenPort": 8799,
  "models": [],
  "maxInlineBytes": 134217728,
  "maxFrames": 0,
  "fps": 0,
  "mentions": "off",
  "resend": "once",
  "coverageNote": true,
  "logFile": "C:\\Users\\you\\.dsh\\logs\\video-channel.log"
}
```

- `mode`：`fetch`（进程内拦截，零配置）/ `proxy`（只开 8799 监听）/ `both`（默认）。
- `mentions`：**默认 `off`**。`@路径` 是「我在提到这个文件」，不是「给我看这个视频」；
  默认只改写附件（拖拽/上传），`@` 原样留给模型当路径用。想用 `@` 直接发视频就设 `auto`
  （支持 DSH 的 `@"带 空格.mp4"` 引号写法；无法附加时会在原位置留可见说明）。
- `resend`：**默认 `once`**。chat-completions 是无状态的，每个模型步都会重送整段历史。默认只在
  「这条带视频的消息后面还没有 assistant/tool 回复」的那一步把它展开成 `video_url`——也就是回答
  用户的那一步；同一轮后续的模型步、以及之后的轮次，原样保留 DSH 的文件句柄（含源文件路径），
  不再重传、重解码媒体。`every-step` 恢复旧行为（每一步都发），只给无法自己保持上下文的端点用。
- `maxFrames` / `fps`：**默认 0 = 不发送任何采样提示**，帧数由端点自己决定。抽多少帧是
  采样策略、不是通道职责；`maxFrames: 256` 这类是特定引擎的 recipe，见下节。
- `coverageNote`：默认 true。改写时注入一条**事实性**说明（时长、采样、源文件路径、
  「你看到的是采样帧」），不含任何工具/服务名。附件被替换成视频 part 后，源路径仍然留在
  说明里，模型要跑 ffmpeg 或看元数据照样有路径可用。
- `maxInlineBytes`：单个视频内联上限（默认 128 MiB）。超限/不存在/不可读时，原位置留下
  `[video attachment … omitted: …]` 说明而不是静默丢弃。过隧道时建议压到 32–64 MiB。
- `models`：空数组 = 所有模型；填了 id 只对 allowlist 生效。
- `upstream` 仅 proxy 模式用，必须是不含 `/v1` 的根地址。

环境变量 `DVC_MODE` / `DVC_UPSTREAM` / `DVC_HOST` / `DVC_PORT` / `DVC_MODELS` / `DVC_MAX_BYTES` /
`DVC_MAX_FRAMES` / `DVC_FPS` / `DVC_MENTIONS` / `DVC_RESEND` 可覆盖，便于测试。

## 在 DSH 里用

1. 装插件、重启 DSH。
2. 用现有 provider（本机、局域网、隧道 URL 都行）选中模型，**把视频作为附件发给模型**
   （拖拽 / `+` 上传），然后提问。插件把附件句柄改写为 `video_url`，请求照常发往你的 baseURL。
3. `@路径` 默认保持原文——那是路径引用，不是「看视频」的指令。想让 `@` 也触发展开，设
   `"mentions": "auto"`。
4. **能力感知**：改写前读该端点的 `/v1/models`（60s 缓存，`architecture.input_modalities`
   或 `capabilities.video`，兼容 llama-swap 的 `meta.llamaswap.video`）。模型没声明视频输入 →
   **完全不动请求**：句柄/路径照常到达模型，怎么处理是 agent preset 和它自己的工具的事。
   探测失败按「支持」处理（避免把可用端点误判）；该模型不在 listing 里同样按「支持」处理。
5. proxy 模式另外监听 `http://127.0.0.1:8799/v1`，给非 DSH 客户端当普通 OpenAI 兼容端点用。

端点必须真的接受 `video_url`（llama.cpp + 视频 mmproj，或 Basalt，已在 Basalt 0.7.0 实测）。

## 拖视频：上半引用 / 下半直发（client 侧体验，不影响契约）

在这个 DSH 版本里，Desktop 拖入非图片文件会变成 `@相对路径` 引用（不是附件），「拖视频」
和「引用一个视频文件」是同一个手势。插件带一个 client 半部：**把视频拖到页面上时，原来的
全屏拖放提示换成一个上下二等分的投放面**，落点就是意图，不需要再点一次：

- **上半 → 引用**：drop 原样交给官方 composer，插入 `@相对路径` 引用胶囊。文件保持「路径
  引用」语义——`mentions: "off"`（默认）时 Host 半部不会把它变成视频，模型按普通文件读。
- **下半 → 直发**：把同一个 File 去掉本机路径后重新投给官方 drop 流程 → 走附件上传 →
  Host 半部再按契约决定是否改成 `video_url`。

只有「拖入的文件全是视频」才会接管；混合批次、非视频文件、非视频拖拽完全走官方行为。

限制（都是有意为之）：投放面是 client 半部在 window capture 阶段接管的，属于官方未公开的
DOM 事件面——DSH 换实现时它可能失效，但失效后一切回退到官方 drop（不会丢文件）；拖出窗口
或按 Esc 取消后提示会消失；投放面只做「装饰 + 决策」，不改官方附件栏、附件卡片和输入框。

## 长视频 recipe（Basalt 引擎，非默认）

这些是**端点侧**的策略，按需写进 settings，而不是插件的默认行为：

- Basalt 帧采样：**2 帧/秒、4–768 帧、均匀间隔**；单个 part 可设 `fps`（≤60）和
  `max_frames`（4–768）；所有帧缩放到同一尺寸，使整段不超过 `video-max-tokens`
  （默认 8192）；单个视频 ≤1 GiB，没有按时长设上限。
- 隐藏上限：**一个会话最多 256 张 picture**，视频每 2 帧 = 1 张 picture。5 分 51 秒 1080p
  视频在默认 2 fps 下 703 帧 = 351 张 picture → `the conversation holds 256 pictures already`。
  recipe：`"maxFrames": 256`（≤128 张 picture），任意长度视频都会被均匀降采样到 ≤256 帧。
- 服务端还需 `fit-max-tokens: true`：否则客户端把 `max_tokens` 设成接近上下文时，
  prompt + max_tokens > 上下文直接 400；开启后截到剩余空间。
- 实测：5 分 51 秒视频 + `maxFrames: 256` + `fit-max-tokens` → `200`，
  `prompt_tokens: 12961`，模型正确概括出「RTX 3060 8G 上跑 Qwen4-35B-A3B、decode ~70-87 t/s、
  prefill ~1485 t/s」。

## 诊断

JSONL 日志（`logFile`）里的 kind：

- `startup`——版本、mode、mentions、采样配置：先看这条确认跑的是哪版。
- `fetch-rewrite` / `request`——真的改写了，附带 media（name/bytes/durationSec/path）。`resend: once`
  下每个轮次应当只有一条（该轮第一步），后续模型步不再出现：日志里同一轮连续多条 = 还在旧行为。
- `skip-unsupported-model`——端点没声明视频输入，请求被原样放过（限流 5 分钟一条）。
- `gate-miss`——请求里出现 `[File "…"` + 视频扩展名，但没触发改写：通常意味着 DSH 改了
  附件文案，插件需要适配（限流 5 分钟一条）。

## 刻意不做

- **不依赖任何其他插件/工具**。不提示、不调用 `video_storyboard`/`video_zoom`，不注入
  「请用某工具」的文案——没装的机器上那只会让模型空转。工具编排是 agent preset 的事。
- **不做本地 ASR、抽帧、转码、把视频降级成 image parts**。这些是视频理解管线的职责，
  不是传输通道的；做了就会给用户「模型看懂了整段」的错觉。
- **不发送采样策略**（`maxFrames`/`fps` 默认关）。
- **不重发媒体**：默认 `resend: once`，一段视频在一次对话里只为「回答用户的那一步」展开一次，不做每步重传。
- **不为非视频端点做降级**：不改写、不注入说明。
- **不替换官方 UI**：不接管附件栏、不改 DSH 核心；client 半部只往已分配的槽位里加一个投放面，
  官方组件和样式都不动。
- **不改 baseURL/隧道/协议**，只做 OpenAI chat-completions 上的一个 part。

判断标准：任何改动如果无法用「序列化 + 事实说明」解释，就不进这个仓库。

## 什么时候该卸载它

- DSH 自己支持了原生视频模态（那时它是多余的）。
- 你的端点自己就能把本机文件变成视频输入（例如同机 CLI 客户端）。
- 你只用托管 API，且网关不接受大 base64 请求体。

## 已验证（2026-12-11 更新）

- `node --test`：33 个用例全绿——fetch 模式（附件改写、`mentions=auto` 下的 `@` 路径与
  带空格引号路径、`@` 默认原样保留、不可附加的视频留下说明、非视频句柄放行、非视频端点
  零改写零注入、restore、mode 校验、事实性说明、版本自检）、MP4 时长探测、proxy 模式
  （附件改写、`@` 相对 cwd 解析、assistant 消息不改写、超限/哈希不匹配降级为文本说明、
  模型 allowlist、`GET /v1/models` 透传、无匹配时 no-op）、client bundle（factory id 等于
  包名、在 `conversation.input.overlay` 注册投放面）。
- **远程机修复（0.1.1）**：raw body 是 JSON 转义的，旧预过滤器在原始字符串上匹配 `@"…"`，
  `@\"…\"` 漏掉引号分支、无引号分支又在第一个空格处截断——带空格的路径整条被跳过，模型
  只看到文件路径。现在预过滤只做廉价信号（`@` + 视频扩展名），真正判断在解码后的文本上。
- **每步重发修复（0.4.1，2026-12-11）**：日常使用中一个视频 + 一段话的首轮，模型在轮次内每个
  模型步都重新收到整段视频，首字延迟随步数爆炸、上下文被视频帧占满。根因不是重复插入：chat-completions
  是无状态的，DSH 每一步都重送整段历史（含带视频句柄的用户消息），旧代码把**每一个**用户消息里的
  句柄都展开成 `video_url`，于是每一步都重新 base64 上传、端点每一步重新解码。现在 `resend: once`
  只展开「后面还没有 assistant/tool 回复」的那条消息（=该轮第一步），其余消息保留句柄和路径；
  `resend: every-step` 可回退。验证：`node --test` 33 例通过，新增用例覆盖「第一步有视频 / 同轮
  后续步无视频且句柄保留 / 新一轮再次注入 / 重复改写不叠加」。
- 真实 Basalt（`qwen4-35b-a3b-basalt-1m`，3 KB 纯红 2 秒 mp4）：非流式 `content: "Red"`，
  `prompt_tokens: 253`；流式 SSE 透传；headless DSH 全链路（DSH → 抓包 → 8088）请求体为
  `text,video_url,text,…`，句柄文本被替换，`data:video/mp4;base64,…` 完整。
- **零配置实测**：headless DSH 的 provider baseURL 直接写隧道（映射 8088，无本地 8799
  provider），只装本插件 + 附件 → `fetch interception on` → 模型看到红色帧、答「红色」。

## 边界

- fetch 模式依赖 pi-ai（OpenAI SDK）默认取 `globalThis.fetch`；上游若改成传自定义 fetch，
  进程内拦截会失效，用 proxy 模式兜底。
- 附件句柄的文案是 DSH 内部格式，DSH 改了会 `gate-miss`（日志可见）。
- 只改写 user 消息；工具结果/assistant 消息里的路径不动。
- 大视频会显著增大请求体；`maxInlineBytes` 要低于网关/隧道请求体上限。
- `resend: once`（默认）下，同一轮后续模型步只看到文件句柄和上文，不再有视频帧；模型要逐帧
  细看时靠上文描述或 `video_storyboard` 这类工具（路径仍在句柄里）。确实需要每步都带媒体的
  端点用 `resend: every-step`。
- 没有 client 面板（用 `settings.json`）、没有 audio part。
- 上游必须从 Host 进程可达；鉴权头、SSE、错误原样透传。

MIT。




