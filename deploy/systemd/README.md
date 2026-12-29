# Standalone Telegram deployment

The production bot is one Node.js process. It polls Telegram directly, calls `src/core` in the same process, and stores the game in `NBA2K_DB_PATH`. There is no AstrBot, Python adapter, MCP child process, second channel, or extra listener.

Install the service and environment file:

```sh
sudo install -d -m 0755 /etc/nba2k
sudo install -m 0644 deploy/systemd/nba2k-telegram.service /etc/systemd/system/nba2k-telegram.service
sudo install -m 0600 deploy/systemd/nba2k-telegram.env.example /etc/nba2k/nba2k-telegram.env
sudo systemctl daemon-reload
sudo systemctl enable --now nba2k-telegram
```

Create these 0600 JSON files before starting the service:

```json
{"bot_token":"..."}
```

```json
{"user_id":"..."}
```

Run `npm run telegram:doctor`, `npm run telegram:check` and `npm run telegram:smoke` from the project root. The smoke test always uses a temporary database.

The real-data refresh timer may keep using `nba2k-real-data-update.service`; both units take `/srv/nba2k-data/telegram.lock` before touching the data directory. Stop `nba2k-telegram` before copying or restoring `game.db` and `telegram-state.json`.
