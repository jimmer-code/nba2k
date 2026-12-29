import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const required = [
  "src/core/index.ts",
  "src/telegram/assistant.ts",
  "src/telegram/bot.ts",
  "src/telegram/game.ts",
  "src/telegram/intent.ts",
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
for (const file of ["src/telegram/assistant.ts", "src/telegram/bot.ts", "src/telegram/game.ts", "scripts/telegram-bot.ts"]) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const source = fs.readFileSync(full, "utf8");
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
