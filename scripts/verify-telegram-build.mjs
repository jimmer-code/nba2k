import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const required = [
  "src/core/index.ts",
  "src/telegram/assistant.ts",
  "src/telegram/bot.ts",
  "src/telegram/game.ts",
  "src/telegram/intent.ts",
  "src/telegram/players.ts",
  "src/telegram/screens.ts",
  "src/telegram/trade-desk.ts",
  "src/telegram/matches.ts",
  "src/telegram/cards/index.ts",
  "src/telegram/cards/clutch.ts",
  "src/telegram/cards/dynasty.ts",
  "src/telegram/cards/front-office.ts",
  "src/telegram/cards/fonts/BarlowCondensed-BlackItalic.ttf",
  "src/telegram/cards/fonts/BarlowSemiCondensed-Bold.ttf",
  "src/telegram/cards/fonts/NotoSansSC-650.ttf",
  "scripts/telegram-bot.ts",
  "scripts/telegram-doctor.ts",
  "scripts/telegram-smoke.ts",
];
const forbidden = ["integrations/telegram", "integrations/wechat_ilink", "@modelcontextprotocol/sdk", "scripts/mcp-gm-server.ts"];
const errors = [];
for (const file of required) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) errors.push(`${file}: missing`);
}
const modules = fs.readdirSync(path.join(root, "src/telegram"), { recursive: true })
  .filter((file) => file.endsWith(".ts")).map((file) => path.join("src/telegram", file));
for (const file of [...modules, "src/core/index.ts", "scripts/telegram-bot.ts"]) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const source = fs.readFileSync(full, "utf8");
  if (/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:next|react(?:-dom)?)(?:\/|["'])/.test(source)) {
    errors.push(`${file}: production Telegram code imports web runtime`);
  }
  for (const token of forbidden) {
    if (source.includes(token)) errors.push(`${file}: production Telegram code references ${token}`);
  }
}
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (packageJson.dependencies?.["@modelcontextprotocol/sdk"] || packageJson.devDependencies?.["@modelcontextprotocol/sdk"]) {
  errors.push("package.json: MCP SDK remains in the Telegram-only runtime");
}
const result = { ok: errors.length === 0, production: "standalone-typescript-telegram", required, errors };
console.log(JSON.stringify(result, null, 2));
if (errors.length) process.exitCode = 1;
