import { describe, expect, it } from "vitest";
import { MemoryStateStore } from "../src/indexer/store.js";
import { Projection } from "../src/ledger/projection.js";
import type { IndexedEvent, LedgerCheckpoint, RawChainEvent } from "../src/types/index.js";
import { FakeLedgerSource, LAST_LEDGER, makeIndexer, streamEvents } from "./helpers/fake-ledger.js";

const DEFAULT_SEED = 0x2026_0022;
const MAIN_TRIALS = 240;
const MULTI_REORG_TRIALS = 80;

export function resolveSeed(envValue = process.env["PROPERTY_SEED"]): number {
  if (!envValue) return DEFAULT_SEED;
  const parsed = envValue.startsWith("0x") ? Number.parseInt(envValue, 16) : Number.parseInt(envValue, 10);
  return Number.isFinite(parsed) ? parsed >>> 0 : DEFAULT_SEED;
}

/** Deterministic 32-bit Mulberry32 PRNG for reproducible CI runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randInt = (rng: () => number, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1));

const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[randInt(rng, 0, items.length - 1)]!;

export async function withSeedContext<T>(
  seed: number,
  trial: number,
  detail: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const tag = `[reorg-property failure] PROPERTY_SEED=0x${seed.toString(16).padStart(8, "0")} (${seed}) trial=${trial} ${detail}`;
    // Print seed explicitly so CI logs always display the reproduction command on failure.
    console.error(tag);
    if (err instanceof Error) {
      err.message = `${tag}\n${err.message}`;
      throw err;
    }
    throw new Error(`${tag}\n${String(err)}`, { cause: err });
  }
}

const snapModel = (p: Projection): string => JSON.stringify(p.snapshot());

interface GeneratedHistory {
  maxCheckpoints: number;
  pageSize: number;
  tipSteps: number[];
  forkMode: "shallow" | "at_oldest" | "deeper_than_all" | "mid_ring";
  pruneMode: "none" | "random_gaps" | "all_null" | "old_pruned_tip_live";
}

function generateHistory(rng: () => number): GeneratedHistory {
  const maxCheckpoints = pick(rng, [1, 2, 3, 4, 5, 8, 12, 20] as const);
  const pageSize = pick(rng, [1, 2, 3, 5, 9, 20, 50] as const);
  const stepCount = randInt(rng, Math.max(2, maxCheckpoints), Math.min(28, maxCheckpoints * 3 + 4));
  const maxTip = LAST_LEDGER + randInt(rng, 0, 18);
  const rawSteps = new Set<number>();
  for (let i = 0; i < stepCount; i++) rawSteps.add(randInt(rng, 101, maxTip));
  rawSteps.add(maxTip);
  const tipSteps = [...rawSteps].sort((a, b) => a - b);
  const forkMode = pick(rng, ["shallow", "at_oldest", "deeper_than_all", "mid_ring"] as const);
  const pruneMode = pick(rng, ["none", "random_gaps", "all_null", "old_pruned_tip_live"] as const);
  return { maxCheckpoints, pageSize, tipSteps, forkMode, pruneMode };
}

function chooseForkLedger(rng: () => number, cps: readonly LedgerCheckpoint[], mode: GeneratedHistory["forkMode"]): number {
  const oldest = cps[0]!;
  const newest = cps[cps.length - 1]!;
  if (mode === "at_oldest") return oldest.ledger;
  if (mode === "deeper_than_all") return randInt(rng, 100, oldest.ledger);
  if (oldest.ledger === newest.ledger) return oldest.ledger;
  if (mode === "shallow") return randInt(rng, Math.max(oldest.ledger + 1, newest.ledger - 2), newest.ledger);
  return randInt(rng, oldest.ledger + 1, newest.ledger);
}

function chooseUnverifiable(
  rng: () => number,
  cps: readonly LedgerCheckpoint[],
  mode: GeneratedHistory["pruneMode"],
): Set<number> {
  const out = new Set<number>();
  if (mode === "none") return out;
  if (mode === "all_null") {
    for (const cp of cps) out.add(cp.ledger);
    return out;
  }
  if (mode === "old_pruned_tip_live") {
    const keepLive = Math.max(1, randInt(rng, 1, Math.max(1, Math.ceil(cps.length / 2))));
    for (let i = 0; i < cps.length - keepLive; i++) out.add(cps[i]!.ledger);
    return out;
  }
  for (const cp of cps) {
    if (rng() < 0.45) out.add(cp.ledger);
  }
  return out;
}

async function buildNoForkReference(allEvents: RawChainEvent[], maxTip: number): Promise<readonly IndexedEvent[]> {
  const ref = makeIndexer(new FakeLedgerSource(allEvents, maxTip), { pageSize: 50, maxCheckpoints: 64 });
  await ref.catchUp();
  return ref.events;
}

describe("property: reorg detection and checkpoint pruning", () => {
  const baseSeed = resolveSeed();
  const canonicalRaw = streamEvents();

  it(`satisfies rollback prefix, checkpoint cap, projection replay, and REORG_TOO_DEEP across ${MAIN_TRIALS} generated histories (seed=0x${baseSeed.toString(16)})`, async () => {
    const rng = mulberry32(baseSeed);
    const maxObservedTip = LAST_LEDGER + 25;
    const referenceEvents = await buildNoForkReference(canonicalRaw, maxObservedTip);

    let rolledBackCases = 0;
    let tooDeepCases = 0;
    let prunedNoOpCases = 0;

    for (let trial = 0; trial < MAIN_TRIALS; trial++) {
      const h = generateHistory(rng);
      await withSeedContext(
        baseSeed,
        trial,
        `maxCp=${h.maxCheckpoints} pageSize=${h.pageSize} forkMode=${h.forkMode} pruneMode=${h.pruneMode}`,
        async () => {
          const store = new MemoryStateStore();
          const src = new FakeLedgerSource([], 100);
          const ix = makeIndexer(src, { maxCheckpoints: h.maxCheckpoints, pageSize: h.pageSize }, store);

          let fedUpTo = 99;
          for (const stepTip of h.tipSteps) {
            const batch = canonicalRaw.filter((e) => e.ledger > fedUpTo && e.ledger <= stepTip);
            if (batch.length > 0) src.add(batch);
            src.setTip(stepTip);
            fedUpTo = stepTip;
            await ix.catchUp();
            const mid = store.load()!;
            expect(mid.checkpoints.length).toBeLessThanOrEqual(h.maxCheckpoints);
            for (let j = 1; j < mid.checkpoints.length; j++) {
              expect(mid.checkpoints[j - 1]!.ledger).toBeLessThan(mid.checkpoints[j]!.ledger);
            }
          }

          const beforeState = store.load()!;
          const beforeCps = beforeState.checkpoints;
          expect(beforeCps.length).toBeGreaterThan(0);
          expect(beforeCps.length).toBeLessThanOrEqual(h.maxCheckpoints);

          const forkLedger = chooseForkLedger(rng, beforeCps, h.forkMode);
          const unverifiable = chooseUnverifiable(rng, beforeCps, h.pruneMode);

          src.unverifiable = unverifiable;
          src.fork(forkLedger, []);
          src.holdEventsOnce = true;

          const tickRes = await ix.tick();
          const afterState = store.load()!;
          expect(afterState.checkpoints.length).toBeLessThanOrEqual(h.maxCheckpoints);

          const verifiableDiverged = beforeCps.filter(
            (cp) => cp.ledger >= forkLedger && !unverifiable.has(cp.ledger),
          );
          const verifiableAncestors = beforeCps.filter(
            (cp) => cp.ledger < forkLedger && !unverifiable.has(cp.ledger),
          );

          if (verifiableDiverged.length === 0) {
            prunedNoOpCases++;
            expect(tickRes.reorged).toBe(false);
            expect(ix.faults).toHaveLength(0);
            expect(afterState.events).toEqual(beforeState.events);
            expect(snapModel(ix.model)).toBe(snapModel(Projection.replay(afterState.events)));
          } else if (verifiableAncestors.length > 0) {
            rolledBackCases++;
            const ancestor = verifiableAncestors[verifiableAncestors.length - 1]!;
            const ancIdx = beforeCps.findIndex((c) => c.ledger === ancestor.ledger);
            const expectedPrefix = referenceEvents.filter((e) => e.ledger <= ancestor.ledger);

            expect(tickRes.reorged).toBe(true);
            expect(ix.faults).toHaveLength(0);
            expect(ix.status).not.toBe("RECONCILING");
            expect(afterState.reorgCount).toBe(1);
            expect(afterState.scannedThrough).toBe(ancestor.ledger);
            expect(afterState.checkpoints).toEqual(beforeCps.slice(0, ancIdx + 1));
            expect(afterState.events).toEqual(referenceEvents.slice(0, expectedPrefix.length));
            expect(afterState.events).toEqual(expectedPrefix);
            expect(afterState.cursor).toBe(expectedPrefix.at(-1)?.id ?? null);
            expect(snapModel(ix.model)).toBe(snapModel(Projection.replay(afterState.events)));
          } else {
            tooDeepCases++;
            expect(tickRes.reorged).toBe(false);
            expect(ix.status).toBe("RECONCILING");
            expect(ix.faults).toHaveLength(1);
            expect(ix.faults[0]!.code).toBe("REORG_TOO_DEEP");
            // Halted indexer never advances on subsequent ticks.
            const nextRes = await ix.tick();
            expect(nextRes.ingested).toBe(0);
            expect(ix.status).toBe("RECONCILING");
          }
        },
      );
    }

    // Sanity check that the generator covered all three reorg regimes in the 240 runs.
    expect(rolledBackCases).toBeGreaterThan(40);
    expect(tooDeepCases).toBeGreaterThan(40);
    expect(prunedNoOpCases).toBeGreaterThan(20);
  });

  it(`handles ${MULTI_REORG_TRIALS} generated back-to-back reorg histories before catch-up completes`, async () => {
    const rng = mulberry32((baseSeed ^ 0x9e37_79b9) >>> 0);
    const fullRef = await buildNoForkReference(canonicalRaw, LAST_LEDGER + 10);

    for (let trial = 0; trial < MULTI_REORG_TRIALS; trial++) {
      const maxCheckpoints = pick(rng, [2, 3, 4, 6, 10] as const);
      const pageSize = pick(rng, [1, 2, 3, 4] as const);
      await withSeedContext(
        baseSeed,
        trial,
        `multi-reorg maxCp=${maxCheckpoints} pageSize=${pageSize}`,
        async () => {
          const store = new MemoryStateStore();
          const src = new FakeLedgerSource(canonicalRaw, LAST_LEDGER + 4);
          const ix = makeIndexer(src, { maxCheckpoints, pageSize }, store);
          await ix.catchUp();

          const cps1 = store.load()!.checkpoints;
          const oldest1 = cps1[0]!;
          const newest1 = cps1[cps1.length - 1]!;
          const fork1 = oldest1.ledger < newest1.ledger
            ? randInt(rng, oldest1.ledger + 1, newest1.ledger)
            : oldest1.ledger;

          // First fork: replace post-fork1 events with canonical stream, then tick partway (1-2 ticks)
          // so the second fork arrives before catch-up finishes.
          src.fork(fork1, canonicalRaw.filter((e) => e.ledger >= fork1));
          const partialTicks = randInt(rng, 1, 2);
          for (let t = 0; t < partialTicks; t++) {
            await ix.tick();
            const s = store.load()!;
            expect(s.checkpoints.length).toBeLessThanOrEqual(maxCheckpoints);
            if (ix.faults.length === 0) {
              expect(snapModel(ix.model)).toBe(snapModel(Projection.replay(s.events)));
            }
          }

          if (ix.faults.length > 0) {
            expect(ix.faults.map((f) => f.code)).toEqual(["REORG_TOO_DEEP"]);
            return;
          }

          // Second fork arrives mid-recovery, either deeper, equal, or shallower than current progress.
          const cps2 = store.load()!.checkpoints;
          const fork2 = cps2.length > 0
            ? randInt(rng, Math.max(100, cps2[0]!.ledger - 1), cps2[cps2.length - 1]!.ledger)
            : fork1;
          const keepOnSecondBranch = rng() < 0.5;
          const branch2Events = keepOnSecondBranch ? canonicalRaw.filter((e) => e.ledger >= fork2) : [];
          src.fork(fork2, branch2Events);
          await ix.catchUp();

          const finalState = store.load()!;
          expect(finalState.checkpoints.length).toBeLessThanOrEqual(maxCheckpoints);
          if (ix.faults.length > 0) {
            expect(ix.status).toBe("RECONCILING");
            expect(ix.faults).toHaveLength(1);
            expect(ix.faults[0]!.code).toBe("REORG_TOO_DEEP");
          } else {
            const expectedEvents = keepOnSecondBranch
              ? fullRef
              : fullRef.filter((e) => e.ledger < fork2);
            expect(finalState.events).toEqual(expectedEvents);
            expect(snapModel(ix.model)).toBe(snapModel(Projection.replay(finalState.events)));
          }
        },
      );
    }
  });

  it("annotates failures with the exact reproducible PROPERTY_SEED", async () => {
    expect(resolveSeed("0x1234abcd")).toBe(0x1234abcd);
    expect(resolveSeed("42")).toBe(42);
    await expect(
      withSeedContext(0xdead_beef, 7, "maxCp=3", async () => {
        throw new Error("synthetic mismatch");
      }),
    ).rejects.toThrow(/PROPERTY_SEED=0xdeadbeef \(3735928559\) trial=7 maxCp=3/);
  });
});
