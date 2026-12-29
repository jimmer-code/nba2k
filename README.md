# NBA2K Telegram GM

这是一个单人 NBA 总经理模拟器。生产入口只有一个独立的 TypeScript Telegram 进程：它直接调用 `src/core`，不经过 Python、AstrBot、MCP 或第二个渠道。

## Telegram 玩法

配置好 bot token 和唯一 owner 后启动：

```sh
npm install
npm run telegram:doctor
npm run telegram:check
npm run telegram:smoke
npm run telegram:start
```

在 Telegram 私聊中发送 `/nba`。第一次选择球队，之后主要用自然语言：

- “看阵容”“看薪资”“看选秀权”“看事件”“分析球队短板”
- “继续”“推进一个月”“到交易截止日”“打一轮季后赛”
- “预演把 A 换成 B”“如果送出 X 能换到什么”
- “预演 3 年 25M 签下 X”“直接签下 X，3 年 25M”
- “选这个新秀”“开始新赛季”
- “开启上帝模式”“关闭上帝模式”“把某球员的三分调到 95”“无伤病”“恢复伤病”“清除伤病”“撤销上帝操作”

菜单只提供状态、阵容、推进、薪资、选秀权、事件、自由市场、新秀和上帝模式快捷入口。文字是主入口，每条消息只识别一个意图并最多执行一个写动作。

交易和签约可以先预演。明确说执行、成交或签下后，程序直接调用引擎；没有通用提案卡、版本绑定按钮、待核对流程或多轮模型工具链。单人进程串行处理消息，游戏规则由引擎直接裁决。

上帝模式默认关闭。只有用户明确开启后，才允许调整球员能力值、无伤病、清除伤病、撤销和强制交易；开关状态保存在存档里，随时可以用自然语言切换。

## 运行配置

数据默认放在 `data/nba2k/`。生产环境建议设置：

```sh
NBA2K_ROOT=/srv/nba2k
NBA2K_DATA=/srv/nba2k-data
NBA2K_DB_PATH=/srv/nba2k-data/game.db
NBA2K_MIGRATIONS_PATH=/srv/nba2k/drizzle
NBA2K_TELEGRAM_TOKEN_FILE=/srv/nba2k-data/secrets/telegram-token.json
NBA2K_OWNER_FILE=/srv/nba2k-data/secrets/telegram-owner.json
NBA2K_MODEL_KEY_FILE=/srv/nba2k-data/secrets/magpie.json
NBA2K_MODEL_BASE_URL=http://127.0.0.1:3425/v1
NBA2K_MODEL_NAME=workbuddy-ai/deepseek-v4.1-flash
```

token 文件写成 `{"bot_token":"..."}`，owner 文件写成 `{"user_id":"..."}`，两者权限设为 0600。模型只负责把自然语言转成一个命令或给出建议，不直接访问数据库，也不拥有工具调用循环。

systemd 模板和安装步骤见 [`deploy/systemd/README.md`](deploy/systemd/README.md)。

## 引擎和数据

`src/server/engine.ts` 是规则真相，`src/core/index.ts` 是非网页入口的稳定边界。SQLite 保存真实球队、球员、合同、选秀权、比赛、事件和上帝模式快照。真实 NBA 快照位于 `src/data/real/`，生产数据更新在 Telegram 进程外完成。

网页页面仍保留作本地调试和历史对照，不属于 Telegram 生产依赖。

## 检查

```sh
npm run typecheck
npm run telegram:check
npm run telegram:doctor
npm run telegram:smoke
npx vitest run tests/telegram-intent.test.ts
npm test
```

`telegram:smoke` 使用临时 SQLite 数据库，不会操作现有存档。生产发布前停止 bot，备份 `game.db`、WAL 文件和 `telegram-state.json`，再启动新进程。

## 技术栈

TypeScript, Node.js, SQLite, Drizzle ORM, Vitest, Telegram Bot API
