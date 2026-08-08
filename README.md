# DS 娘情感象棋

一个本地优先的中国象棋陪伴式对手：DS 娘会根据棋局走势、最近对话和连续情绪状态回应，并通过“有限注意力”而不是最强引擎模拟休闲玩家。

## 本地启动

需要 Node.js 24。

### 日常使用

1. 首次运行执行 `npm.cmd install`。
2. 执行 `npm.cmd start`。它会构建 PWA，并由本地服务统一托管。
3. 打开 `http://127.0.0.1:8787`，在右上角“设置”中输入接口地址和 API Key。也可以提前在已被 Git 忽略的 `.env.local` 中填写 `OPENAI_API_KEY`。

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

## 验证

- `npm.cmd test`：规则、服务、版本隔离、记忆和接口测试。
- `npm.cmd run typecheck`：全仓库 TypeScript 检查。
- `npm.cmd --workspace @ds-companion/game-core run test:simulation`：固定随机种子的 200 盘休闲难度模拟。

## 项目结构

- `apps/web`：React/Vite PWA。
- `apps/server`：Fastify、WebSocket、SQLite、Fairy-Stockfish 后台评分与 OpenAI-compatible 适配器。
- `packages/game-core`：象棋规则、真人化棋手、情绪与体贴状态机。
- `opendesign`：三主题交互原型及预览器。

## 说明

角色图仅用于当前个人、非商业原型。若公开发布，需要替换为拥有完整授权的原创资源，并复核所有 GPL 依赖的分发义务。
