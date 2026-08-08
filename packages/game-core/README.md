# `@ds-companion/game-core`

零运行时依赖的中国象棋与陪伴状态核心。源码使用 Node 24 可直接执行的
erasable TypeScript，因此无需安装依赖即可运行测试。

```powershell
cd packages/game-core
npm.cmd test
```

核心入口为 `src/index.ts`。棋盘内部坐标以左上角为 `(0, 0)`，公开着法使用
ICCS（例如红方炮二平五为 `h2e2`）。FEN 使用标准的红方大写、黑方小写棋子，
也接受 `n/b` 作为 `h/e` 的输入别名。
