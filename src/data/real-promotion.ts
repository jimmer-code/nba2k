import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { diffRealPayload, evaluateRealPayloadGate, type RealPayloadDiff, type RealPayloadGate } from "./real-diff";
import type { RealPayload } from "./real";

export interface RealPayloadPromotionOptions {
  promote?: boolean;
  backupDir?: string;
  now?: Date;
}

export interface RealPayloadPromotionReport {
  targetPath: string;
  candidatePath: string;
  currentSha256: string | null;
  candidateSha256: string;
  backupPath: string | null;
  promoted: boolean;
  gate: RealPayloadGate;
  diff: RealPayloadDiff | null;
}

function readPayload(file: string): RealPayload {
  return JSON.parse(fs.readFileSync(file, "utf8")) as RealPayload;
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
}

/**
 * Validate and optionally atomically promote a candidate snapshot. The
 * candidate is never modified. Promotion always leaves a timestamped copy of
 * the previous target so a failed deployment can roll back one file.
 */
export function promoteRealPayload(
  targetPathInput: string,
  candidatePathInput: string,
  options: RealPayloadPromotionOptions = {},
): RealPayloadPromotionReport {
  const targetPath = path.resolve(targetPathInput);
  const candidatePath = path.resolve(candidatePathInput);
  if (!fs.existsSync(candidatePath)) throw new Error(`候选真实数据不存在：${candidatePath}`);

  const candidate = readPayload(candidatePath);
  const current = fs.existsSync(targetPath) ? readPayload(targetPath) : null;
  const diff = current ? diffRealPayload(current, candidate) : null;
  const gate = evaluateRealPayloadGate(candidate, diff ?? undefined);
  const candidateSha256 = sha256(candidatePath);
  const currentSha256 = fs.existsSync(targetPath) ? sha256(targetPath) : null;
  const report: RealPayloadPromotionReport = {
    targetPath,
    candidatePath,
    currentSha256,
    candidateSha256,
    backupPath: null,
    promoted: false,
    gate,
    diff,
  };

  if (!options.promote || !gate.valid) return report;
  if (targetPath === candidatePath) return report;

  const targetDir = path.dirname(targetPath);
  fs.mkdirSync(targetDir, { recursive: true });
  const backupDir = path.resolve(options.backupDir ?? path.join(targetDir, "backups"));
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const date = options.now ?? new Date();
  const base = path.basename(targetPath);
  const backupStem = path.join(backupDir, `${base}.${stamp(date)}`);
  let backupPath = `${backupStem}.bak`;
  let suffix = 1;
  while (fs.existsSync(backupPath)) backupPath = `${backupStem}.${suffix++}.bak`;
  if (fs.existsSync(targetPath)) fs.copyFileSync(targetPath, backupPath);

  const tempPath = path.join(targetDir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.copyFileSync(candidatePath, tempPath);
    const fd = fs.openSync(tempPath, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, targetPath);
    report.backupPath = fs.existsSync(backupPath) ? backupPath : null;
    report.promoted = true;
    return report;
  } finally {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
  }
}

