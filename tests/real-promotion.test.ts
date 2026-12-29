import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadRealPayload } from "@/data/real";
import { promoteRealPayload } from "@/data/real-promotion";

function writePayload(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value));
}

describe("real payload promotion", () => {
  it("promotes only after the gate and leaves a rollback copy", () => {
    const tmp = fs.mkdtempSync(path.join("/tmp", "nba2k-promote-"));
    const target = path.join(tmp, "target.json");
    const candidate = path.join(tmp, "candidate.json");
    const backupDir = path.join(tmp, "backups");
    const current = loadRealPayload()!;
    writePayload(target, current);
    const next = JSON.parse(JSON.stringify(current));
    next.teams[0].name = `${next.teams[0].name} 更新`;
    writePayload(candidate, next);

    const report = promoteRealPayload(target, candidate, {
      promote: true,
      backupDir,
      now: new Date("2026-10-23T12:34:56.000Z"),
    });
    expect(report.gate.valid).toBe(true);
    expect(report.promoted).toBe(true);
    expect(report.backupPath).toBe(path.join(backupDir, "target.json.20261023123456.bak"));
    expect(JSON.parse(fs.readFileSync(target, "utf8")).teams[0].name).toContain("更新");
    expect(JSON.parse(fs.readFileSync(report.backupPath!, "utf8")).teams[0].name).toBe(current.teams[0].name);
    expect(fs.existsSync(candidate)).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("does not replace a target when strict validation fails", () => {
    const tmp = fs.mkdtempSync(path.join("/tmp", "nba2k-promote-invalid-"));
    const target = path.join(tmp, "target.json");
    const candidate = path.join(tmp, "candidate.json");
    const current = loadRealPayload()!;
    writePayload(target, current);
    const invalid = JSON.parse(JSON.stringify(current));
    invalid.teams.pop();
    writePayload(candidate, invalid);

    const report = promoteRealPayload(target, candidate, { promote: true });
    expect(report.gate.valid).toBe(false);
    expect(report.promoted).toBe(false);
    expect(JSON.parse(fs.readFileSync(target, "utf8")).teams).toHaveLength(30);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

