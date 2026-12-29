import type { SeriesState } from "../../domain/sim/season";
import type { Conference, PlayerRatings } from "../../domain/types";

export interface TeamCard {
  kind: "team";
  team: string;
  name: string;
  date: string;
  phase: string;
  wins: number;
  losses: number;
  conference: Conference;
  rank: number;
  trust: number;
  chemistry: number;
  goal: string;
  salary: number;
  cap: number;
  firstApron: number;
  secondApron: number;
  form: ("W" | "L")[];
  starters: { position: string; name: string; overall: number }[];
}

export interface DecisionCard {
  kind: "decision";
  team: string;
  date: string;
  trust: number;
  chemistry: number;
  title: string;
  body: string;
  choices: { label: string; effect: string }[];
}

export interface PlayerCard {
  kind: "player";
  team: string;
  name: string;
  position: string;
  age: number;
  contract: string;
  status: string;
  ratings: PlayerRatings;
  morale: number | null;
  personality: string;
  tags: string[];
}

interface Side {
  team: string;
  assets: string[];
  outgoing: number;
  incoming: number;
  powerDelta: number;
}

export interface TradeCard {
  kind: "trade";
  left: Side;
  right: Side;
  legal: boolean;
  matched: boolean;
  risk: string;
  feedback: string;
}

export interface BracketCard {
  kind: "bracket";
  season: number;
  team: string;
  series: SeriesState[];
}

export interface LotteryCard {
  kind: "lottery";
  year: number;
  team: string;
  order: { pickNumber: number; holderTeamId: string; originalTeamId?: string }[];
  revealed: number;
}

export type BroadcastCard = TeamCard | DecisionCard | PlayerCard | TradeCard | BracketCard | LotteryCard;
