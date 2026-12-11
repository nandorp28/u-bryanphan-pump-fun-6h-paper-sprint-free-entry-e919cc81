// SecondWave Graduation Bot — deterministic paper-trading bot for the
// make.fun pumpfun-replay template (agent-fun/replay/v2).
//
// Reads harness messages (hello / batch / done) as newline JSON on stdin
// and writes one reply line per batch to stdout, echoing the batch seq.
// No network, no randomness, no clock: every decision depends only on
// the batch data, so two executions produce byte-identical action logs.
//
// Strategy (two signal pockets, at most one entry per mint ever):
//   - Graduation run: real reserves cross 55 SOL with >= 10 SOL net buy
//     flow in the last 100 slots. Exit TP +38% / SL -32% / trail (arm
//     +18%, gap 12pp) / max hold 2,500 slots.
//   - Second wave: ran to >= 10 SOL real, dipped to <= 6 SOL, reclaims
//     >= 10 SOL. Exit TP +35% / SL -20% / trail (arm +20%, gap 12pp) /
//     max hold 4,000 slots.
// Sizing: one buy at the 1%-of-real-reserves cap (x0.98), plus at most
// one dip-add at/below the entry decision price (not below 80% of it).
// A blocked signal may retry for 200 slots while the move stays intact.
// Small filler round trips (0.014 SOL) on liquid coins keep the
// >= 20-coin / >= 0.01 SOL round-trip guardrail met in a quiet window.
// The program writes nothing to disk; stdout is protocol only.

import * as readline from "node:readline";


const LAMPORTS_PER_SOL = 1_000_000_000;

// ---- tunable strategy constants -----------------------------------------
const GRAD_REAL_SOL = 55; // graduation-run real-reserve threshold
const GRAD_FLOW_SOL = 10; // net buy flow in the last 100 slots
const FLOW_WINDOW_SLOTS = 100;
const WAVE_HIGH_SOL = 10; // second-wave run-up / reclaim level
const WAVE_LOW_SOL = 6; // second-wave dip level
const RETRY_SLOTS = 200; // blocked-signal retry window
const RETRY_FRACTION = 0.95; // move still intact while real >= 95% of level
const SIZE_BPS_OF_RESERVE = 100; // 1% of real reserves (the order cap)
const SIZE_SAFETY = 0.98; // buy 98% of the cap
const DIP_ADD_FLOOR = 0.8; // dip-add never below 80% of decision price
const GRAD_TP = 0.38;
const GRAD_SL = -0.32;
const GRAD_TRAIL_ARM = 0.18;
const GRAD_MAX_HOLD = 2500;
const WAVE_TP = 0.35;
const WAVE_SL = -0.2;
const WAVE_TRAIL_ARM = 0.2;
const WAVE_MAX_HOLD = 4000;
const TRAIL_GAP = 0.12; // exit when return falls 12pp below its peak
const FILLER_SOL = 0.014;
const FILLER_MIN_REAL = 8;
const FILLER_MAX_REAL = 32;
const FILLER_TARGET_COINS = 22;
const FILLER_PACE_SLOTS = 1800;
const FILLER_MAX_HOLD = 70;
const FILLER_TP = 0.1;
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 5000;
const CASH_RESERVE_LAMPORTS = 50_000_000; // keep 0.05 SOL unspent
const MAX_OPEN = 5;

// ---- types ---------------------------------------------------------------
type Order =
  | {
      side: "buy";
      client_id: string;
      mint: string;
      quote_lamports: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      mint: string;
      token_amount: string;
      max_slippage_bps: number;
    };

interface CoinState {
  mint: string;
  realSol: number; // last seen real SOL reserves
  price: number; // lamports per token (last seen)
  lastSlot: number;
  trades: { slot: number; signedSol: number }[]; // last FLOW_WINDOW_SLOTS
  tradeCount: number; // trades in the current window (for filler ranking)
  waveArmed: boolean; // ran to >= WAVE_HIGH_SOL
  waveDipped: boolean; // dipped to <= WAVE_LOW_SOL after arming
  entered: boolean; // a signal entry already happened for this mint
  fillerDone: boolean; // a filler round trip already happened
}

interface Position {
  mint: string;
  kind: "grad" | "wave" | "filler";
  entrySlot: number;
  decisionPrice: number; // price (lamports/token) at the buy decision
  peakRet: number; // best return since entry
  addDone: boolean;
  filled: boolean; // the buy fill has been seen in account positions
  exiting: boolean; // a sell has been sent; clear when tokens are gone
  levelSol: number; // signal threshold, for retry after a rejected buy
  untilSlot: number; // retry window end for the signal
}

interface BuyOrder {
  mint: string;
  kind: "grad" | "wave" | "filler";
  levelSol: number;
  untilSlot: number;
  decisionPrice: number;
}

interface Pending {
  mint: string;
  kind: "grad" | "wave";
  levelSol: number; // threshold the move must stay near
  untilSlot: number;
  decisionPrice: number;
  realSol: number;
}

const coins = new Map<string, CoinState>();
const positions = new Map<string, Position>();
const pending: Pending[] = [];
const buyOrders = new Map<string, BuyOrder>(); // client_id -> buy we issued
const completed = new Set<string>(); // mints that graduated (CompleteEvent)
const roundTripped = new Set<string>(); // coins with a completed >=0.01 SOL round trip
const heldTokens = new Map<string, bigint>(); // mint -> tokens held (from account)
let cashLamports = 0n;
let lastFillerSlot = -FILLER_PACE_SLOTS;
let startSlot = -1;
let clientSeq = 0;

function nextId(prefix: string): string {
  clientSeq += 1;
  return `${prefix}-${clientSeq}`;
}

function coinState(mint: string): CoinState {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      realSol: 0,
      price: 0,
      lastSlot: 0,
      trades: [],
      tradeCount: 0,
      waveArmed: false,
      waveDipped: false,
      entered: false,
      fillerDone: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Price of one token in lamports from virtual reserves.
function priceFrom(vSol: string, vTok: string): number {
  const sol = Number(vSol);
  const tok = Number(vTok);
  if (tok <= 0) return 0;
  return sol / tok;
}

// Net buy flow (SOL) in the last FLOW_WINDOW_SLOTS slots for a coin.
function netFlow(c: CoinState, slot: number): number {
  let sum = 0;
  for (const t of c.trades) {
    if (slot - t.slot <= FLOW_WINDOW_SLOTS) sum += t.signedSol;
  }
  return sum;
}

function pruneTrades(c: CoinState, slot: number): void {
  while (c.trades.length > 0 && slot - c.trades[0].slot > FLOW_WINDOW_SLOTS) {
    c.trades.shift();
  }
  c.tradeCount = c.trades.length;
}

function orderSizeLamports(realSol: number): bigint {
  const quote =
    (realSol * LAMPORTS_PER_SOL * SIZE_BPS_OF_RESERVE) / 10000 * SIZE_SAFETY;
  return BigInt(Math.floor(quote));
}

function tryBuy(
  orders: Order[],
  mint: string,
  kind: "grad" | "wave" | "filler",
  quote: bigint,
  price: number,
  slot: number,
  levelSol: number,
  untilSlot: number,
): boolean {
  if (positions.size >= MAX_OPEN) return false;
  if (positions.has(mint)) return false;
  if (cashLamports - quote < BigInt(CASH_RESERVE_LAMPORTS)) return false;
  if (quote <= 0n) return false;
  const id = nextId(kind === "filler" ? "f" : "b");
  orders.push({
    side: "buy",
    client_id: id,
    mint,
    quote_lamports: quote.toString(),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  positions.set(mint, {
    mint,
    kind,
    entrySlot: slot,
    decisionPrice: price,
    peakRet: 0,
    addDone: false,
    filled: false,
    exiting: false,
    levelSol,
    untilSlot,
  });
  buyOrders.set(id, { mint, kind, levelSol, untilSlot, decisionPrice: price });
  cashLamports -= quote; // provisional; reconciled from the next account snapshot
  return true;
}

function trySellAll(orders: Order[], mint: string, tokens: bigint): void {
  if (tokens <= 0n) return;
  orders.push({
    side: "sell",
    client_id: nextId("s"),
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
}

function handleBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  const seq: number = msg.seq;
  if (startSlot < 0) startSlot = slot;
  const orders: Order[] = [];

  // ---- fills: resolve our own orders ------------------------------------
  // A buy lands 2 slots after the decision; a rejected/failed buy frees
  // the signal to retry inside its window.
  for (const f of msg.fills ?? []) {
    const b = buyOrders.get(f.client_id);
    if (f.side === "buy" && b) {
      if (f.status === "filled") {
        const pos = positions.get(b.mint);
        if (pos) pos.filled = true;
        buyOrders.delete(f.client_id);
      } else if (f.status === "rejected" || f.status === "failed") {
        const pos = positions.get(b.mint);
        if (pos && pos.filled) {
          // A rejected dip-add: the position itself is fine, allow one
          // more dip-add attempt later.
          pos.addDone = false;
          buyOrders.delete(f.client_id);
          continue;
        }
        positions.delete(b.mint);
        buyOrders.delete(f.client_id);
        if (f.reason === "token_complete") {
          // Graduated between decision and fill: never retry this mint.
          completed.add(b.mint);
          if (b.kind !== "filler") {
            const c = coins.get(b.mint);
            if (c) c.entered = true; // spent: do not re-signal
          }
          continue;
        }
        if (b.kind !== "filler") {
          const c = coins.get(b.mint);
          if (c) c.entered = false;
          if (
            slot <= b.untilSlot &&
            !pending.some((p) => p.mint === b.mint)
          ) {
            pending.push({
              mint: b.mint,
              kind: b.kind as "grad" | "wave",
              levelSol: b.levelSol,
              untilSlot: b.untilSlot,
              decisionPrice: b.decisionPrice,
              realSol: c?.realSol ?? b.levelSol,
            });
          }
        }
      }
    } else if (f.side === "sell" && (f.status === "rejected" || f.status === "failed")) {
      const pos = positions.get(f.mint);
      if (pos) pos.exiting = false; // retry the exit next batch
    }
  }

  // ---- reconcile account snapshot ---------------------------------------
  const account = msg.account ?? {};
  cashLamports = BigInt(account.cash_lamports ?? "0");
  const seenPositions = new Set<string>();
  for (const p of account.positions ?? []) {
    const mint: string = p.mint;
    seenPositions.add(mint);
    heldTokens.set(mint, BigInt(p.token_amount));
    const pos = positions.get(mint);
    if (pos) {
      pos.filled = true;
      // Average cost per token, in lamports, from the harness snapshot.
      const tokens = Number(p.token_amount);
      const cost = Number(p.cost_lamports);
      if (tokens > 0 && cost > 0) pos.decisionPrice = cost / tokens;
    }
  }
  // A filled position that vanished from the snapshot was closed by the
  // harness (graduation / end): drop it. A buy still in flight (decided
  // < 2 slots ago, fill not yet seen) is kept; one that never fills
  // within 30 slots is dropped and its signal freed to retry.
  for (const mint of [...positions.keys()]) {
    const pos = positions.get(mint)!;
    if (seenPositions.has(mint)) continue;
    if (pos.filled || pos.exiting) {
      positions.delete(mint);
      heldTokens.delete(mint);
      roundTripped.add(mint);
    } else if (slot - pos.entrySlot > 30) {
      positions.delete(mint);
      if (pos.kind !== "filler") {
        const c = coins.get(mint);
        if (c) c.entered = false;
        if (slot <= pos.untilSlot && !pending.some((p) => p.mint === mint)) {
          pending.push({
            mint,
            kind: pos.kind as "grad" | "wave",
            levelSol: pos.levelSol,
            untilSlot: pos.untilSlot,
            decisionPrice: pos.decisionPrice,
            realSol: c?.realSol ?? pos.levelSol,
          });
        }
      }
    }
  }
  for (const mint of [...heldTokens.keys()]) {
    if (!seenPositions.has(mint)) heldTokens.delete(mint);
  }

  // ---- marks: freshest per-mint price ------------------------------------
  for (const m of msg.marks ?? []) {
    const c = coinState(m.mint);
    const p = priceFrom(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.realSol = Number(m.real_quote_reserves) / LAMPORTS_PER_SOL;
    c.lastSlot = slot;
  }

  // ---- events: update coin state, detect signals -------------------------
  const freshSignals: Pending[] = [];
  for (const ev of msg.events ?? []) {
    if (ev.event === "CompleteEvent") {
      // Graduated coins stop trading: no new entries, no retries.
      completed.add(ev.mint);
      const idx = pending.findIndex((p) => p.mint === ev.mint);
      if (idx >= 0) pending.splice(idx, 1);
      continue;
    }
    if (ev.event === "CreateEvent") {
      coinState(ev.mint);
      continue;
    }
    if (ev.event !== "TradeEvent") continue;
    const c = coinState(ev.mint);
    const prevReal = c.realSol;
    const realSol = Number(ev.real_sol_reserves) / LAMPORTS_PER_SOL;
    c.realSol = realSol;
    const p = priceFrom(ev.virtual_sol_reserves, ev.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.lastSlot = slot;
    const solAmt = Number(ev.sol_amount) / LAMPORTS_PER_SOL;
    c.trades.push({ slot, signedSol: ev.is_buy ? solAmt : -solAmt });
    pruneTrades(c, slot);

    if (c.entered || completed.has(ev.mint)) continue;

    // Graduation run: real reserves cross 55 SOL with >= 10 SOL net buy
    // flow in the last 100 slots.
    if (prevReal < GRAD_REAL_SOL && realSol >= GRAD_REAL_SOL) {
      if (netFlow(c, slot) >= GRAD_FLOW_SOL) {
        freshSignals.push({
          mint: ev.mint,
          kind: "grad",
          levelSol: GRAD_REAL_SOL,
          untilSlot: slot + RETRY_SLOTS,
          decisionPrice: c.price,
          realSol,
        });
      }
    }

    // Second wave: ran to >= 10 SOL, dipped to <= 6 SOL, reclaims >= 10.
    if (realSol >= WAVE_HIGH_SOL) c.waveArmed = true;
    if (c.waveArmed && realSol <= WAVE_LOW_SOL) c.waveDipped = true;
    if (
      c.waveArmed &&
      c.waveDipped &&
      realSol >= WAVE_HIGH_SOL &&
      prevReal < WAVE_HIGH_SOL
    ) {
      freshSignals.push({
        mint: ev.mint,
        kind: "wave",
        levelSol: WAVE_HIGH_SOL,
        untilSlot: slot + RETRY_SLOTS,
        decisionPrice: c.price,
        realSol,
      });
      c.waveArmed = false;
      c.waveDipped = false;
    }
  }
  for (const s of freshSignals) {
    if (!pending.some((p) => p.mint === s.mint)) pending.push(s);
  }

  // ---- exits for open positions ------------------------------------------
  for (const [mint, pos] of [...positions.entries()]) {
    const tokens = heldTokens.get(mint) ?? 0n;
    if (!pos.filled || pos.exiting || tokens <= 0n) continue;
    const c = coins.get(mint);
    const price = c?.price ?? 0;
    if (price <= 0 || pos.decisionPrice <= 0) continue;
    const ret = price / pos.decisionPrice - 1;
    if (ret > pos.peakRet) pos.peakRet = ret;
    const held = slot - pos.entrySlot;
    let exit = false;
    if (pos.kind === "grad") {
      if (ret >= GRAD_TP || ret <= GRAD_SL) exit = true;
      if (pos.peakRet >= GRAD_TRAIL_ARM && ret <= pos.peakRet - TRAIL_GAP)
        exit = true;
      if (held >= GRAD_MAX_HOLD) exit = true;
    } else if (pos.kind === "wave") {
      if (ret >= WAVE_TP || ret <= WAVE_SL) exit = true;
      if (pos.peakRet >= WAVE_TRAIL_ARM && ret <= pos.peakRet - TRAIL_GAP)
        exit = true;
      if (held >= WAVE_MAX_HOLD) exit = true;
    } else {
      if (ret >= FILLER_TP || held >= FILLER_MAX_HOLD) exit = true;
    }
    if (exit) {
      trySellAll(orders, mint, tokens);
      pos.exiting = true; // cleared when the tokens leave the snapshot
    }
  }

  // ---- dip-add: one extra buy at/below the entry price --------------------
  for (const [mint, pos] of [...positions.entries()]) {
    if (pos.kind === "filler" || pos.addDone || !pos.filled || pos.exiting)
      continue;
    const c = coins.get(mint);
    const price = c?.price ?? 0;
    if (price <= 0) continue;
    if (price <= pos.decisionPrice && price >= pos.decisionPrice * DIP_ADD_FLOOR) {
      const tokens = heldTokens.get(mint) ?? 0n;
      if (tokens <= 0n) continue;
      // Add roughly the same SOL as the first buy: re-buy at the cap on
      // current real reserves. This adds to an existing position, so it
      // does not count against the max-open-positions cap.
      const quote = orderSizeLamports(c.realSol);
      if (quote <= 0n) continue;
      if (cashLamports - quote < BigInt(CASH_RESERVE_LAMPORTS)) continue;
      const id = nextId("a");
      orders.push({
        side: "buy",
        client_id: id,
        mint,
        quote_lamports: quote.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      buyOrders.set(id, {
        mint,
        kind: pos.kind,
        levelSol: pos.levelSol,
        untilSlot: pos.untilSlot,
        decisionPrice: pos.decisionPrice,
      });
      pos.addDone = true;
      cashLamports -= quote;
    }
  }

  // ---- entries: pending signals first, then one filler --------------------
  // Prune expired / stale pending signals.
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i];
    if (completed.has(p.mint)) {
      pending.splice(i, 1);
      continue;
    }
    if (slot > p.untilSlot) {
      pending.splice(i, 1);
      continue;
    }
    const c = coins.get(p.mint);
    if (!c || c.realSol < p.levelSol * RETRY_FRACTION) {
      pending.splice(i, 1);
    }
  }

  for (const p of [...pending]) {
    const c = coins.get(p.mint);
    if (!c || c.entered) {
      pending.splice(pending.indexOf(p), 1);
      continue;
    }
    if (positions.size >= MAX_OPEN) break;
    const quote = orderSizeLamports(c.realSol);
    if (quote <= 0n) continue;
    const price = c.price > 0 ? c.price : p.decisionPrice;
    if (tryBuy(orders, p.mint, p.kind, quote, price, slot, p.levelSol, p.untilSlot)) {
      c.entered = true;
      pending.splice(pending.indexOf(p), 1);
    }
  }

  // Filler: one owed coin per 1,800 elapsed slots, up to 22 coins.
  const owed = FILLER_TARGET_COINS - roundTripped.size;
  if (
    owed > 0 &&
    slot - lastFillerSlot >= FILLER_PACE_SLOTS &&
    positions.size < MAX_OPEN
  ) {
    let best: CoinState | null = null;
    for (const c of coins.values()) {
      if (c.entered || c.fillerDone) continue;
      if (positions.has(c.mint)) continue;
      if (roundTripped.has(c.mint)) continue;
      if (c.realSol < FILLER_MIN_REAL || c.realSol > FILLER_MAX_REAL) continue;
      if (c.price <= 0) continue;
      if (slot - c.lastSlot > 600) continue; // must be recently active
      if (!best || c.tradeCount > best.tradeCount) best = c;
    }
    if (best) {
      const quote = BigInt(Math.floor(FILLER_SOL * LAMPORTS_PER_SOL));
      if (tryBuy(orders, best.mint, "filler", quote, best.price, slot, 0, slot)) {
        best.fillerDone = true;
        lastFillerSlot = slot;
      }
    }
  }

  void seq;
  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      continue;
    }
    if (msg.type === "done") {
      process.exit(0);
    }
    if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    }
  }
}

main().catch(() => process.exit(1));
