import path from "node:path";
import { REAL_PAYLOAD_PATH } from "../src/data/real";
import { promoteRealPayload } from "../src/data/real-promotion";

function value(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function main() {
  const args = process.argv.slice(2);
  const candidate = value(args, "--candidate");
  if (!candidate) throw new Error("必须指定 --candidate <merged-candidate.json>");
  const strict = args.includes("--strict");
  const promote = args.includes("--promote");
  if (promote && !strict) throw new Error("--promote 必须同时使用 --strict");

  const report = promoteRealPayload(
    path.resolve(value(args, "--target") ?? REAL_PAYLOAD_PATH),
    path.resolve(candidate),
    { promote, backupDir: value(args, "--backup-dir") ?? undefined },
  );
  console.log(JSON.stringify(report, null, 2));
  if (!report.gate.valid) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(`真实数据提升失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

