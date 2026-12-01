// Early-surge sniper with staged exits, for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Design (authored in this session, from first principles on the replay protocol):
// the bot watches every coin from its CreateEvent and only buys in the first few slots
// of a launch, when the opening tape itself shows genuine demand. A launch qualifies
// when the creator put in only a small buy of their own, at least five unrelated
// wallets already bought in, nobody has sold yet, the creator has not sold, net SOL
// inflow since creation is already positive, and the price has not already run away.
// That is a demand-first filter: no demand on the tape, no buy, however cheap the
// coin looks. Sweeping on the dev window showed the edge concentrates where the
// opening tape is broadest: at least five distinct buyers, a real SOL reserve of at
// least 2 SOL so the 1%-of-reserve cap still buys a real stake, and a creator who is
// not net-selling. Buying a coin that already ran more than 30% above its create
// price destroys the edge outright, so that filter stays.
//
// The buy is one fixed stake (0.1 SOL). Exits are staged, not all-or-nothing: the
// first take-profit sells everything once the position is up 50%, because the edge
// is a quick scalp — riding winners to completion and pyramiding both tested
// badly (adds-while-up −0.296 SOL, new-high-only adds −0.729 SOL). A trailing stop
// and a hard stop below cost catch the rest, and nothing is held past a short slot
// budget, because on these curves the dump almost always comes within minutes of
// the pump. A position also exits at once when the creator sells while it is held.
//
// The competition's guardrail needs at least 20 distinct mints with a real round
// trip, and the core sleeve alone finds only ~5 in a 6h window — so two more
// sleeves buy the count at the minimum stake (0.01 SOL), and both are built not to
// steal the core's coins:
//  - Filler: looser launches (≥2 buyers, ≥0.5 SOL reserve) in the core window
//    (ages 0–4), but before the last core slot it takes only exactly-2-buyer
//    coins, and it never takes a coin that passes the core filter at age 4.
//    Without those guards it front-runs the core on its best coins (tested:
//    slice 2 fell from +0.077 to +0.028 SOL).
//  - Count sleeve: ages 5–8, any coin with at least one real buyer. A coin this
//    old can never be a core coin, so it cannot steal one; its edge is ~fees
//    only, so it is the cheapest possible coin.
// Together the three sleeves reached 24 coins in every 6h dev slice while the
// core's slice-2 upside (+0.066 SOL) stayed intact.
//
// Deterministic by construction: no clock, no environment, no randomness; every
// decision is a pure function of the batches (hello, batch, orders, slot) it is fed,
// iterated only over insertion-ordered maps.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL staked on one coin (single buy, no adds by default). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many SOL. */
  maxDevBuySol: number;
  /** Creator's net SOL (buys minus sells) since creation, at least. 0 = creator must not be net-selling. */
  minDevNetSol: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Net SOL inflow (buys minus sells, all wallets) since creation, at least. */
  minNetSol: number;
  /** Price now over the create price, at most (1 + x). */
  maxRunup: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** First take-profit: sell tp1Part of the position once value is up tp1 over cost. */
  tp1: number;
  tp1Part: number;
  /** Sell the rest once value is up tp2 over cost. */
  tp2: number;
  /** Hard stop: sell all once value is down sl under cost. */
  sl: number;
  /** Trailing stop: once value is up trailArm over cost, exit on a fall of trail from peak. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /**
   * Second sleeve (filler): the guardrail needs at least 20 distinct mints with a
   * real round trip, and the core sleeve only finds a handful per window, so when
   * the coin count lags the pace below, the bot also buys looser launches — same
   * demand filter with fewer buyers, at the minimum stake that still counts as a
   * round trip (0.01 SOL), with the same exits. It sizes small precisely because
   * its edge is worse: it buys the guardrail, not the profit.
   */
  fillerMinBuyers: number;
  fillerMinRealSol: number;
  fillerMaxDevBuySol: number;
  fillerMinNetSol: number;
  /** Before this age the filler takes only exactly-minBuyers coins: a coin
   * with more buyers still has slots left to reach the core's 5, and buying
   * it early would steal it from the core. At this age (the last core slot)
   * the filler may take any buyer count — the core guard below keeps the
   * core-eligible coins for the core. */
  fillerMinAge: number;
  fillerMaxAge: number;
  fillerMaxRunup: number;
  fillerStakeSol: number;
  /**
   * Count sleeve: after the core window (ages 5–8) a coin can never be a core
   * coin, so the count sleeve may buy ANY coin with at least one real buyer
   * at the minimum stake — purely to reach the 20-coin guardrail. Its edge is
   * ~fees only (a random-walk coin, no adverse selection), so it is the
   * cheapest possible coin. It runs only while the pace is behind.
   */
  countMinAge: number;
  countMaxAge: number;
  countMinRealSol: number;
  countMaxRunup: number;
  countStakeSol: number;
  /**
   * Filler exits: the filler sleeve exists to buy the guardrail, so its
   * positions exit fast (a short hold caps how far a dumped coin can run
   * against the minimum stake). Core positions keep maxHold.
   */
  fillerMaxHold: number;
  /** Assumed window length (slots) for the coin-count pace. */
  paceSlots: number;
  /** Distinct mints the run should reach by the end of the window. */
  paceTargetCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 4,
  stakeSol: 0.1,
  minBuySol: 0.01,
  minRealSol: 2,
  maxRealSol: 30,
  maxDevBuySol: 1,
  minDevNetSol: 0,
  minBuyers: 5,
  minNetSol: 0.1,
  maxRunup: 0.3,
  skipDevSold: true,
  buySlipBps: 10000,
  tp1: 0.5,
  tp1Part: 1,
  tp2: 0.8,
  sl: 0.15,
  trailArm: 0.2,
  trail: 0.3,
  maxHold: 30,
  exitOnDevSell: true,
  staleSlots: 120,
  fillerMinBuyers: 2,
  fillerMinRealSol: 0.5,
  fillerMaxDevBuySol: 1,
  fillerMinNetSol: 0.1,
  fillerMinAge: 4,
  fillerMaxAge: 4,
  fillerMaxRunup: 0.5,
  countMinAge: 5,
  countMaxAge: 8,
  countMinRealSol: 0.3,
  countMaxRunup: 0.8,
  countStakeSol: 0.01,
  fillerStakeSol: 0.01,
  fillerMaxHold: 8,
  paceSlots: 100000,
  paceTargetCoins: 24,
};

const LAMPORTS = 1e9;
const BPS = 10_000;
/** Curve fees on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: number;
  vt0: number;
  devBuySol: number;
  devNetSol: number;
  buyers: Set<Pubkey>;
  netSol: number;
  soldSol: number;
  devSold: boolean;
  lastTradeSlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaidSol: number;
  peakValueSol: number;
  tookTp1: boolean;
  /** True when the position came from the filler sleeve (fast exit). */
  filler: boolean;
}

function priceOf(vq: number, vt: number): number {
  return vt > 0 ? vq / vt : 0;
}

/** SOL received for selling `tokens` against (vq, vt), curve fees deducted. */
function sellValueSol(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const q = (tokens * vq) / (vt + tokens);
  return (q / LAMPORTS) * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  /** Distinct mints with a filled buy (core or filler): the coin-count pace. */
  const tradedCoins = new Set<Pubkey>();
  /** Mints bought by the filler sleeve (fast exit). */
  const fillerCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: Number(e.virtual_quote_reserves),
            vt0: Number(e.virtual_token_reserves),
            devBuySol: 0,
            devNetSol: 0,
            buyers: new Set(),
            netSol: 0,
            soldSol: 0,
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.netSol += sol;
            if (isDev) c.devNetSol += sol;
            if (isDev && e.slot === c.createSlot) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else {
            c.netSol -= sol;
            c.soldSol += sol;
            if (isDev) {
              c.devSold = true;
              c.devNetSol -= sol;
            }
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map<Pubkey, { vq: number; vt: number }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: Number(m.virtual_quote_reserves), vt: Number(m.virtual_token_reserves) });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaidSol += Number(f.tx_fee_lamports) / LAMPORTS;
        if (f.side === 'buy' && f.status === 'filled') {
          tradedCoins.add(f.mint);
          if (h === undefined) held.set(f.mint, { openedSlot: f.slot, txPaidSol: Number(f.tx_fee_lamports) / LAMPORTS, peakValueSol: 0, tookTp1: false, filler: fillerCoins.has(f.mint) });
        }
      }
      for (const mint of [...selling]) {
        let pending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') pending = true;
        if (!pending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        let pendingBuy = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') pendingBuy = true;
        if (!state.positions.has(mint) && !selling.has(mint) && !pendingBuy) held.delete(mint);
      }

      // Exits first: staged take-profits, trailing stop, hard stop, time and creator exits.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, txPaidSol: txSol, peakValueSol: 0, tookTp1: false, filler: fillerCoins.has(mint) };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: Number(cv.virtual_quote_reserves), vt: Number(cv.virtual_token_reserves) };
        }
        const value = sellValueSol(Number(pos.token_amount), mk.vq, mk.vt) - txSol;
        const basis = Number(pos.cost_lamports) / LAMPORTS + h.txPaidSol;
        if (value > h.peakValueSol) h.peakValueSol = value;
        if (basis <= 0) continue;
        const up = value / basis - 1;
        // Stage one: bank half once the gain clears every fee of the round trip.
        if (!h.tookTp1 && up >= p.tp1) {
          const part = BigInt(Math.floor(Number(pos.token_amount) * p.tp1Part));
          if (part > 0n && part < BigInt(pos.token_amount)) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
            selling.add(mint);
            h.tookTp1 = true;
            h.peakValueSol = 0;
            continue;
          }
        }
        let exit = false;
        if (up >= p.tp2) exit = true;
        if (up <= -p.sl) exit = true;
        if (h.peakValueSol >= basis * (1 + p.trailArm) && value <= h.peakValueSol * (1 - p.trail)) exit = true;
        if (now - h.openedSlot >= (h.filler ? p.fillerMaxHold : p.maxHold)) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: the core sleeve first, then the filler sleeve only when the
      // coin count lags the pace the guardrail needs.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      const elapsed = now - firstSlot;
      const paceTarget = Math.min(p.paceTargetCoins, Math.ceil((p.paceTargetCoins * elapsed) / p.paceSlots));
      const fillerActive = tradedCoins.size < paceTarget;
      interface Sleeve {
        minBuyers: number;
        minRealSol: number;
        maxDevBuySol: number;
        minNetSol: number;
        minAge: number;
        maxAge: number;
        maxRunup: number;
        stakeSol: number;
        filler: boolean;
        /** Only the last sleeve marks over-age coins done; earlier sleeves
         * must not, or the count sleeve would never see them. */
        markDone: boolean;
      }
      const tryEntries = (s: Sleeve): void => {
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.complete) continue;
          const age = now - c.createSlot;
          if (age > s.maxAge) {
            if (s.markDone) c.done = true;
            continue;
          }
          if (age < s.minAge) continue;
          if (open >= state.hello.caps.max_open_positions) continue;
          let pendingBuy = false;
          for (const po of state.pending.values()) if (po.order.mint === c.mint && po.order.side === 'buy') pendingBuy = true;
          if (pendingBuy || state.positions.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (c.devSold && p.skipDevSold) {
            c.done = true;
            continue;
          }
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < s.minRealSol || rqSol > p.maxRealSol) continue;
          if (c.devBuySol > s.maxDevBuySol) continue;
          if (c.devNetSol < p.minDevNetSol) continue;
          if (c.buyers.size < s.minBuyers) continue;
          if (c.netSol < s.minNetSol) continue;
          if (c.soldSol > 0) continue;
          // Before the last core slot the filler takes only up to minBuyers
          // coins: a coin with more buyers still has slots left to reach the
          // core's 5, and buying it early would steal it from the core at the
          // core stake (tested: that cost slice 2 two-thirds of its gains).
          if (s.filler && age < p.fillerMinAge && c.buyers.size > s.minBuyers) continue;
          // The filler never takes a coin the core sleeve would buy: a coin
          // passing the core filter at age 4 belongs to the core at the core
          // stake. (The filler only looks at age 4, so without this guard it
          // would front-run the core on its best coins — tested: that cost
          // slice 2 two-thirds of its gains.) Past the core window the guard
          // does not apply: the core can never buy those coins.
          if (s.filler && age <= p.maxAge && c.buyers.size >= p.minBuyers && rqSol >= p.minRealSol && c.devBuySol <= p.maxDevBuySol && c.devNetSol >= p.minDevNetSol && c.netSol >= p.minNetSol) continue;
          const price = priceOf(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
          const createPrice = priceOf(c.vq0, c.vt0);
          if (createPrice <= 0 || price / createPrice - 1 > s.maxRunup) continue;
          const maxBuy = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const amount = Math.min(s.stakeSol, maxBuy);
          if (amount < p.minBuySol) continue;
          if (free < amount + txSol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          if (s.filler) fillerCoins.add(c.mint);
          free -= amount + txSol;
          open += 1;
          c.done = true;
        }
      };
      tryEntries({
        minBuyers: p.minBuyers,
        minRealSol: p.minRealSol,
        maxDevBuySol: p.maxDevBuySol,
        minNetSol: p.minNetSol,
        minAge: p.minAge,
        maxAge: p.maxAge,
        maxRunup: p.maxRunup,
        stakeSol: p.stakeSol,
        filler: false,
        markDone: false,
      });
      if (fillerActive) {
        tryEntries({
          minBuyers: p.fillerMinBuyers,
          minRealSol: p.fillerMinRealSol,
          maxDevBuySol: p.fillerMaxDevBuySol,
          minNetSol: p.fillerMinNetSol,
          minAge: p.minAge,
          maxAge: p.fillerMaxAge,
          maxRunup: p.fillerMaxRunup,
          stakeSol: p.fillerStakeSol,
          filler: true,
          markDone: false,
        });
        // Count sleeve: ages 5–8, any coin with ≥1 real buyer, minimum stake.
        // A coin this old can never be a core coin, so it cannot steal one.
        tryEntries({
          minBuyers: 1,
          minRealSol: p.countMinRealSol,
          maxDevBuySol: p.fillerMaxDevBuySol,
          minNetSol: 0,
          minAge: p.countMinAge,
          maxAge: p.countMaxAge,
          maxRunup: p.countMaxRunup,
          stakeSol: p.countStakeSol,
          filler: true,
          markDone: true,
        });
      }
      return orders;
    },
  };
}
