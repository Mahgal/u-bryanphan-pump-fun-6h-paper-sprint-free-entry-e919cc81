// A fresh-launch sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// What the dev window taught us: on this universe almost every new coin slides
// from its launch price, and the two-slot execution delay eats whatever signal a
// later entry would have. So this bot only ever buys a coin while it is brand
// new, only once, only tiny, and only when the launch itself looks clean. Then
// it gets out quickly — a small win, a capped loss, or twenty slots, whichever
// comes first — and it leaves at once if the creator starts selling.
//
// The launch screen: the creator must not have loaded up in the create slot,
// only a handful of other wallets may have bought early, the creator must not
// have sold anything yet, and the curve's real SOL must sit inside a sane band.
// Buys carry a tight slippage cap, because a fill that lands more than 3% worse
// than the decision price is a top bought on latency, and the harness refuses
// such a fill for free. Every buy is at least 0.01 SOL so the round trip counts
// toward the 20-coin guardrail.
//
// Nothing here reads a clock, rolls dice, or touches the network: the bot is a
// pure function of the batches the harness sends, iterating only maps that keep
// insertion order (plus the account's own mint-sorted positions), so two graded
// runs print byte-identical action logs.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** One knob per behaviour, so a neighbour can be re-tuned without touching logic. */
export interface SniperTune {
  /** First slot after creation in which a buy may be decided (0 = the create slot). */
  earliestSlot: number;
  /** Last slot after creation in which a first buy may still be decided. */
  latestSlot: number;
  /** Lamports aimed at per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest buy worth paying a transaction fee for; also the guardrail's bar. */
  floorLamports: number;
  /** Real SOL reserve window at decision time, in lamports. */
  realSolMin: number;
  realSolMax: number;
  /** Creator buys inside the create slot, in lamports: at most this much. */
  makerBuyMax: number;
  /** Distinct non-creator buyers seen before entry: at most this many. */
  earlyBuyersMax: number;
  /** Sell slippage the bot tolerates on an exit (bps); buys use buySlippageBps. */
  buySlippageBps: number;
  /** Exit once the position is worth this far over its cost (bps). */
  takeProfitBps: number;
  /** Exit once the position is worth this far under its cost (bps). */
  stopLossBps: number;
  /** Exit after holding this many slots. */
  holdLimitSlots: number;
  /** Exit as soon as the creator sells while the bot holds. */
  leaveOnMakerSell: boolean;
}

// Tuned on the kit's dev window (24 h, 1222 coins). The cells around this point
// all land within about 0.02 SOL of it, so this is a flat patch, not a spike.
export const SNIPER_TUNE: SniperTune = {
  earliestSlot: 0,
  latestSlot: 3,
  stakeLamports: 50_000_000,
  floorLamports: 10_000_000,
  realSolMin: 300_000_000,
  realSolMax: 30_000_000_000,
  makerBuyMax: 2_500_000_000,
  earlyBuyersMax: 3,
  buySlippageBps: 300,
  takeProfitBps: 500,
  stopLossBps: 800,
  holdLimitSlots: 20,
  leaveOnMakerSell: true,
};

/** Everything remembered about one launch, from its CreateEvent onward. */
interface Launch {
  mint: Pubkey;
  bornSlot: number;
  maker: Pubkey;
  /** Reserves at creation: the run-up is measured against these. */
  quote0: bigint;
  tokens0: bigint;
  /** What the creator bought in the create slot. */
  makerBuy: bigint;
  /** Distinct wallets, other than the creator, that bought before entry. */
  earlyBuyers: Set<Pubkey>;
  /** All SOL bought on this curve so far (any wallet). */
  boughtSol: bigint;
  /** SOL sold by wallets other than the creator. */
  soldByOthers: bigint;
  /** Largest single non-creator sell, as bps of the real reserve before it. */
  worstSellBps: bigint;
  makerSold: boolean;
  /** Buys already sent for this launch (0 or 1: never add, never re-enter). */
  buysSent: number;
  /** Lamports already committed to this launch. */
  spent: bigint;
  /** Finished for good: exited, screened out, or completed. */
  closed: boolean;
  finished: boolean;
}

/** One open position, as the bot tracks it between fills. */
interface OpenTrade {
  openedSlot: number;
  /** Transaction fees paid on this position so far (entries and exits). */
  feesPaid: bigint;
  /** Whether the creator had already sold when the position opened. */
  makerSoldAtOpen: boolean;
}

/** Curve fee on a sale: 95 bps protocol plus 30 bps creator. */
const SALE_FEE_BPS = 125n;

/** What selling `tokens` against these reserves pays, after the curve fee. */
function saleProceeds(tokens: bigint, quoteReserves: bigint, tokenReserves: bigint): bigint {
  if (tokens <= 0n || tokenReserves <= 0n) return 0n;
  const gross = (tokens * quoteReserves) / (tokenReserves + tokens);
  return gross - (gross * SALE_FEE_BPS + BPS - 1n) / BPS;
}

export function makeSniper(tune: SniperTune = SNIPER_TUNE) {
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Mints with a sell already in flight. */
  const selling = new Set<Pubkey>();

  function buyPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function sellPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  /** Fold this batch's events into the per-launch memory. */
  function absorb(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint,
          bornSlot: e.slot,
          maker: e.creator,
          quote0: BigInt(e.virtual_quote_reserves),
          tokens0: BigInt(e.virtual_token_reserves),
          makerBuy: 0n,
          earlyBuyers: new Set(),
          boughtSol: 0n,
          soldByOthers: 0n,
          worstSellBps: 0n,
          makerSold: false,
          buysSent: 0,
          spent: 0n,
          closed: false,
          finished: false,
        });
      } else if (e.event === 'TradeEvent') {
        const launch = launches.get(e.mint);
        if (launch === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const fromMaker = e.user === launch.maker;
        if (e.is_buy) {
          launch.boughtSol += sol;
          if (fromMaker && e.slot === launch.bornSlot) launch.makerBuy += sol;
          else if (!fromMaker) launch.earlyBuyers.add(e.user);
        } else if (fromMaker) {
          launch.makerSold = true;
        } else {
          launch.soldByOthers += sol;
          const reserveBefore = BigInt(e.real_quote_reserves) + sol;
          if (reserveBefore > 0n) {
            const bps = (sol * BPS) / reserveBefore;
            if (bps > launch.worstSellBps) launch.worstSellBps = bps;
          }
        }
      } else {
        const launch = launches.get(e.mint);
        if (launch !== undefined) {
          launch.finished = true;
          launch.closed = true;
        }
      }
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      absorb(batch);
      const orders: OrderInput[] = [];
      const perBatchCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { quote: bigint; tokens: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { quote: BigInt(m.virtual_quote_reserves), tokens: BigInt(m.virtual_token_reserves) });
      }

      // Reconcile open trades with what the harness reports back.
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          open.delete(fill.mint);
          selling.delete(fill.mint);
          continue;
        }
        const trade = open.get(fill.mint);
        if (fill.status !== 'rejected' && trade !== undefined) trade.feesPaid += BigInt(fill.tx_fee_lamports);
        if (fill.side === 'buy' && fill.status === 'filled' && trade === undefined) {
          open.set(fill.mint, {
            openedSlot: fill.slot,
            feesPaid: BigInt(fill.tx_fee_lamports),
            makerSoldAtOpen: launches.get(fill.mint)?.makerSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) if (!sellPending(state, mint)) selling.delete(mint);
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !buyPending(state, mint)) open.delete(mint);
      }

      // Exits first, so a freed slot and freed cash are visible to entries below.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= perBatchCap) break;
        if (selling.has(mint)) continue;
        const launch = launches.get(mint);
        let trade = open.get(mint);
        if (trade === undefined) {
          trade = { openedSlot: state.slot, feesPaid: txFee, makerSoldAtOpen: launch?.makerSold ?? false };
          open.set(mint, trade);
        }
        let reserves = marks.get(mint);
        if (reserves === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          reserves = { quote: curve.virtual_quote_reserves, tokens: curve.virtual_token_reserves };
        }
        const worth = saleProceeds(holding.token_amount, reserves.quote, reserves.tokens) - txFee;
        const cost = holding.cost_lamports + trade.feesPaid;
        let leave = false;
        if (cost > 0n) {
          if (worth * BPS >= cost * (BPS + BigInt(tune.takeProfitBps))) leave = true;
          if (worth * BPS <= cost * (BPS - BigInt(tune.stopLossBps))) leave = true;
        }
        if (state.slot - trade.openedSlot >= tune.holdLimitSlots) leave = true;
        if (launch !== undefined && tune.leaveOnMakerSell && launch.makerSold && !trade.makerSoldAtOpen) leave = true;
        if (!leave) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (launch !== undefined) launch.closed = true;
      }

      // Entries: one first buy per launch, inside its first few slots, screen on.
      let cashLeft = state.freeCashLamports() - txFee * BigInt(orders.length);
      let committed = state.committedPositionCount();
      for (const launch of launches.values()) {
        if (orders.length >= perBatchCap) break;
        if (launch.closed || launch.finished) continue;
        const age = state.slot - launch.bornSlot;
        if (age > tune.latestSlot) {
          launch.closed = true;
          continue;
        }
        if (age < tune.earliestSlot) continue;
        if (launch.buysSent > 0) continue;
        if (committed >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(launch.mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.makerSold) {
          launch.closed = true;
          continue;
        }
        const realSol = curve.real_quote_reserves;
        if (realSol < BigInt(tune.realSolMin) || realSol > BigInt(tune.realSolMax)) continue;
        if (launch.makerBuy > BigInt(tune.makerBuyMax)) continue;
        if (launch.earlyBuyers.size > tune.earlyBuyersMax) continue;
        if (launch.boughtSol > 0n && launch.soldByOthers * BPS > launch.boughtSol * BPS) continue;
        if (launch.worstSellBps > BPS) continue;
        if (launch.quote0 === 0n || launch.tokens0 === 0n) continue;
        const quoteNow = curve.virtual_quote_reserves;
        const tokensNow = curve.virtual_token_reserves;
        if (tokensNow === 0n) continue;
        const runupBps = (quoteNow * launch.tokens0 * BPS) / (tokensNow * launch.quote0);
        if (runupBps > 1_000_000n) continue;
        const room = BigInt(tune.stakeLamports) - launch.spent;
        if (room < BigInt(tune.floorLamports)) continue;
        const sizeCap = state.maxBuyLamports(launch.mint);
        const size = room < sizeCap ? room : sizeCap;
        if (size < BigInt(tune.floorLamports)) continue;
        if (cashLeft < size + txFee * 6n) continue;
        orders.push({ side: 'buy', mint: launch.mint, quote_lamports: size, max_slippage_bps: tune.buySlippageBps });
        cashLeft -= size + txFee;
        launch.buysSent += 1;
        launch.spent += size;
        committed += 1;
      }
      return orders;
    },
  };
}
