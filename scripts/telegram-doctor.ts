import fs from "node:fs";
import path from "node:path";

type Check = { name: string; ok: boolean; detail: string };

const root = path.resolve(process.env.NBA2K_ROOT ?? process.cwd());
const data = path.resolve(process.env.NBA2K_DATA ?? path.join(root, "data", "nba2k"));
const secrets = path.resolve(process.env.NBA2K_SECRETS ?? path.join(data, "secrets"));
const db = path.resolve(process.env.NBA2K_DB_PATH ?? path.join(data, "game.db"));
const tokenFile = path.resolve(process.env.NBA2K_TELEGRAM_TOKEN_FILE ?? path.join(secrets, "telegram-token.json"));
const ownerFile = path.resolve(process.env.NBA2K_OWNER_FILE ?? path.join(secrets, "telegram-owner.json"));
const modelKeyFile = path.resolve(process.env.NBA2K_MODEL_KEY_FILE ?? path.join(secrets, "magpie.json"));

function check(name: string, ok: boolean, detail: string): Check {
  return { name, ok, detail };
}

function secureFile(file: string) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function hasJsonField(file: string, field: string) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return typeof value[field] === "string" && Boolean(value[field]);
  } catch {
    return false;
  }
}

function directoryReady(dir: string) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

const checks: Check[] = [
  check("root", fs.existsSync(path.join(root, "package.json")), root),
  check("migrations", fs.existsSync(path.join(root, "drizzle")), path.join(root, "drizzle")),
  check("data-directory", directoryReady(data), data),
  check("telegram-token", secureFile(tokenFile) && (hasJsonField(tokenFile, "bot_token") || hasJsonField(tokenFile, "token")), `${tokenFile}（要求 0600）`),
  check("telegram-owner", secureFile(ownerFile) && hasJsonField(ownerFile, "user_id"), `${ownerFile}（要求 0600）`),
  check("model-key", !fs.existsSync(modelKeyFile) || secureFile(modelKeyFile), `${modelKeyFile}（可选，要求 0600）`),
  check("database-parent", directoryReady(path.dirname(db)), path.dirname(db)),
];

const report = { ok: checks.every((item) => item.ok), mode: "standalone-typescript-telegram", root, data, checks };
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
