import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

const data = path.resolve(process.env.NBA2K_DATA ?? path.join(root, "data", "nba2k"));
process.env.NBA2K_DATA = data;
process.env.NBA2K_DB_PATH ??= path.join(data, "game.db");
process.env.NBA2K_MIGRATIONS_PATH ??= path.join(root, "drizzle");
process.env.NBA2K_TELEGRAM_STATE_PATH ??= path.join(data, "telegram-state.json");

(async () => {
  const { TelegramBot, loadTelegramConfig } = await import("../src/telegram/bot");
  const config = loadTelegramConfig();
  const bot = new TelegramBot(config);
  process.once("SIGINT", () => bot.stop());
  process.once("SIGTERM", () => bot.stop());
  await bot.run();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
