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
  stage?: string;
  production?: {
    label: string;
    values?: [string, string, string, string, string];
  };
}

interface Side {
  team: string;
  assets: (string | { name: string; detail: string })[];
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

interface BoxSide {
  team: string;
  score: number;
  leaders: { name: string; value: number }[];
}

export interface ClutchCard {
  kind: "clutch";
  date: string;
  stage: string;
  series: string;
  home: BoxSide;
  away: BoxSide;
  plays: { clock: string; team: string; name: string; action: string; score: string; swing: string }[];
}

export interface DynastyCard {
  kind: "dynasty";
  season: number;
  champion: string;
  championTeam: string | null;
  fmvp: string;
  mvp: string;
  dpoy: string;
  roy: string;
  allNba: string[];
  team: string;
  titles: number[];
  championTitles: number[];
}

export interface FreeAgencyCard {
  kind: "free_agency";
  team: string;
  date: string;
  salary: number;
  cap: number;
  tax: number;
  firstApron: number;
  secondApron: number;
  exceptions: string[];
  targets: { name: string; position: string; overall: number; price: number; status: string; leading?: boolean }[];
}

export interface RotationCard {
  kind: "rotation_chemistry";
  team: string;
  date: string;
  scheme: string;
  chemistry: number;
  bonus: number;
  payroll: { name: string; amount: number }[];
  rotation: { position: string; name: string; minutes: number; stamina: number; mode: string }[];
}

export interface HonorCard {
  kind: "ring_of_honor";
  team: string;
  name: string;
  titles: number[];
  legends: { name: string; number: number; retired: boolean; reason: string; season: number }[];
}

export type BroadcastCard = FreeAgencyCard | RotationCard | HonorCard | TeamCard | DecisionCard | PlayerCard | TradeCard | BracketCard | LotteryCard | ClutchCard | DynastyCard;
