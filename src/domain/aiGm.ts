// AI GM brain: team phase classification, risk profiles, roster management
// decisions in offseason (re-signings, AI signings). Rule-based only.

import type { TeamPhase } from "./types";

export interface AiGmProfile {
  phase: TeamPhase;
  risk: number; // 0-1: higher = more willing to gamble on upside
  description: string;
  priorities: string[];
}

export interface TeamPhaseInputs {
  avgOverall: number;
  avgAge: number;
  wins: number;
  gamesPlayed: number;
  picksOwned: number;
  /** Relative strength rank, 1 = strongest. Fresh real-data saves provide it. */
  rank?: number;
  leagueSize?: number;
  top1Overall?: number;
  top3Overall?: number;
  top8Overall?: number;
  starCount?: number;
  youngCore?: number;
}

/**
 * Convert a roster and standings snapshot into a GM direction. Absolute
 * ratings are deliberately only a floor: imported real rosters share a
 * compressed rating scale, so league-relative rank decides who is actually
 * in the title race. Age and future assets then separate a young competitor
 * from a true rebuild instead of treating every strong roster as win-now.
 */
export function classifyTeamProfile(input: TeamPhaseInputs): AiGmProfile {
  const leagueSize = Math.max(2, input.leagueSize ?? 30);
  const rank = input.rank ?? (
    input.avgOverall >= 82 ? 3 : input.avgOverall >= 78 ? Math.ceil(leagueSize * 0.3) : input.avgOverall >= 74 ? Math.ceil(leagueSize * 0.55) : Math.ceil(leagueSize * 0.8)
  );
  const winPct = input.gamesPlayed > 0 ? input.wins / input.gamesPlayed : null;
  const top3 = input.top3Overall ?? input.avgOverall;
  const top8 = input.top8Overall ?? input.avgOverall;
  const top1 = input.top1Overall ?? top3;
  const stars = input.starCount ?? (top3 >= 84 ? 2 : top3 >= 80 ? 1 : 0);
  const youngCore = input.youngCore ?? 0;
  const topSix = rank <= Math.max(5, Math.ceil(leagueSize * 0.2));
  const topHalf = rank <= Math.ceil(leagueSize * 0.5);
  const hot = winPct != null && input.gamesPlayed >= 20 && winPct >= 0.62;
  const cold = winPct != null && input.gamesPlayed >= 20 && winPct <= 0.35;

  // A top-six core is a contender. A very strong top end can also qualify a
  // team just outside that group, which keeps Denver-style superstar teams
  // from being mislabeled as ordinary playoff teams.
  const contender =
    (topSix && top3 >= 82 && top8 >= 76) ||
    (rank <= Math.ceil(leagueSize * 0.27) && top3 >= 85 && top8 >= 78) ||
    (rank <= Math.ceil(leagueSize * 0.4) && top1 >= 89 && top8 >= 79) ||
    (hot && rank <= Math.ceil(leagueSize * 0.4) && top3 >= 82);
  const strongCore = top1 >= 88 && top3 >= 84 && rank <= Math.ceil(leagueSize * 0.68);

  // Bottom-third teams with multiple future firsts, a young core, or a cold
  // record are accumulating assets. This prevents a tanking team with one
  // good player from pretending to be a fringe playoff buyer.
  const rebuilding = !contender && !strongCore && (
    rank >= Math.ceil(leagueSize * 0.7) ||
    (rank >= Math.ceil(leagueSize * 0.5) && input.picksOwned >= 4 && youngCore >= 3) ||
    (rank >= Math.ceil(leagueSize * 0.5) && input.avgAge <= 25.2 && stars === 0) ||
    (cold && rank >= Math.ceil(leagueSize * 0.5))
  );

  if (contender) {
    return {
      phase: "CONTENDER",
      risk: 0.28,
      description: "争冠窗口：用未来资产换即战力，保护核心和年轻高潜",
      priorities: ["即战力首发", "季后赛轮换", "不动核心球星"],
    };
  }
  if (rebuilding) {
    return {
      phase: "REBUILD",
      risk: input.picksOwned >= 4 || youngCore >= 3 ? 0.82 : 0.68,
      description: input.picksOwned >= 4
        ? "重建期：囤积选秀权，出售老将和到期合同"
        : "资产积累期：培养年轻人，清理长期薪资",
      priorities: ["未来首轮", "24岁以下球员", "薪资空间"],
    };
  }
  if (strongCore || topHalf || (winPct != null && winPct >= 0.52)) {
    return {
      phase: "PLAYOFF",
      risk: 0.48,
      description: "季后赛窗口：补短板但不透支未来，首轮签有限开放",
      priorities: ["位置补强", "可控合同", "保留核心轮换"],
    };
  }
  return {
    phase: "BUBBLE",
    risk: 0.66,
    description: "附加赛边缘：低成本试错，等待明确方向",
    priorities: ["年轻轮换", "低成本升级", "保护未来资产"],
  };
}

export function classifyTeamPhase(avgOverall: number, avgAge: number, wins: number, gamesPlayed: number, picksOwned: number): AiGmProfile {
  return classifyTeamProfile({ avgOverall, avgAge, wins, gamesPlayed, picksOwned });
}

/** Role assignment by overall ranking within roster. */
export function assignRoles(sortedOverall: { id: string; overall: number }[]): Record<string, string> {
  const out: Record<string, string> = {};
  sortedOverall.forEach((p, i) => {
    if (i === 0 && p.overall >= 86) out[p.id] = "STAR";
    else if (i === 1 && p.overall >= 84) out[p.id] = "STAR";
    else if (i < 5) out[p.id] = "STARTER";
    else if (i === 5 && p.overall >= 79) out[p.id] = "SIXTH_MAN";
    else if (i < 10) out[p.id] = "ROTATION";
    else out[p.id] = "BENCH";
  });
  return out;
}
