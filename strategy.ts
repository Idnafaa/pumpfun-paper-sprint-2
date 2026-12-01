// Patient survivor strategy for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Hello and welcome to the opposite of a launch sniper. A fresh pump.fun coin is
// a coin flip against its own creator, so this bot never buys a launch. Instead
// every coin goes on a watchlist at its CreateEvent and has to earn an entry:
// it must still be trading many slots later, with a crowd of distinct buyers, a
// net inflow over the recent tape, a creator who has not sold a lamport, and no
// single dump big enough to matter. Only then does one small buy go in.
//
// Capital preservation is the second half of the design. Stakes are a fixed
// small slice of the 10 SOL bankroll, positions are capped well under the
// harness cap, and exits are asymmetric and impatient: a modest take-profit, a
// tighter stop, a trailing stop once a run starts, a hard time limit, and an
// instant exit the slot the creator sells. The bot would rather finish a
// window slightly positive with a shallow drawdown than chase a moon bag.
//
// The strategy is a pure function of the hello it is handed and the batch
// stream that follows: no clock, no randomness, no I/O. Every batch is folded
// into the watchlist first, then exits are decided, then new entries, and the
// orders for the batch are returned together (never more than the batch cap).

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Knobs {
  /** A coin is not even looked at before this age (slots since its create). */
  youngestLook: number;
  /** After this age a first entry is no longer considered. */
  oldestLook: number;
  /** Tape a survivor must show: total trades and distinct non-creator buyers. */
  minTrades: number;
  minBuyers: number;
  /** Lifetime sells by outsiders as a share of lifetime buys, at most (bps). */
  maxSellShareBps: number;
  /** Biggest single outsider sell as a share of the reserve before it (bps). */
  maxDumpBps: number;
  /** Real SOL reserve window at entry time (lamports). */
  minReserve: bigint;
  maxReserve: bigint;
  /** Recent-flow window (slots) and the net inflow it must show (lamports). */
  flowWindow: number;
  minFlow: bigint;
  minFlowBuyers: number;
  /** Price versus the create price at entry: a window in bps of gain. */
  minRunupBps: number;
  maxRunupBps: number;
  /** One fixed stake per coin (lamports); no adds, ever. */
  stake: bigint;
  /** Skip the coin when the reserve size cap leaves less than this to buy. */
  minViableBuy: bigint;
  /** Positions held or pending at once (the harness allows five; keep slack). */
  maxConcurrent: number;
  /** Hard stop on the number of entries in one run, to bound fee bleed. */
  maxEntries: number;
  /** Slippage tolerated on the entry buy (bps). */
  buySlippageBps: number;
  /** Exit thresholds, measured on sellable value against full cost (bps). */
  takeProfitBps: number;
  stopLossBps: number;
  /** Trailing stop: arms at this gain, exits on this fall from the best value. */
  trailArmBps: number;
  trailDropBps: number;
  /** Leave after this many slots whatever the tape says. */
  maxHoldSlots: number;
  /** Leave when the coin has not traded for this many slots. */
  staleSlots: number;
  /** Leave when the recent net flow drops below minus this (lamports). */
  exitFlow: bigint;
}

export const KNOBS: Knobs = {
  youngestLook: 40,
  oldestLook: 600,
  minTrades: 30,
  minBuyers: 8,
  maxSellShareBps: 3_500,
  maxDumpBps: 1_800,
  minReserve: 2_000_000_000n,
  maxReserve: 60_000_000_000n,
  flowWindow: 40,
  minFlow: 350_000_000n,
  minFlowBuyers: 4,
  minRunupBps: 1_200,
  maxRunupBps: 90_000,
  stake: 90_000_000n,
  minViableBuy: 12_000_000n,
  maxConcurrent: 4,
  maxEntries: 56,
  buySlippageBps: 2_500,
  takeProfitBps: 3_000,
  stopLossBps: 1_600,
  trailArmBps: 2_000,
  trailDropBps: 900,
  maxHoldSlots: 110,
  staleSlots: 25,
  exitFlow: 250_000_000n,
};

/** Combined curve fee the harness charges on a sell (protocol + creator, bps). */
const SELL_FEE_BPS = 125n;

/** Lamports a sale of `tokens` against virtual reserves (vq, vt) nets after curve fees. */
function netSaleValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

interface TapeLine {
  slot: number;
  buy: boolean;
  lamports: bigint;
  wallet: Pubkey;
}

interface Watched {
  mint: Pubkey;
  creator: Pubkey;
  bornSlot: number;
  /** Virtual reserves at the create: the run-up is measured against these. */
  birthVq: bigint;
  birthVt: bigint;
  tradeCount: number;
  crowd: Set<Pubkey>;
  boughtTotal: bigint;
  soldTotal: bigint;
  worstDumpBps: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  tape: TapeLine[];
  /** Terminal states: entered already, written off, or the curve completed. */
  settled: boolean;
  finished: boolean;
}

interface Open {
  sinceSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  creatorSoldWhenOpened: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function buildStrategy(knobs: Knobs = KNOBS): Strategy {
  const K = knobs;
  const watch = new Map<Pubkey, Watched>();
  const open = new Map<Pubkey, Open>();
  const exiting = new Set<Pubkey>();
  let entriesMade = 0;

  function foldEvents(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!watch.has(ev.mint)) {
          watch.set(ev.mint, {
            mint: ev.mint,
            creator: ev.creator,
            bornSlot: ev.slot,
            birthVq: BigInt(ev.virtual_quote_reserves),
            birthVt: BigInt(ev.virtual_token_reserves),
            tradeCount: 0,
            crowd: new Set(),
            boughtTotal: 0n,
            soldTotal: 0n,
            worstDumpBps: 0n,
            creatorSold: false,
            lastTradeSlot: ev.slot,
            tape: [],
            settled: false,
            finished: false,
          });
        }
      } else if (ev.event === 'TradeEvent') {
        const w = watch.get(ev.mint);
        if (w === undefined) continue;
        const lamports = BigInt(ev.sol_amount);
        w.tradeCount += 1;
        w.lastTradeSlot = ev.slot;
        w.tape.push({ slot: ev.slot, buy: ev.is_buy, lamports, wallet: ev.user });
        const fromCreator = ev.user === w.creator;
        if (ev.is_buy) {
          w.boughtTotal += lamports;
          if (!fromCreator) w.crowd.add(ev.user);
        } else if (fromCreator) {
          w.creatorSold = true;
        } else {
          w.soldTotal += lamports;
          const reserveBefore = BigInt(ev.real_quote_reserves) + lamports;
          if (reserveBefore > 0n) {
            const share = (lamports * BPS) / reserveBefore;
            if (share > w.worstDumpBps) w.worstDumpBps = share;
          }
        }
      } else {
        const w = watch.get(ev.mint);
        if (w !== undefined) {
          w.finished = true;
          w.settled = true;
        }
      }
    }
  }

  /** Net flow and distinct outside buyers over the trailing flow window. */
  function recentFlow(w: Watched, slot: number): { net: bigint; buyers: number } {
    const horizon = slot - K.flowWindow;
    let stale = 0;
    while (stale < w.tape.length && w.tape[stale]!.slot <= horizon) stale++;
    if (stale > 0) w.tape.splice(0, stale);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const line of w.tape) {
      if (line.buy) {
        net += line.lamports;
        if (line.wallet !== w.creator) buyers.add(line.wallet);
      } else {
        net -= line.lamports;
      }
    }
    return { net, buyers: buyers.size };
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Does this coin pass every survivor test right now? */
  function qualifies(state: BotState, w: Watched): boolean {
    const curve = state.curves.get(w.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - w.bornSlot;
    if (age < K.youngestLook || age > K.oldestLook) return false;
    if (w.creatorSold) return false;
    if (w.tradeCount < K.minTrades || w.crowd.size < K.minBuyers) return false;
    if (w.boughtTotal > 0n && w.soldTotal * BPS > w.boughtTotal * BigInt(K.maxSellShareBps)) return false;
    if (w.worstDumpBps > BigInt(K.maxDumpBps)) return false;
    const reserve = curve.real_quote_reserves;
    if (reserve < K.minReserve || reserve > K.maxReserve) return false;
    const flow = recentFlow(w, state.slot);
    if (flow.net < K.minFlow || flow.buyers < K.minFlowBuyers) return false;
    // Run-up against the create price, compared as cross-multiplied ratios.
    const gain = (curve.virtual_quote_reserves * w.birthVt * BPS) / (curve.virtual_token_reserves * w.birthVq);
    if (gain < BigInt(10_000 + K.minRunupBps) || gain > BigInt(10_000 + K.maxRunupBps)) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      foldEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fold fills into the open-position bookkeeping.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          exiting.delete(f.mint);
          continue;
        }
        const held = open.get(f.mint);
        if (held !== undefined && f.status !== 'rejected') held.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && held === undefined) {
          open.set(f.mint, {
            sinceSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            bestValue: 0n,
            creatorSoldWhenOpened: watch.get(f.mint)?.creatorSold ?? false,
          });
        }
      }
      for (const mint of [...exiting]) {
        if (!pendingSide(state, mint, 'sell')) exiting.delete(mint);
      }
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !pendingSide(state, mint, 'buy')) {
          open.delete(mint);
        }
      }

      // Exits first: capital back in hand beats any new idea.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (exiting.has(mint)) continue;
        const w = watch.get(mint);
        let held = open.get(mint);
        if (held === undefined) {
          held = { sinceSlot: state.slot, feesPaid: txFee, bestValue: 0n, creatorSoldWhenOpened: w?.creatorSold ?? false };
          open.set(mint, held);
        }
        let res = marks.get(mint);
        if (res === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          res = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = netSaleValue(pos.token_amount, res.vq, res.vt) - txFee;
        const basis = pos.cost_lamports + held.feesPaid;
        if (value > held.bestValue) held.bestValue = value;
        let leave = false;
        if (basis > 0n) {
          if (value * BPS >= basis * BigInt(10_000 + K.takeProfitBps)) leave = true;
          if (value * BPS <= basis * BigInt(10_000 - K.stopLossBps)) leave = true;
          const armed = held.bestValue * BPS >= basis * BigInt(10_000 + K.trailArmBps);
          if (armed && value * BPS <= held.bestValue * BigInt(10_000 - K.trailDropBps)) leave = true;
        }
        if (state.slot - held.sinceSlot >= K.maxHoldSlots) leave = true;
        if (w !== undefined) {
          if (w.creatorSold && !held.creatorSoldWhenOpened) leave = true;
          if (state.slot - w.lastTradeSlot >= K.staleSlots) leave = true;
          if (recentFlow(w, state.slot).net < -K.exitFlow) leave = true;
        }
        if (!leave) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        exiting.add(mint);
        if (w !== undefined) w.settled = true;
      }

      // Entries: one small buy per qualifying survivor, with headroom kept.
      let room = state.committedPositionCount();
      let spendable = state.freeCashLamports() - txFee * BigInt(orders.length);
      for (const w of watch.values()) {
        if (orders.length >= cap) break;
        if (w.settled || w.finished) continue;
        if (entriesMade >= K.maxEntries) break;
        if (room >= K.maxConcurrent) break;
        if (pendingSide(state, w.mint, 'buy')) continue;
        if (!qualifies(state, w)) continue;
        const sizeCap = state.maxBuyLamports(w.mint);
        const amount = K.stake < sizeCap ? K.stake : sizeCap;
        if (amount < K.minViableBuy) {
          // The reserve is too thin for a countable round trip; stop re-checking.
          if (sizeCap < K.minViableBuy) w.settled = true;
          continue;
        }
        if (spendable < amount + txFee * 4n) continue;
        orders.push({ side: 'buy', mint: w.mint, quote_lamports: amount, max_slippage_bps: K.buySlippageBps });
        spendable -= amount + txFee;
        entriesMade += 1;
        room += 1;
        w.settled = true;
      }
      return orders;
    },
  };
}
