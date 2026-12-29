import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, PngFilter, type SKRSContext2D } from "@napi-rs/canvas";

export const width = 1080;
export const margin = 48;
export const edge = width - margin;
export const paper = "#f6f8ff";
export const ink = "#0b101a";
export const slate = "#151f30";
export const line = "#314057";
export const muted = "#b3c2d7";
export const gain = "#60edbc";
export const loss = "#ff767b";
export const gold = "#ffca5a";

// Bright foreground + deep team field, so the lettering works on both dark and light jerseys.
const colors: Record<string, [string, string]> = {
  ATL: ["#ff7277", "#9d102e"], BOS: ["#49edaa", "#006642"], BKN: ["#ecf3ff", "#49556a"],
  CHA: ["#57e5ea", "#422670"], CHI: ["#ff6b78", "#a2082e"], CLE: ["#ffc668", "#801536"],
  DAL: ["#6bd3ff", "#064888"], DEN: ["#ffce52", "#16457c"], DET: ["#fa7681", "#183e94"],
  GSW: ["#ffda52", "#1749b7"], HOU: ["#ff6976", "#a40837"], IND: ["#ffd357", "#134a83"],
  LAC: ["#ff7888", "#183b78"], LAL: ["#ffce49", "#582899"], MEM: ["#a6c9ff", "#274c88"],
  MIA: ["#ff8089", "#930539"], MIL: ["#a5ed82", "#07583f"], MIN: ["#a5eb55", "#15567c"],
  NOP: ["#ffd08b", "#80344b"], NYK: ["#ff9b54", "#124fb1"], OKC: ["#5fd0ff", "#0659a7"],
  ORL: ["#66cfff", "#174d95"], PHI: ["#72b9ff", "#164ab4"], PHX: ["#ff995d", "#542488"],
  POR: ["#ff7368", "#921630"], SAC: ["#d2aaff", "#582e97"], SAS: ["#d9edff", "#46566a"],
  TOR: ["#ff6b83", "#a0113a"], UTA: ["#ffed67", "#442976"], WAS: ["#ff8391", "#203f71"],
};

export function abbr(id: string) {
  return id.slice(id.lastIndexOf(":") + 1).toUpperCase();
}

export function kit(team: string) {
  const [accent, field] = colors[abbr(team)] ?? ["#8cd8ff", "#27598c"];
  return { accent, field };
}

export function mood(value: number) {
  return value < 40 ? loss : value < 60 ? gold : gain;
}

export function money(value: number) {
  return value.toFixed(2) + "M";
}

const faces = {
  body: "Roster, CourtCN",
  display: "Score, CourtCN",
};
type Face = keyof typeof faces;
type Alignment = "left" | "center" | "right";

// SIL OFL fonts from google/fonts (ofl/barlowcondensed, barlowsemicondensed,
// notosanssc). The Chinese face is a static wght=650 instance, with its full cmap.
function registerFonts() {
  for (const [alias, file] of [
    ["Roster", "BarlowSemiCondensed-Bold.ttf"],
    ["Score", "BarlowCondensed-BlackItalic.ttf"],
    ["CourtCN", "NotoSansSC-650.ttf"],
  ]) {
    const path = fileURLToPath(new URL("./fonts/" + file, import.meta.url));
    if (!GlobalFonts.has(alias) && !GlobalFonts.registerFromPath(path, alias)) {
      throw new Error("无法加载转播字体 " + file);
    }
  }
}

registerFonts();
const measure = createCanvas(1, 1).getContext("2d");
// Rendering is synchronous. Reuse one native surface so its pixel storage is
// released on resize instead of waiting for the JS collector between frames.
const surface = createCanvas(width, 1);

function font(size: number, face: Face) {
  return size + "px " + faces[face];
}

// Keep names together where possible. Fall back to a new line before reducing
// the whole entry below a readable size. Split only oversized words by code point.
export function lines(value: string, maxWidth: number, size: number, face: Face = "body") {
  measure.font = font(size, face);
  const result: string[] = [];
  for (const paragraph of value.normalize().split(/\r?\n/)) {
    let row = "";
    for (const token of paragraph.match(/(?:[\p{Script=Latin}\p{M}\d.’'%-]+|\s+|.)[，。！？、：；）】”]*/gu) ?? []) {
      if (measure.measureText(row + token).width <= maxWidth) {
        row += token;
        continue;
      }
      if (row.trim()) result.push(row.trim());
      row = token.trimStart();
      if (measure.measureText(row).width <= maxWidth) continue;
      row = "";
      for (const char of token) {
        if (measure.measureText(row + char).width > maxWidth) {
          result.push(row);
          row = "";
        }
        row += char;
      }
    }
    if (row.trim()) result.push(row.trim());
  }
  return result;
}

export class Board {
  readonly ctx: SKRSContext2D;

  constructor(height: number, title: string, detail: string, accent: string, detailColor = muted) {
    if (height > 8192) throw new RangeError("转播卡内容过长");
    surface.height = height;
    this.ctx = surface.getContext("2d");
    this.rect(0, 0, width, height, ink);
    this.rect(0, 0, width, 88, slate);
    this.ball(72, 44, 23, accent);
    this.text(title, 116, 44, 41, paper, 380);
    this.text(detail, edge, 44, 36, detailColor, 520, "right");
    this.rect(0, height - 8, width, 8, accent);
  }

  png() {
    return this.ctx.canvas.encodeSync("png", { compressionLevel: 3, filters: PngFilter.Sub });
  }

  rect(x: number, y: number, w: number, h: number, color: string) {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(x, y, w, h);
  }

  // Align the actual ink, including italic overhang and mixed Latin / CJK ascenders.
  text(value: string | number, x: number, y: number, size: number, color: string,
       maxWidth: number, align: Alignment = "left", face: Face = "body") {
    const ctx = this.ctx;
    const label = String(value).normalize();
    ctx.font = font(size, face);
    const metrics = ctx.measureText(label);
    const scale = Math.min(1, maxWidth / (metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight || 1));
    const offset = align === "center" ? (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2
      : align === "right" ? -metrics.actualBoundingBoxRight : metrics.actualBoundingBoxLeft;
    ctx.save();
    ctx.translate(x, Math.round(y + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2));
    ctx.scale(scale, 1);
    ctx.fillStyle = color;
    ctx.fillText(label, offset, 0);
    ctx.restore();
  }

  polygon(color: string, ...coordinates: number[]) {
    const ctx = this.ctx;
    ctx.beginPath();
    for (let i = 0; i < coordinates.length; i += 2) ctx.lineTo(coordinates[i], coordinates[i + 1]);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  ball(x: number, y: number, radius: number, color: string) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.5);
    ctx.scale(radius, radius);
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, 2 * Math.PI);
    ctx.moveTo(0, -1);
    ctx.lineTo(0, 1);
    ctx.moveTo(-1, 0);
    ctx.lineTo(1, 0);
    for (const sign of [-1, 1]) {
      ctx.moveTo(sign * 0.7, -0.7);
      ctx.quadraticCurveTo(0, 0, sign * 0.7, 0.7);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.12;
    ctx.stroke();
    ctx.restore();
  }

  // A cropped half court, with a slanted sideline and a separate scoring field.
  court(y: number, height: number, team: string, split: number) {
    const { ctx } = this;
    const { accent, field } = kit(team);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y, width, height);
    ctx.clip();
    const wash = ctx.createLinearGradient(0, y, width, y + height);
    wash.addColorStop(0, field);
    wash.addColorStop(1, ink);
    ctx.fillStyle = wash;
    ctx.fillRect(0, y, width, height);
    ctx.save();
    ctx.translate(split - 70, y + height / 2);
    ctx.transform(1, 0, -0.29, 1, 0, 0);
    ctx.strokeStyle = "#ffffff20";
    ctx.lineWidth = 4;
    ctx.strokeRect(-155, -79, 211, 158);
    ctx.beginPath();
    ctx.arc(-155, 0, 79, 0, Math.PI * 2);
    ctx.moveTo(0, -239);
    ctx.arc(0, 0, 239, -Math.PI / 2, -Math.PI * 1.5, true);
    ctx.stroke();
    ctx.restore();
    const bottom = y + height;
    const cut = split - Math.min(80, height * 0.29);
    this.polygon("#09101aec", split, y, width, y, width, bottom, cut, bottom);
    this.polygon(accent, split - 9, y, split, y, cut, bottom, cut - 9, bottom);
    this.polygon(accent + "66", split - 30, y, split - 16, y, cut - 16, bottom, cut - 30, bottom);
    ctx.restore();
  }

  crest(team: string, x: number, y: number, w: number) {
    const { accent, field } = kit(team);
    this.ctx.save();
    this.ctx.translate(x, y);
    this.ctx.scale(w / 160, w / 160);
    this.polygon(accent, -70, -64, 80, -64, 60, 32, -12, 68, -74, 32);
    this.polygon(ink, -62, -56, 70, -56, 52, 26, -12, 57, -66, 26);
    this.polygon(field, -60, 20, 47, 20, -12, 50);
    this.polygon(accent, -39, 20, 28, 20, -10, 35);
    this.text(abbr(team), 1, -14, 69, paper, 114, "center", "display");
    this.ctx.restore();
  }
}
