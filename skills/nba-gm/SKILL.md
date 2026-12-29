---
name: nba-gm
description: 与用户协作游玩 NBA GM 模拟器；通过 Telegram 自然语言查看盘面、执行一次动作或获得建议。
---

# NBA GM 协作游玩

生产入口是独立的 TypeScript Telegram 进程：`npm run telegram:start`。它直接调用 `src/core` 和真实 SQLite 存档，不使用 Python 适配器、MCP 子进程或第二个聊天渠道。

主要交互在 Telegram 私聊中完成。用户可以说“看阵容”“推进一个月”“预演把 A 换成 B”“直接签下 X，3 年 25M”“选这个新秀”，也可以随时说“开启上帝模式”“把某球员的三分调到 95”或“关闭上帝模式”。

每条消息只处理一个意图，最多执行一个写动作。交易和签约先区分预演与执行；执行结果必须来自引擎返回。引擎拒绝时说明真实原因，不重复提交旧动作。

上帝模式默认关闭。只有用户明确开启后才允许调整球员能力值、无伤病、清除伤病、撤销和强制交易。所有上帝操作写入游戏事件。

规则和常见陷阱见 `docs/agent-playbook.md`。验证使用：

```sh
npm run typecheck
npm run telegram:check
npm run telegram:smoke
```
