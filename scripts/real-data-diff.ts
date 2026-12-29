import fs from "node:fs";
import path from "node:path";
import { diffRealPayload, evaluateRealPayloadGate, type RealPayloadDiff } from "../src/data/real-diff";
import { loadRealPayload, REAL_PAYLOAD_PATH, type RealPayload } from "../src/data/real";

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function loadJson(file: string): RealPayload {
  return JSON.parse(fs.readFileSync(file, "utf8")) as RealPayload;
}

function compact(diff: RealPayloadDiff) {
  return {
    teams: {
      added: diff.teams.added.length,
      removed: diff.teams.removed.length,
      changed: diff.teams.changed.length,
    },
    players: {
      added: diff.players.added.length,
      removed: diff.players.removed.length,
      changed: diff.players.changed.length,
      perGameChanged: diff.players.perGameChanged.length,
      contractChanged: diff.players.contractChanged.length,
    },
    draftPicks: {
      added: diff.draftPicks.added.length,
      removed: diff.draftPicks.removed.length,
      changed: diff.draftPicks.changed.length,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const candidatePath = path.resolve(argValue(args, "--candidate") ?? REAL_PAYLOAD_PATH);
  const outPath = argValue(args, "--out");
  const strict = args.includes("--strict");
  const current = loadRealPayload();
  if (!current) throw new Error(`当前真实数据快照不存在：${REAL_PAYLOAD_PATH}`);
  const candidate = loadJson(candidatePath);
  const diff = diffRealPayload(current, candidate);
  const gate = evaluateRealPayloadGate(candidate, diff);
  const report = {
    generatedAt: new Date().toISOString(),
    currentPath: REAL_PAYLOAD_PATH,
    candidatePath,
    strict,
    gate,
    summary: compact(diff),
    diff,
  };

  if (outPath) {
    const target = path.resolve(outPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(report, null, 2) + "\n");
  }
  console.log(JSON.stringify(report, null, 2));
  if (strict && !gate.valid) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(`真实数据更新闸门失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

