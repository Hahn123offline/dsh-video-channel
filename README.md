# dsh-video-channel

给 DSH 补一个**原生视频输入通道**的 Host-only 插件。DSH 的消息词汇只有 text/image，
附件在任何适配器看到之前就变成路径句柄；这个插件在 pi-ai 适配器与真实端点之间放一个
loopback 代理，把消息里的视频句柄 / `@path` 改写成 `video_url` content part，
端点的视觉管线直接解码原始视频字节——不抽帧、不转码、不转写。

## 安装

```powershell
# 本地目录
dsh plugin --profile desktop add link:C:\\path\\to\\dsh-video-channel
# 或 DSH 设置 → 插件 → 添加插件 → 本地目录，选择本目录后重启
```

要求 DSH `>=0.2.2-rc.5 <0.3.0`（`engines.dsh`），Node ≥ 20。尚未发布 npm。

## 配置

默认监听 `127.0.0.1:8799`，上游 `http://127.0.0.1:8088`。改配置写
`$DSH_HOME/video-channel/settings.json`：

```json
{
  "upstream": "http://127.0.0.1:8088",
  "listenHost": "127.0.0.1",
  "listenPort": 8799,
  "models": [],
  "maxInlineBytes": 134217728,
  "logFile": "C:\\Users\\you\\.dsh\\logs\\video-channel.log"
}
```

- `models`：空数组 = 所有模型都改写；填了 id 就只对 allowlist 生效。
- `maxInlineBytes`：单个视频内联上限（默认 128 MiB）。超限会在消息里留一条说明而不是附件。
- `maxFrames`：每个视频最多抽多少帧（默认 256，4–768，0 关闭）。**长视频必看**：Basalt 引擎
  一个会话最多缓存 256 张「picture」，而视频每 2 帧算 1 张 picture——默认 2 fps 下约 256 秒
  （4.3 分钟）就会触顶报 `the conversation holds 256 pictures already`。设 256 帧后，
  任意长度的视频都会被均匀降采样到 ≤256 帧（≈≤128 张 picture），整段仍有覆盖。
- `fps`：可选，显式指定抽帧率（0 表示交给引擎按 2 fps + maxFrames 处理；上限 60）。
- `upstream` 必须是不含 `/v1` 的根地址（插件按请求路径原样转发）。

环境变量 `DVC_UPSTREAM` / `DVC_HOST` / `DVC_PORT` / `DVC_MODELS` / `DVC_MAX_BYTES` 可覆盖，便于测试。

## 在 DSH 里用

1. **设置 → 模型 → 添加提供商 → 自定义模型 API**，Base URL 填
   `http://127.0.0.1:8799/v1`，协议 OpenAI Chat Completions，key 随便填占位符。
2. 获取模型列表（代理会转发 `/v1/models`）并保存模型。
3. 聊天时把视频拖进对话框 / 用 `+` 上传 / 用 `@` 提及文件，然后提问。
   DSH 会把它变成 `[File "..." (N bytes, sha256:...) ...]` 句柄或 `@path`，
   插件把两种形态都改写成 `video_url`。

端点要真的接受 `video_url`（llama.cpp + 视频 mmproj，或本机 Basalt——已在
Basalt 0.7.0 上实测）。端点的 `GET /v1/models`、`/props` 也原样透传，
所以 `dsh-model-onboarding` 的能力同步对代理地址同样工作。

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

- `node --test`：8 个用例全绿——文件句柄改写、`@path` 相对 cwd 解析、assistant 消息不改写、
  超限/哈希不匹配降级为文本说明、模型 allowlist、`GET /v1/models` 透传、无匹配时 no-op。
- 真实 Basalt（`qwen4-35b-a3b-basalt-1m`，3 KB 纯红 2 秒 mp4）：
  - 非流式：`content: "Red"`，`prompt_tokens: 253`（视频真的进了模型输入）；
  - 流式：SSE 透传，`content: "Red"`，reasoning 71 字符；
  - DSH headless 走完整链路（DSH → 8799 → 抓包 → 8088）：模型回答时描述了
    「0.0 秒和 1.6 秒都是纯红」，最终答「红色」；上游请求体为
    `text,video_url,text,…`，句柄文本已被替换，`data:video/mp4;base64,…` 完整。

## 边界

- 必须让 provider 的 baseURL 指向本代理（`http://127.0.0.1:8799/v1`），无法在 DSH 内部直接注入 video part。
- 只改写 user 消息；工具结果/助手消息里的路径不会被动。
- 现有版本没有 client 面板（用 `settings.json` 配置）；也没有 audio part，先只做 video。
- 大视频会显著增大请求体；`maxInlineBytes` 要低于网关的请求体上限。
- 上游必须从 Host 进程可达；鉴权头、SSE、错误原样透传。

MIT。

