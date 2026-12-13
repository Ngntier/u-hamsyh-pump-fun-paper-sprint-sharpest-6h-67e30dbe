// Pullback ladder: a deterministic paper trader for pump.fun bonding curves.
//
// Idea, in one breath: chasing a burst means filling two slots after the crowd
// and paying 2.5% round-trip fees for the privilege, so this bot does the
// opposite. It waits for a curve that has already proven a strong uptrend
// over roughly a thousand slots, then buys the first shallow pullback in that
// trend while real SOL reserves are deep enough for a meaningful ticket.
// A separate sleeve of tiny trades on quiet liquid curves keeps the distinct
// coin count safely past the guardrail without bleeding fees.
//
// The hello message fixes the caps and fees; every batch then brings one
// slot of events, the fills for orders sent two slots earlier, and marks for
// held coins. Orders are decided purely from that stream: no clock, no
// randomness, no environment, so two runs produce identical action logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy knobs (all in SOL, slots, or plain ratios) -------------------
const MIN_REAL_SOL = 20; // deep enough reserves for a real ticket and exit
const MAX_REAL_SOL = 78; // near completion the curve is about to vanish
const TREND_WINDOW = 1000; // slots over which the uptrend must be proven
const MIN_TREND_GAIN = 0.7; // a strong, already-established climb
const PULLBACK_WINDOW = 90; // slots of the dip we are buying
const PULLBACK_MIN = -0.18; // a real dip, but deeper is a breakdown
const PULLBACK_MAX = -0.07; // shallow rests keep falling; buy the deeper wash
const MIN_PULLBACK_NET = -2.5; // selling pressure, but not capitulation
const MIN_PULLBACK_BUYERS = 3; // somebody is still bidding the dip
const MAX_TICKET_SOL = 0.65; // hard cap per position, whatever the curve allows
const MIN_TICKET_SOL = 0.08;
const BUY_SLIPPAGE_BPS = 500; // a rejected buy costs nothing; refuse to chase
const SELL_SLIPPAGE_BPS = 1200; // exits should actually happen
const TAKE_PROFIT = 0.2;
const TRAIL_ARM = 0.1; // trailing exit arms once up this much
const TRAIL_GIVEBACK = 0.06; // ...and fires on this retrace from the peak
const STOP_LOSS = -0.1;
const STALE_SLOTS = 600; // time stop when the trade goes nowhere
const HARD_HOLD_SLOTS = 1400;
const QUIET_SLOTS = 300; // no trades at all for this long: leave
const DISTINCT_TARGET = 26; // distinct finished coins to stay safely legal
const LOSS_BRAKE_SOL = -1.2; // beyond this, only tiny guardrail trades
const REENTRY_COOLDOWN = 1500; // slots before the same mint may be bought again

interface TapePrint {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  price: number;
}

interface CoinWatch {
  prints: TapePrint[]; // recent trades, oldest first, pruned to a few windows
  firstSeenSlot: number;
  lastTradeSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number; // SOL per token actually paid, fees folded in
  peakPrice: number;
  costSol: number;
}

const watch = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const startedCoins = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const finishedCoins = new Set<string>(); // mints fully sold after such a buy
const lastExitSlot = new Map<string, number>();
let startSlot = -1;
let batchesSeen = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// Fold this batch's events into the per-coin tape before deciding anything.
function absorbTape(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!watch.has(event.mint)) {
        watch.set(event.mint, { prints: [], firstSeenSlot: event.slot, lastTradeSlot: event.slot });
      }
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    let coin = watch.get(event.mint);
    if (!coin) {
      coin = { prints: [], firstSeenSlot: event.slot, lastTradeSlot: event.slot };
      watch.set(event.mint, coin);
    }
    coin.lastTradeSlot = event.slot;
    coin.prints.push({
      slot: event.slot,
      sol: Number(BigInt(event.quote_amount)) / SOL,
      isBuy: event.is_buy,
      user: event.user,
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
    });
    // Keep well past the trend window so window-edge prices survive.
    const cutoff = event.slot - (TREND_WINDOW + 800);
    while (coin.prints.length > 0 && coin.prints[0].slot < cutoff) coin.prints.shift();
    if (coin.prints.length > 1200) coin.prints.splice(0, coin.prints.length - 1200);
    touched.add(event.mint);
  }
  return touched;
}

interface Flow {
  net: number;
  buyVolume: number;
  sellVolume: number;
  trades: number;
  buyers: number;
  windowGain: number;
  sprintGain: number;
}

function readFlow(coin: CoinWatch, nowSlot: number, nowPrice: number, windowSlots: number): Flow {
  let buyVolume = 0;
  let sellVolume = 0;
  let trades = 0;
  const buyers = new Set<string>();
  let windowStartPrice = 0;
  let sprintStartPrice = 0;
  for (const print of coin.prints) {
    if (print.slot >= nowSlot - windowSlots) {
      if (windowStartPrice === 0) windowStartPrice = print.price;
      trades += 1;
      if (print.isBuy) {
        buyVolume += print.sol;
        buyers.add(print.user);
      } else {
        sellVolume += print.sol;
      }
    }
    if (print.slot >= nowSlot - 12 && sprintStartPrice === 0) {
      sprintStartPrice = print.price;
    }
  }
  const gain = (from: number) => (from > 0 && nowPrice > 0 ? nowPrice / from - 1 : 0);
  return {
    net: buyVolume - sellVolume,
    buyVolume,
    sellVolume,
    trades,
    buyers: buyers.size,
    windowGain: gain(windowStartPrice),
    sprintGain: gain(sprintStartPrice),
  };
}

// Track fills so guardrail bookkeeping and entry prices reflect reality,
// including the harness's own closes when a curve completes.
function absorbFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const quoteSol = Number(BigInt(fill.quote_lamports)) / SOL;
    if (fill.side === 'buy') {
      if (quoteSol >= 0.01) startedCoins.add(fill.mint);
      const tokens = Number(BigInt(fill.token_amount));
      if (tokens > 0 && quoteSol > 0) {
        const paid = (quoteSol * SOL) / tokens; // lamports per token, fees in
        const prior = openTrades.get(fill.mint);
        if (prior) {
          const totalCost = prior.costSol + quoteSol;
          prior.entryPrice = (prior.entryPrice * prior.costSol + paid * quoteSol) / totalCost;
          prior.costSol = totalCost;
        } else {
          openTrades.set(fill.mint, {
            entrySlot: fill.slot,
            entryPrice: paid,
            peakPrice: paid,
            costSol: quoteSol,
          });
        }
      }
    } else {
      lastExitSlot.set(fill.mint, fill.slot);
      if (!state.positions.has(fill.mint)) {
        openTrades.delete(fill.mint);
        if (startedCoins.has(fill.mint)) finishedCoins.add(fill.mint);
      }
    }
  }
  // A position can also vanish via completion/flattening without our sell.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint)) {
      openTrades.delete(mint);
      if (startedCoins.has(mint)) finishedCoins.add(mint);
      if (!lastExitSlot.has(mint)) lastExitSlot.set(mint, batch.slot);
    }
  }
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    total += (Number(holding.token_amount) * curvePrice(state, mint)) / SOL;
  }
  return total;
}

function exitOrders(state: BotState, batch: Batch, pendingMints: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const trade = openTrades.get(mint);
    // curvePrice is virtual lamports per token, exactly the units entryPrice
    // was stored in (lamports spent per token received), so compare directly.
    const price = curvePrice(state, mint);
    if (!trade || price <= 0) continue;
    if (price > trade.peakPrice) trade.peakPrice = price;
    const gain = price / trade.entryPrice - 1;
    const held = batch.slot - trade.entrySlot;
    const coin = watch.get(mint);
    const quietFor = coin ? batch.slot - coin.lastTradeSlot : held;
    const flow = coin ? readFlow(coin, batch.slot, price, PULLBACK_WINDOW) : null;

    let reason = '';
    // Guardrail-sleeve tickets are tiny by design: bank the distinct coin
    // quickly instead of letting one squat on a position slot.
    if (trade.costSol < 0.03 && (held >= 100 || gain >= 0.05 || gain <= -0.05)) reason = 'guardrail-done';
    else if (gain >= TAKE_PROFIT) reason = 'take-profit';
    else if (trade.peakPrice / trade.entryPrice - 1 >= TRAIL_ARM && price <= trade.peakPrice * (1 - TRAIL_GIVEBACK)) reason = 'trail';
    else if (gain <= STOP_LOSS) reason = 'stop';
    else if (held >= HARD_HOLD_SLOTS) reason = 'hard-time';
    else if (held >= STALE_SLOTS && gain < 0.03) reason = 'stale';
    else if (held >= 200 && quietFor >= QUIET_SLOTS) reason = 'quiet';
    else if (held >= 150 && flow && flow.net < -3 && gain < 0) reason = 'outflow';
    if (!reason) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pendingMints.add(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
}

function entryCandidates(
  state: BotState,
  batch: Batch,
  touched: Set<string>,
  pendingMints: Set<string>,
  brakeOn: boolean,
): Candidate[] {
  const candidates: Candidate[] = [];
  const preferFresh = finishedCoins.size < DISTINCT_TARGET;
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (preferFresh && startedCoins.has(mint)) continue;
    const exitedAt = lastExitSlot.get(mint);
    if (exitedAt !== undefined && batch.slot - exitedAt < REENTRY_COOLDOWN) continue;

    const reserves = realSol(state, mint);
    if (reserves < MIN_REAL_SOL || reserves > MAX_REAL_SOL) continue;

    const coin = watch.get(mint);
    if (!coin) continue;
    const price = curvePrice(state, mint);
    // The trend must be real: price well above where it sat a thousand slots
    // ago, on a tape we actually observed for most of that span.
    if (batch.slot - coin.firstSeenSlot < TREND_WINDOW * 0.7) continue;
    const trend = readFlow(coin, batch.slot, price, TREND_WINDOW);
    if (trend.windowGain < MIN_TREND_GAIN) continue;
    if (trend.net <= 0) continue;
    // The entry is the dip inside that trend, not the trend's vertical part.
    const dip = readFlow(coin, batch.slot, price, PULLBACK_WINDOW);
    if (dip.windowGain < PULLBACK_MIN || dip.windowGain > PULLBACK_MAX) continue;
    if (dip.net < MIN_PULLBACK_NET) continue;
    if (dip.buyers < MIN_PULLBACK_BUYERS) continue;
    if (dip.sprintGain < -0.08) continue; // still falling knife this minute

    // Rank by trend strength tempered by dip depth: the cleanest setup is a
    // powerful climb resting, not collapsing.
    const score = Math.min(trend.windowGain, 2) + dip.windowGain * 2 + Math.min(dip.buyers, 10) / 50;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    let ticket = Math.min(capSol * 0.95, MAX_TICKET_SOL);
    if (brakeOn) ticket = Math.min(ticket, 0.02);
    if (ticket < MIN_TICKET_SOL && !brakeOn) continue;
    if (ticket < 0.012) continue;
    candidates.push({ mint, score, ticketSol: ticket });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

await runBot({
  onHello(state) {
    startSlot = -1;
    batchesSeen = 0;
    void state;
  },
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    batchesSeen += 1;
    const touched = absorbTape(batch);
    absorbFills(state, batch);

    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    const orders: OrderInput[] = exitOrders(state, batch, pendingMints);

    const pnlSol = equitySol(state) - Number(state.hello.capital.lamports) / SOL;
    const brakeOn = pnlSol <= LOSS_BRAKE_SOL;
    if (brakeOn && finishedCoins.size >= 22) return orders.slice(0, 16);

    const maxPositions = state.hello.caps.max_open_positions;
    let slotsFree = maxPositions - state.committedPositionCount();
    // Sells sent this batch free their slot only once filled, so stay honest:
    // committedPositionCount already counts held mints, pending buys included.
    let freeCash = Number(state.freeCashLamports()) / SOL;
    for (const order of orders) freeCash -= 0.0002; // tx fee headroom per exit

    if (slotsFree > 0 && orders.length < 16) {
      const candidates = entryCandidates(state, batch, touched, pendingMints, brakeOn);
      for (const candidate of candidates) {
        if (slotsFree <= 0 || orders.length >= 16) break;
        if (candidate.ticketSol + 0.001 > freeCash) continue;
        if (freeCash - candidate.ticketSol < 0.25 && !brakeOn) continue; // keep a cash cushion
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(candidate.ticketSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingMints.add(candidate.mint);
        slotsFree -= 1;
        freeCash -= candidate.ticketSol;
      }
    }

    // Guardrail insurance: the final window is only six hours, so if finished
    // distinct coins fall behind the pace that reaches the mid-twenties well
    // before it ends, spend a few tiny tickets on quiet, liquid curves where
    // the expected cost is little more than the round-trip fee.
    const elapsed = batch.slot - startSlot;
    const paceNeeded = (DISTINCT_TARGET * elapsed) / 80000;
    const behindPace = elapsed > 8000 && finishedCoins.size < paceNeeded;
    // Count tiny guardrail positions already open so they never crowd out
    // the alpha sleeve: at most one normally, two when badly behind.
    let tinyOpen = 0;
    for (const trade of openTrades.values()) if (trade.costSol < 0.03) tinyOpen += 1;
    if (behindPace && slotsFree > 0 && orders.length < 16 && freeCash > 0.1) {
      let guardrailBuys = 0;
      const maxGuardrailBuys = Math.max(0, (elapsed > 55000 ? 2 : 1) - tinyOpen);
      for (const mint of touched) {
        if (guardrailBuys >= maxGuardrailBuys || slotsFree <= 0 || orders.length >= 16) break;
        if (startedCoins.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserves = realSol(state, mint);
        if (reserves < 18 || reserves > 82) continue;
        const coin = watch.get(mint);
        if (!coin) continue;
        const flow = readFlow(coin, batch.slot, curvePrice(state, mint), PULLBACK_WINDOW);
        if (flow.trades > 8 || Math.abs(flow.net) > 0.6 || Math.abs(flow.windowGain) > 0.08) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(0.015 * SOL)),
          max_slippage_bps: 600,
        });
        pendingMints.add(mint);
        slotsFree -= 1;
        guardrailBuys += 1;
      }
    }
    return orders.slice(0, 16);
  },
});
