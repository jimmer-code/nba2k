import type { GmTactics } from "./types";
import type { LeaguePlayer } from "./sim/season";

export const schemes = {
  space: { label: "五外空间", tactics: { pace: "fast", defense: "perimeter", rotation: "balanced" } },
  grit: { label: "铁血防守", tactics: { pace: "slow", defense: "perimeter", rotation: "deep" } },
  seven: { label: "七秒跑轰", tactics: { pace: "fast", defense: "balanced", rotation: "tight" } },
  twin: { label: "双塔内线", tactics: { pace: "slow", defense: "paint", rotation: "balanced" } },
} satisfies Record<string, { label: string; tactics: GmTactics }>;

export type Scheme = keyof typeof schemes;
export type LoadMode = "push" | "normal" | "manage";

export function activeScheme(career?: { scheme?: Scheme; tactics: GmTactics }): Scheme | null {
  if (!career?.scheme || !Object.hasOwn(schemes, career.scheme)) return null;
  const { pace, defense, rotation } = schemes[career.scheme].tactics;
  const current = career.tactics;
  return current.pace === pace && current.defense === defense && current.rotation === rotation ? career.scheme : null;
}

type FitPlayer = Pick<LeaguePlayer, "position" | "ratings">;

export function schemeBonus(scheme: Scheme | null, roster: FitPlayer[], overall: number) {
  if (!scheme || roster.length < 5) return 0;
  const core = [...roster].sort((a, b) => b.ratings.overall - a.ratings.overall).slice(0, 7);
  const average = (players: FitPlayer[], score: (p: FitPlayer["ratings"]) => number) =>
    players.reduce((total, p) => total + score(p.ratings), 0) / players.length;
  let fit: number;
  switch (scheme) {
    case "space":
      fit = average(core, r => r.threePoint);
      break;
    case "grit":
      fit = average(core, r => (r.perimeterD + r.interiorD) / 2);
      break;
    case "seven":
      fit = core.length === 7 ? average(core, r => (r.playmaking + r.finishing) / 2) : 50;
      break;
    case "twin": {
      const bigs = core.filter(p => p.position === "C" || p.position === "PF").slice(0, 2);
      fit = bigs.length === 2 ? average(bigs, r => (r.rebounding + r.interiorD) / 2) : 50;
      break;
    }
  }
  return Math.max(-4, -overall, Math.min(8, 100 - overall, Math.round((fit - 58) / 3)));
}
