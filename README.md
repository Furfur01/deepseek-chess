# DS 娘情感象棋

一个本地优先的中国象棋陪伴式对手：DS 娘会根据棋局走势、最近对话和连续情绪状态回应，并通过“有限注意力”而不是最强引擎模拟休闲玩家。

## 跨平台源码启动

需要 Node.js 24 或更高版本，不需要 Electron、APK 或平台安装包。启动脚本会直接运行 TypeScript 服务端，并从源码构建 Web/PWA 静态资源；首次运行只需安装 npm 依赖。

### Windows

```powershell
.\scripts\start-windows.cmd -Install
```

`.cmd` 包装会用 `-ExecutionPolicy Bypass` 仅启动仓库内的 PowerShell 脚本，避免系统默认策略拦截；参数直接透传。以后可以省略 `-Install`，也可以直接运行 `.\scripts\start-windows.ps1` 或跨平台入口 `npm start`。缺依赖时会询问是否执行 `npm install`。默认只监听 `127.0.0.1:8787`，不会暴露给局域网。

### macOS / Linux

```sh
sh scripts/start-unix.sh --install
```

macOS 也可先执行 `chmod +x scripts/start-macos.command`，以后在终端运行或双击 `scripts/start-macos.command`；它只会转交给同一个 Unix 启动脚本。以后可以省略 `--install`。脚本会检查 Node 主版本、npm 和依赖完整性。端口可用 `--port 9000` 修改；本机模式的 `--host` 只接受回环地址。已有 `apps/web/dist` 时可用 `--skip-build` 跳过重复构建。

打开脚本输出的 `http://127.0.0.1:8787/`，在右上角“设置”中输入接口地址和 API Key。也可以提前在已被 Git 忽略的 `.env.local` 中填写 `OPENAI_API_KEY`。

### 安卓访问与 PWA 安装

安卓有两条不同路线：

1. **电脑提供局域网服务（适合直接浏览）**

   Windows：

   ```powershell
   .\scripts\start-windows.cmd -Mode lan -Install
   ```

   macOS / Linux：

   ```sh
   sh scripts/start-unix.sh --mode lan --install
   ```

   脚本只在显式选择 `lan` 时监听 `0.0.0.0`，并列出手机可打开的本机局域网地址。每次启动会生成高熵配对码，只在主机终端显示一次；手机必须在配对页手动输入，服务端才会签发 `HttpOnly + SameSite=Strict` 会话。配对前只能读取静态页面、健康状态和配对接口，其余 API 与 WebSocket 均会拒绝；跨来源请求也会拒绝。配对码不会进入 URL、查询参数或服务日志。

   局域网 HTTP 仍未加密，只应在可信私人网络使用，不要做公网映射。普通局域网 IP 上的 HTTP 通常不属于浏览器安全上下文，因此页面可以使用，但 Service Worker 和“安装 PWA”不保证可用。模型密钥建议预先写在电脑的 `.env.local`，不要通过局域网明文 HTTP 页面录入密钥。如需可靠安装，应使用可信 HTTPS 反向代理。安卓在这条路线中只是浏览器客户端，不需要、也不承诺运行安卓原生 Node 或 Pikafish。

2. **安卓 Termux 本机运行（可选实验路线，优先用于安装 PWA）**

   在 Termux 中安装 Node.js 24+ 和 Git、取得本仓库源码后运行：

   ```sh
   sh scripts/start-android-termux.sh --install
   ```

   此路线只监听安卓设备自己的 `127.0.0.1`；在同一台设备浏览器打开输出地址。浏览器把 localhost 视为安全上下文，因此更适合注册 Service Worker 和安装 PWA。这不是 APK 或原生应用承诺，能否运行取决于 Termux 当前提供的 Node.js 24+。Termux 中没有原生 Pikafish 也不影响启动，会自动使用内置棋手；如自行准备了兼容的安卓可执行文件，可通过 `PIKAFISH_PATH` 和 `PIKAFISH_CWD` 指定。

直接绕过脚本启动服务时，任何非回环 `HOST` 都必须同时设置 `DS_COMPANION_ALLOW_LAN=true` 和 24 字符以上的随机 `DS_LAN_TOKEN`，否则服务会拒绝启动。这是为了避免 `.env.local` 或部署环境误把个人数据暴露到网络。

默认提供商是 DeepSeek 官方地址和 `deepseek-v4-flash` 模型。

### 开发模式

1. 运行 `npm.cmd run dev`。
2. 打开 `http://127.0.0.1:5173`；本地 API 位于 `http://127.0.0.1:8787`。
3. 在设置页输入密钥，或在 `.env.local` 中填写服务端专用的 `OPENAI_API_KEY`。

未配置模型密钥时，软件会自动使用人物化离线台词，不会阻塞对局。
兼容接口地址、模型名、超时和体贴模式可直接在右上角“设置”中修改。输入地址和 API Key 后，软件会通过本地服务自动读取兼容接口的 `/models` 列表；若服务没有开放该接口，仍可手动填写模型名。
API Key 不会写入浏览器或 SQLite。设置页保存的 Key 会与规范化后的接口地址绑定，并只写入已被 Git 忽略的 `.env.local`；更换接口地址时不会自动把旧 Key 发往新服务。
`.env.local` 已明确写入 `.gitignore`；仓库中的 `.env.example` 永远只保留空值示例。

设置页还可以导入 ICCS 或使用 ICCS 坐标记谱的 PGN。服务会先逐手复演，只有全部合法的记录才会计入 DS 娘的本地开局频率；错误记录会单独隔离并显示原因。

点击棋盘上方的“棋谱与复盘”可以回看当前局或历史对局。复盘支持逐手前后翻、进度拖动、自动播放和键盘控制（方向键、Home、End、空格、Esc），并同步还原当时的对话与角色表情。

进入复盘后可以生成 Pikafish 专业报告：红黑局势倾向、可点击的整局曲线、每手分类、实战着与推荐着对比、双方统计，以及同一搜索深度下的候选变化。分析会渐进显示进度；所有分数固定为红方视角，强制杀单独显示，不拿不确定的上下界分数冒充正式结论。引擎评分只出现在复盘中，实战时仍保持隐藏。

复盘时仍可和 DS 娘连续聊天：她会围绕服务端验证过的当前局面和已完成的引擎分析回应，也可以正常聊日常和情绪。主动聊天使用真实的多轮上下文，不再沿用落子时的一句短反应；模型暂时不可用时，界面会明确标出本地陪伴模式。复盘始终只读，不会改变当前棋局；讨论只保留到退出复盘，不写入棋谱、情绪或长期记忆，已经悔掉的旧分支也不会混入正式棋谱。

普通聊天和复盘聊天采用端到端流式输出。使用 DeepSeek 官方接口时会启用 thinking 模式：模型返回的 `reasoning_content` 显示在可折叠的“脑内想法”区域，正式 `content` 同步逐段显示。推理草稿仅用于当前界面，不会写入消息、记忆、情绪、棋谱或下一轮上下文；截断、取消、过期和模型降级时也不会把半段草稿当成正式回复。其他 OpenAI-compatible 服务如果不返回 `reasoning_content`，正文仍然可以流式显示。

## Pikafish 棋力指导

Pikafish 只负责在 DS 落子前给出多条可靠变化，不会把 `bestmove` 直接落到棋盘。每条路线先由权威规则层逐步复演，随后人物化棋手在安全候选中结合当前计划、性格、情绪和体贴状态抽样。因此算力提高后棋会更稳，但 DS 仍会主动进攻、偶尔贪吃，也不会每次机械照抄第一名。

设置页可以调整 CPU 线程、Hash 内存、每步思考时间、MultiPV 候选数和指导长度。候选路线至少为 2 条，避免把唯一 `bestmove` 变成强制指令。指导长度按“半回合”计算；例如 6 表示向前参考双方合计 6 步。Pikafish 不存在、启动失败或超时时会自动退回内置棋手，棋局仍可继续。

Pikafish 会按当前平台寻找可选的本地引擎：Windows 兼容 `engines/pikafish/Windows/pikafish-avx2.exe`，macOS、Linux、Android 分别可放在 `engines/pikafish/macOS/pikafish`、`engines/pikafish/Linux/pikafish`、`engines/pikafish/Android/pikafish`；未找到打包目录时会尝试 PATH 中的 `pikafish`（Windows 为 `pikafish.exe`）。工作目录默认是 `engines/pikafish/`，其中应存在对应的 `pikafish.nnue`。也可以仅在服务端通过 `.env.local` 设置 `PIKAFISH_PATH` 和 `PIKAFISH_CWD`。找不到或无法执行引擎时会安全降级，不会阻塞棋局。整个 `engines/` 目录已写入 `.gitignore`，可执行文件和 NNUE 权重不会上传到 GitHub。

个人使用可从 [Pikafish 官方 Release](https://github.com/official-pikafish/Pikafish/releases) 下载。Pikafish 源码为 GPL-3.0；官方 NNUE 权重另有许可说明。若将来分发安装包或商业化，应同时复核源码和权重的再分发条件。

## 验证

- `npm.cmd test`：规则、服务、版本隔离、记忆和接口测试。
- `npm.cmd run typecheck`：全仓库 TypeScript 检查。
- `npm.cmd --workspace @ds-companion/game-core run test:simulation`：固定随机种子的 200 盘休闲难度模拟。

## 项目结构

- `apps/web`：React/Vite PWA。
- `apps/server`：Fastify、WebSocket、SQLite、Pikafish 走棋指导、Fairy-Stockfish 后台评分与 OpenAI-compatible 适配器。
- `packages/game-core`：象棋规则、真人化棋手、情绪与体贴状态机。
- `opendesign`：三主题交互原型及预览器。

## 说明

角色图仅用于当前个人、非商业原型。若公开发布，需要替换为拥有完整授权的原创资源，并复核所有 GPL 依赖的分发义务。
