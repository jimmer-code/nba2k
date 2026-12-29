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

在 Telegram 私聊发送 `/nba` 恢复当前存档，或用 `/new` 选队。也可以直接说“开湖人档”。每次开档会保留之前的存档。

- **总控**显示战绩、分区排名、首发、工资帽与两道土豪线。推进一场、一周或一月，剧情和交易截止日会让模拟暂停。老板按球队实力给出争冠、季后赛或培养年轻人的目标。
- **更衣室**会出现上场时间、球权、伤病、续约、交易流言与收官战抉择。决定会写进存档，改变满意度、轮换、合同或战术。新档默认开启伤病，旧档沿用原设置。
- **谈判**从球员卡或签位发起。试试“询价 Alex Caruso”或“预演把 A + 2029 OKC 首轮换成 B”。比较多队报价，索要额外签位、按要价加码或退回首报。对方同意后点“确认成交”。交易卡按双方前八名球员的平均 OVR 变化估算即战力。
- **球员卡**显示场均得分、篮板、助攻和投篮、三分命中率。进入季后赛后统计包含季后赛。缺少潜力值时按年龄和总评显示成长阶段。
- **季后赛**可调整节奏、护筐或外线防守、轮换深度和首发。决胜卡显示双方数据王、系列赛比分和第四节或加时得分回合，时间按模拟回合时长折算。说“看刚才那场数据”可重看战报，点“全场数据”看双方每名球员的表现。
- **选秀夜**可倒序揭晓乐透，比较新秀模板与潜力区间，跳到自己的顺位选人或交易签位。**自由市场**可预演合同、匹配报价、处理球队选项。试试“预演 3 年 25M 签下 A”。新赛季在“王朝”回看奖项、冠军旗帜和队史纪录。
- **王朝殿堂**在总决赛结束时自动展示奖项和本存档内的冠军旗帜，说“看王朝荣誉”可逐年回看。
- **副总建议**按存档记住建队方向，支持“我想摆烂”“谁最值得交易”“帮我找个3D侧翼”“切特值得续约吗”等问题。按钮、常用指令、预演和本地建议可离线运行。复杂问法可接模型，每次最多调用一次，模型给出的交易和签约先预演。
- **上帝模式**默认关闭。用 `/god` 或“开启上帝模式”，再说“把约基奇的三分调到 95”“无伤病”“清除伤病”“恢复伤病”“撤销上帝操作”。在交易预演中也可以强制成交。随时可说“关闭上帝模式”。

只有当前面板按钮可操作，旧按钮或重启前的按钮会刷新当前进度。图片由进程内的 `@napi-rs/canvas` 生成，随仓库附带 Noto Sans SC、Barlow 字体和 OFL 许可证。图片渲染或发送失败时自动提供可操作的文字版。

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
NBA2K_VISUAL_DIR=reports/visual-verification npx vitest run tests/telegram-career.test.ts --reporter=verbose
npm test
```

`telegram:smoke` 和全周期私聊测试均使用临时 SQLite。全周期测试通过模拟 Telegram 传输调用实际消息处理入口，从 multipart 上传内容提取九张原始 PNG。普通 `npm test` 默认只在内存中验图。旧的 `scripts/mcp-gm-server.ts` 需要独立的 MCP SDK，主项目类型检查排除了这个旧入口。

生产发布前停止 bot，备份 `game.db`、WAL 文件和 `telegram-state.json`，再启动新进程。

## 技术栈

TypeScript, Node.js, SQLite, Drizzle ORM, Vitest, Telegram Bot API
