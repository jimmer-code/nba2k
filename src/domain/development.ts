import { rngFor } from "./rng";
import type { DevelopmentProfile } from "./types";

/** A scout's estimate is evidence about talent, not the talent itself. */
export function createDevelopmentProfile(seed: number, identity: string, age: number, overall: number, projection: number): DevelopmentProfile {
  const rng = rngFor(seed, `development-profile:${identity}`);
  let ceiling = Math.round(projection + rng.gauss(-1, 5.5));
  let breakoutAge: number | null = null;
  if (rng.chance(0.16)) {
    ceiling = overall + rng.int(0, 6);
  } else if (rng.chance(0.025)) {
    ceiling = Math.max(ceiling, rng.int(85, 96));
    breakoutAge = Math.max(age + 1, rng.int(22, 25));
  }
  return {
    ceiling: Math.max(overall, Math.min(97, ceiling)),
    peakAge: Math.max(age, breakoutAge == null ? rng.int(26, 29) : breakoutAge + rng.int(4, 5)),
    growthRate: breakoutAge == null ? rng.float(0.7, 1.25) : rng.float(1, 1.4),
    breakoutAge,
  };
}
