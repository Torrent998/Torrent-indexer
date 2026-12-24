import { describe, expect, it } from "vitest";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { MemoryStateStore } from "../src/indexer/store.js";
import { decodeEvent, EVENT_ID_RE, networkIdOf } from "../src/ledger/decode.js";
import { IndexerFault } from "../src/ledger/errors.js";
import { Projection } from "../src/ledger/projection.js";
import type { EventPage, EventQuery, IndexedEvent, LedgerSource, RawChainEvent } from "../src/types/index.js";
import { eventId, LAST_LEDGER, makeIndexer, stream, STREAM_LEN, streamEvents } from "./helpers/fake-ledger.js";

const DEFAULT_SEED = 0x2026_0006;
const CI_SEED = Number.isInteger(Number(process.env["PROJECTION_PROP_SEED"])) && process.env["PROJECTION_PROP_SEED"]
  ? Number(process.env["PROJECTION_PROP_SEED"])
  : DEFAULT_SEED;

const REPLAY_SCHEDULES = 240;
const TOPOLOGICAL_SCHEDULES = 160;
const INVALID_SCHEDULES = 250;

/** Deterministic Mulberry32 PRNG for reproducible CI property schedules. */
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(next() * (maxInclusive - min + 1));
    },
    bool(prob = 0.5): boolean {
      return next() < prob;
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)]!;
    },
  };
}

const decodeCfg = { contractId: stream.contractId, networkId: networkIdOf(stream.networkPassphrase) };
const decodedFixture = (): IndexedEvent[] =>
  streamEvents().map((r) => decodeEvent(r, decodeCfg, "2026-01-01T00:00:00.000Z"));

/** LedgerSource serving a pre-generated sequence of RPC pages (with duplicates/replays/noise). */
class ScheduledPageSource implements LedgerSource {
  private idx = 0;
  constructor(
    private readonly pages: RawChainEvent[][],
    private readonly tip = LAST_LEDGER,
    private readonly reachesTip = true,
  ) {}

  async getEvents(query: EventQuery, _limit: number): Promise<EventPage> {
    if (this.idx < this.pages.length) {
      const events = this.pages[this.idx++]!;
      const maxLedger = events.reduce((m, e) => Math.max(m, e.ledger), 0);
      const done = this.reachesTip && this.idx >= this.pages.length;
      return { events, latestLedger: this.tip, scannedThrough: done ? this.tip : Math.max(0, maxLedger - 1) };
    }
    const cursor = "cursor" in query ? query.cursor : "";
    void cursor;
    return { events: [], latestLedger: this.tip, scannedThrough: this.reachesTip ? this.tip : 0 };
  }

  async getLedgerHash(ledger: number): Promise<string | null> {
    return ledger <= this.tip ? `hash-${ledger}` : null;
  }
}

function buildReplayPages(raws: readonly RawChainEvent[], rng: ReturnType<typeof createRng>): {
  pages: RawChainEvent[][];
  restartAtPage: number | null;
} {
  const pages: RawChainEvent[][] = [];
  const foreignAddr = "C" + "A".repeat(55);
  let pos = 0;
  while (pos < raws.length) {
    const take = Math.min(raws.length - pos, rng.int(1, 7));
    const page: RawChainEvent[] = [];
    if (pos > 0 && rng.bool(0.55)) {
      const replayStart = Math.max(0, pos - rng.int(1, Math.min(pos, 6)));
      for (let k = replayStart; k < pos; k++) page.push(raws[k]!);
    }
    for (let k = pos; k < pos + take; k++) {
      const item = raws[k]!;
      page.push(item);
      if (rng.bool(0.45)) {
        const copies = rng.int(1, 3);
        for (let c = 0; c < copies; c++) page.push({ ...item });
      }
      if (rng.bool(0.25)) {
        page.push({ ...item, id: eventId(item.ledger, 900 + k), contractId: foreignAddr });
      }
      if (rng.bool(0.25)) {
        page.push({ ...item, id: eventId(item.ledger, 950 + k), inSuccessfulContractCall: false });
      }
    }
    pages.push(page);
    pos += take;
  }
  if (rng.bool(0.5) && pages.length > 0) {
    pages.push(raws.slice(Math.max(0, raws.length - rng.int(1, 8))).map((e) => ({ ...e })));
  }
  const restartAtPage = pages.length > 2 && rng.bool(0.4) ? rng.int(1, pages.length - 1) : null;
  return { pages, restartAtPage };
}

function partitionIndependentStreams(evs: readonly IndexedEvent[]) {
  const poolOfRight = new Map<string, string>();
  for (const e of evs) {
    if (e.name === "right_issued" && e.refs.rightId && e.refs.poolId) {
      poolOfRight.set(e.refs.rightId, e.refs.poolId);
    }
  }
  const pool1: IndexedEvent[] = [];
  const pool2: IndexedEvent[] = [];
  const gov: IndexedEvent[] = [];
  for (const e of evs) {
    const pid = e.refs.poolId ?? (e.refs.rightId ? poolOfRight.get(e.refs.rightId) : undefined);
    if (pid === "1") pool1.push(e);
    else if (pid === "2") pool2.push(e);
    else gov.push(e);
  }
  return { pool1, pool2, gov };
}

function interleaveChains(
  chains: readonly (readonly IndexedEvent[])[],
  rng: ReturnType<typeof createRng>,
): IndexedEvent[] {
  const cursors = chains.map(() => 0);
  const out: IndexedEvent[] = [];
  const total = chains.reduce((acc, c) => acc + c.length, 0);
  while (out.length < total) {
    const active: number[] = [];
    for (let i = 0; i < chains.length; i++) {
      if (cursors[i]! < chains[i]!.length) active.push(i);
    }
    const chosen = rng.pick(active);
    out.push(chains[chosen]![cursors[chosen]!]!);
    cursors[chosen]! += 1;
  }
  return out;
}

function buildInvalidProjectionSchedule(
  evs: readonly IndexedEvent[],
  rng: ReturnType<typeof createRng>,
  idx: number,
): { schedule: IndexedEvent[]; kind: string } {
  const arr = evs.map((e) => ({ ...e, data: { ...e.data }, refs: { ...e.refs } }));
  const swap = (i: number, j: number) => {
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  };
  const variant = idx % 10;
  switch (variant) {
    case 0: {
      // Duplicate financial event (funded / right_issued / right_claimed / unreserved_withdrawn)
      const targetIdx = rng.pick([3, 4, 7, 11, 14, 15, 20]);
      const dup: IndexedEvent = { ...arr[targetIdx]!, id: eventId(900 + idx, (idx % 50) + 1) };
      const insertAt = rng.int(targetIdx + 1, arr.length);
      arr.splice(insertAt, 0, dup);
      return { schedule: arr, kind: `duplicate-${dup.name}@${insertAt}` };
    }
    case 1:
      // Out-of-order: right_issued before funded
      swap(3, 4);
      return { schedule: arr, kind: "right_issued-before-funded" };
    case 2:
      // Out-of-order: right_claimed before transfer_completed or right_issued
      swap(rng.pick([4, 6]), 7);
      return { schedule: arr, kind: "right_claimed-out-of-order" };
    case 3:
      // Out-of-order: transfer_completed before transfer_proposed
      swap(5, 6);
      return { schedule: arr, kind: "transfer_completed-before-proposed" };
    case 4:
      // Out-of-order: pool_created placed after dependent member/funding event
      swap(0, rng.int(1, 5));
      return { schedule: arr, kind: "pool_created-delayed" };
    case 5:
      // Out-of-order: replacement proposal or claim before transfer_cancelled
      if (rng.bool()) swap(17, 18);
      else swap(19, 20);
      return { schedule: arr, kind: "missing-prior-transfer_cancelled" };
    case 6:
      // Out-of-order: pool_unpaused before pool_paused
      swap(12, 13);
      return { schedule: arr, kind: "unpause-before-pause" };
    case 7:
      // Out-of-order: pool_closed moved before open-only pool activity (pause, funded, right_issued)
      swap(rng.pick([12, 14, 15]), 24);
      return { schedule: arr, kind: "activity-after-pool_closed" };
    case 8:
      // Out-of-order: controller_changed before controller_proposed, or lock before upgrade_cancelled
      if (rng.bool()) swap(22, 23);
      else swap(33, 34);
      return { schedule: arr, kind: "governance-or-controller-inversion" };
    default: {
      // Shuffled pool-1 causal sequence guaranteed to invert pool_created (index 0 moved > 0)
      const p1 = arr.slice(0, 25);
      for (let i = p1.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        const t = p1[i]!;
        p1[i] = p1[j]!;
        p1[j] = t;
      }
      if (p1[0]!.id === evs[0]!.id) {
        const t = p1[0]!;
        p1[0] = p1[1]!;
        p1[1] = t;
      }
      return { schedule: [...p1, ...arr.slice(25)], kind: "shuffled-pool1" };
    }
  }
}

describe("Projection & Indexer property tests (duplicate and out-of-order contract events)", () => {
  const seedTag = `seed=0x${CI_SEED.toString(16)} (${CI_SEED})`;

  it(`converges to a stable final model without double-counting across ${REPLAY_SCHEDULES} duplicated/replayed RPC page schedules`, async () => {
    const rng = createRng(CI_SEED ^ 0x1111);
    const raws = streamEvents();
    const refProjection = Projection.replay(decodedFixture());
    const refSnapshot = JSON.stringify(refProjection.snapshot());

    for (let s = 0; s < REPLAY_SCHEDULES; s++) {
      const ctx = `[${seedTag}, replaySchedule=${s}]`;
      const { pages, restartAtPage } = buildReplayPages(raws, rng);
      const store = new MemoryStateStore();

      if (restartAtPage !== null) {
        const firstPages = pages.slice(0, restartAtPage);
        const firstSource = new ScheduledPageSource(firstPages, LAST_LEDGER, false);
        const firstIx = makeIndexer(firstSource, { pageSize: rng.int(1, 12) }, store);
        for (let t = 0; t < firstPages.length; t++) await firstIx.tick();
        expect(firstIx.faults, ctx).toHaveLength(0);

        const resumedSource = new ScheduledPageSource(pages.slice(restartAtPage));
        const resumedIx = makeIndexer(resumedSource, { pageSize: rng.int(1, 12) }, store);
        await resumedIx.catchUp();
        expect(resumedIx.status, ctx).toBe("SYNCED");
        expect(resumedIx.events, ctx).toHaveLength(STREAM_LEN);
        expect(JSON.stringify(resumedIx.model.snapshot()), ctx).toBe(refSnapshot);
      } else {
        const source = new ScheduledPageSource(pages);
        const ix = makeIndexer(source, { pageSize: rng.int(1, 12) }, store);
        await ix.catchUp();
        expect(ix.status, ctx).toBe("SYNCED");
        expect(ix.events, ctx).toHaveLength(STREAM_LEN);
        expect(JSON.stringify(ix.model.snapshot()), ctx).toBe(refSnapshot);

        const pool1 = ix.model.pools.get("1")!;
        expect(pool1.totals, ctx).toEqual({ funded: 1200n, reserved: 100n, claimed: 650n, withdrawn: 300n });
        expect(pool1.receipts, ctx).toBe(2);
        expect(ix.model.rights.size, ctx).toBe(3);
      }
    }
  });

  it(`converges to a byte-identical model across ${TOPOLOGICAL_SCHEDULES} valid topological interleavings of independent streams`, () => {
    const rng = createRng(CI_SEED ^ 0x2222);
    const base = decodedFixture();
    const refSnapshot = JSON.stringify(Projection.replay(base).snapshot());
    const { pool1, pool2, gov } = partitionIndependentStreams(base);

    for (let s = 0; s < TOPOLOGICAL_SCHEDULES; s++) {
      const ctx = `[${seedTag}, topologicalSchedule=${s}]`;
      const interleaved = interleaveChains([pool1, pool2, gov], rng);
      expect(interleaved, ctx).toHaveLength(base.length);
      const projected = Projection.replay(interleaved);
      expect(JSON.stringify(projected.snapshot()), ctx).toBe(refSnapshot);
      expect(projected.cursor, ctx).toBe(interleaved.at(-1)!.id);
    }
  });

  it(`fails closed with event and cursor context across ${INVALID_SCHEDULES} invalid out-of-order and corrupted schedules`, async () => {
    const rng = createRng(CI_SEED ^ 0x3333);
    const base = decodedFixture();
    const raws = streamEvents();

    for (let s = 0; s < INVALID_SCHEDULES; s++) {
      const ctx = `[${seedTag}, invalidSchedule=${s}]`;
      if (s % 5 < 3) {
        const { schedule, kind } = buildInvalidProjectionSchedule(base, rng, s);
        const p = new Projection();
        let caught: IndexerFault | null = null;
        let lastAppliedCursor: string | null = null;
        let failedEvent: IndexedEvent | null = null;
        for (const ev of schedule) {
          try {
            p.apply(ev);
            lastAppliedCursor = ev.id;
          } catch (err) {
            if (err instanceof IndexerFault) {
              caught = err;
              failedEvent = ev;
              break;
            }
            throw err;
          }
        }
        expect(caught, `${ctx} kind=${kind} should fail closed`).not.toBeNull();
        expect(caught!.code, `${ctx} kind=${kind}`).toBe("PROJECTION_INCONSISTENT");
        expect(caught!.eventId, `${ctx} kind=${kind}`).toBe(failedEvent!.id);
        expect(caught!.eventId, `${ctx} kind=${kind}`).toMatch(EVENT_ID_RE);
        expect(caught!.cursor, `${ctx} kind=${kind}`).toBe(lastAppliedCursor);
        expect(caught!.message, `${ctx} kind=${kind}`).toContain(`event=${failedEvent!.id}`);
        expect(caught!.message, `${ctx} kind=${kind}`).toContain(`cursor=${lastAppliedCursor ?? "none"}`);
      } else if (s % 5 === 3) {
        // Indexer out-of-order delivery: skip an early event then deliver it behind cursor
        const skipIdx = rng.int(1, 10);
        const prefix = raws.slice(0, skipIdx + 3).filter((_, i) => i !== skipIdx);
        const pages = [prefix, [raws[skipIdx]!]];
        const ix = makeIndexer(new ScheduledPageSource(pages));
        await ix.catchUp();
        expect(ix.status, ctx).toBe("RECONCILING");
        const fault = ix.faults[0]!;
        expect(["OUT_OF_ORDER", "PROJECTION_INCONSISTENT"], ctx).toContain(fault.code);
        expect(fault.eventId, ctx).toMatch(EVENT_ID_RE);
        expect(fault.cursor !== undefined, ctx).toBe(true);
        expect(fault.message, ctx).toMatch(/cursor=|behind cursor/);
        expect(JSON.stringify(ix.model.snapshot()), ctx).toBe(JSON.stringify(Projection.replay(ix.events).snapshot()));
      } else {
        // Indexer mutated duplicate redelivery: same event id with altered payload
        const prefixLen = rng.int(4, 15);
        const target = raws[rng.int(0, prefixLen - 1)]!;
        const mutated: RawChainEvent = { ...target, value: nativeToScVal(99, { type: "u32" }) };
        const ix = makeIndexer(new ScheduledPageSource([raws.slice(0, prefixLen), [mutated]]));
        await ix.catchUp();
        expect(ix.status, ctx).toBe("RECONCILING");
        const fault = ix.faults[0]!;
        expect(["SCHEMA_MISMATCH", "INTEGRITY_CONFLICT"], ctx).toContain(fault.code);
        expect(fault.eventId, ctx).toBe(target.id);
        expect(fault.cursor, ctx).toBe(raws[prefixLen - 1]!.id);
        expect(fault.message, ctx).toContain(`cursor=${raws[prefixLen - 1]!.id}`);
      }
    }
  });

  it("runs at least 500 generated schedules in CI", () => {
    expect(REPLAY_SCHEDULES + TOPOLOGICAL_SCHEDULES + INVALID_SCHEDULES).toBeGreaterThanOrEqual(500);
  });
});
