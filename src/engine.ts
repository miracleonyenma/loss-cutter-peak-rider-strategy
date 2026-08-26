/**
 * Loss Cutter Peak Rider Engine
 *
 * Ethos: losses are cut the instant they exist; winners are never cut short.
 *
 * Management (the core of this engine, runs every closed candle per position):
 *   1. CUT   — any candle that closes with the position in the red (beyond
 *              CUT_TOLERANCE_PCT, default 0 — even a hair under water) exits
 *              immediately (bypassLlm close — no agent latency, no grace window).
 *   2. RIDE  — green positions are never time-scratched. They exit only on:
 *              • TAKE_PROFIT_PCT — candle close reaches the fixed TP (index %), or
 *              • PEAK TRAIL — once close-PnL ≥ PEAK_ARM_PCT the peak is tracked;
 *                giving back PEAK_GIVEBACK_FRACTION of the peak exits with the
 *                rest kept. Between entry and arming, the loss cutter is the
 *                only exit — a winner that retraces to red is cut like any loss.
 *
 * Entries are chosen to maximise the odds of being green on the very next candle:
 *   • CONFIRM_CANDLES consecutive closes in the same direction
 *   • last candle body ≥ BODY_FRACTION of its range (conviction, not a doji)
 *   • close beyond the previous candle's extreme (follow-through)
 *   • EMA9/EMA21 alignment agrees with the direction
 *   • RSI not already exhausted in the direction of entry
 *
 * Actions: buy/sell on spot; explicit intents (open_long/close_long/open_short/close_short)
 * on perpetual AND contract products — Deriv directional contract families reject buy/sell.
 */

import { EventEmitter } from "events";
import { randomUUID }   from "crypto";
import type {
  IQuantEngine,
  EngineContext,
  EngineManifest,
  IndicatorConfig,
  Signal,
  SignalAction,
  Candle,
  Orderbook,
  OrderbookUpdate,
} from "@agentic-trading/shared";

// ─── Manifest ─────────────────────────────────────────────────────────────────

export const manifest: EngineManifest = {
  name:    "Loss Cutter Peak Rider Engine",
  version: "1.1.0",
  description:
    "Asymmetric exits: any candle closing with the position in the red — even marginally — is " +
    "cut instantly, no grace window. Winners are never time-scratched: they ride until a fixed " +
    "take-profit or until a peak-retrace trail fires after the position gives back a fraction " +
    "of its best candle-close PnL. Entries reuse the measured fade/trend-rider burst logic. " +
    "After losses, an escalating mechanical cooldown pauses entries — rapid re-probing into " +
    "whipsaw chop was this engine's measured failure mode on synchronized-bust days.",

  indicators: {
    ema9:                { type: "number", description: "9-period EMA (fast trend line)." },
    ema21:               { type: "number", description: "21-period EMA (slow trend line)." },
    rsi14:               { type: "number", description: "RSI-14 (0–100)." },
    confirmCandles:      { type: "number", description: "Consecutive same-direction closed candles behind this entry." },
    bodyFraction:        { type: "number", description: "Body/range fraction of the last closed candle (0–1). Higher = more conviction." },
    followThrough:       { type: "number", description: "1 when the close broke the previous candle's extreme in the entry direction." },
    avgRangePct:         { type: "number", description: "Average candle range over the lookback window as % of price. Volatility yardstick." },
    positionPnlPct:      { type: "number", description: "Management signals only: current position PnL as % of entry (index terms, before costs)." },
    peakPnlPct:          { type: "number", description: "Management signals only: best candle-close PnL % seen for this position." },
    candlesHeld:         { type: "number", description: "Management signals only: closed candles since the position was first seen." },
    manageReason:        { type: "number", description: "Management exit reason: 1 = loss cut (red candle close), 2 = peak retrace (profit keep), 3 = take-profit hit." },
    suggestedEntryPrice: { type: "number", description: "Recommended limit price. Entries: passive bestBid/bestAsk per FILL_MODE. Exits: bestBid (long) / bestAsk (short)." },
    suggestedStopPrice:  { type: "number", description: "Disaster stop for the entry: entry ∓ STOP_RANGE_MULT × average range. The engine's per-candle audit exits far earlier in most cases." },
    bestBid:             { type: "number", description: "Best bid at signal time." },
    bestAsk:             { type: "number", description: "Best ask at signal time." },
    spreadPct:           { type: "number", description: "Bid-ask spread as % of mid-price." },
    openPositionCount:   { type: "number", description: "Open positions at signal time." },
    entryMode:           { type: "number", description: "1 = fade (against the trigger candle, mean-reversion), 0 = follow (with the trigger candle, momentum), 2 = trend-rider (WITH a strong drift, entered on a counter-drift pullback burst — fires only when |driftPct| ≥ TREND_GATE_PCT)." },
    driftPct:            { type: "number", description: "Net price drift over DRIFT_LOOKBACK candles as % — the regime yardstick behind the severe-drift entry guard." },
    lossCooldownRemaining: { type: "number", description: "Closed candles left in the mechanical post-loss cooldown; entries are suppressed while > 0." },
  },

  params: {
    CUT_TOLERANCE_PCT: {
      label:       "Loss Cut Tolerance %",
      description: "A candle close with PnL below −this % of entry cuts the position instantly. Default 0 — ANY red close is cut, even a marginal one. Small positive values (e.g. 0.05) tolerate spread noise.",
      type:        "number",
      required:    false,
      default:     0,
    },
    MIN_HOLD_CANDLES: {
      label:       "Min Hold Candles",
      description: "Closed candles before the loss cutter activates. Default 0 — active from the very first candle close. Raise to 1 to give entries one candle of room.",
      type:        "number",
      required:    false,
      default:     0,
    },
    TAKE_PROFIT_PCT: {
      label:       "Take Profit % (index)",
      description: "Candle close with PnL at or above this % of entry exits with full profit. Default 0.5 (≈150% of stake at ×300 multiplier). 0 disables — winners then exit only on the peak trail.",
      type:        "number",
      required:    false,
      default:     0.5,
    },
    PEAK_ARM_PCT: {
      label:       "Peak Trail Arm %",
      description: "Close-PnL % of entry at which the peak-retrace trail arms. Below this, only the loss cutter manages the position. Default 0.1.",
      type:        "number",
      required:    false,
      default:     0.1,
    },
    PEAK_GIVEBACK_FRACTION: {
      label:       "Peak Giveback Fraction",
      description: "Once armed, exit when close-PnL falls to peak × (1 − this). 0.3 = keep at least 70% of the peak. Lower = tighter, exits closer to the peak.",
      type:        "number",
      required:    false,
      default:     0.3,
    },
    CONFIRM_CANDLES: {
      label:       "Confirmation Candles",
      description: "Consecutive same-direction closed candles required before entering. Default 1 — the body-conviction and follow-through gates already filter noise; higher values enter later and chase on mean-reverting markets.",
      type:        "number",
      required:    false,
      default:     1,
    },
    ENTRY_MODE: {
      label:       "Entry Mode",
      description: "'fade' (default) = enter AGAINST the breakout candle — mean-reversion, measured profitable on synthetic indices where strong candles revert. 'follow' = enter WITH the breakout candle — momentum, for genuinely trending markets. Guardian management is identical in both modes.",
      type:        "select",
      options:     ["fade", "follow"],
      required:    false,
      default:     "fade",
    },
    DRIFT_LOOKBACK: {
      label:       "Drift Lookback (candles)",
      description: "Window for the severe-drift guard's net price change. Default 48 (4h on 5m candles).",
      type:        "number",
      required:    false,
      default:     48,
    },
    DRIFT_GUARD_PCT: {
      label:       "Severe Drift Guard %",
      description: "Skip FADE entries whose direction opposes a net drift larger than this % over the lookback. 0 disables.",
      type:        "number",
      required:    false,
      default:     1.2,
    },
    TREND_GATE_PCT: {
      label:       "Trend-Rider Gate %",
      description: "When |drift| over the lookback exceeds this %, fade mode switches to trend-riding: enter WITH the drift on counter-drift pullback bursts. Measured: +$91 on a −5% session the pure fade lost −$89 on, while keeping the ranging-window profit. 0 disables the trend path.",
      type:        "number",
      required:    false,
      default:     1.5,
    },
    BODY_FRACTION: {
      label:       "Min Body Fraction",
      description: "Last closed candle's body must be at least this fraction of its high-low range (0–1). Filters indecision candles. Default 0.6.",
      type:        "number",
      required:    false,
      default:     0.6,
    },
    STOP_RANGE_MULT: {
      label:       "Disaster Stop (× avg range)",
      description: "Suggested hard stop distance as a multiple of the average candle range. This is a backstop only — the per-candle audit normally exits first. Default 2.",
      type:        "number",
      required:    false,
      default:     2,
    },
    MAX_POSITIONS: {
      label:       "Max Concurrent Positions",
      description: "New entries are suppressed at this many open positions. Default 1 — this engine babysits few positions well rather than many badly.",
      type:        "number",
      required:    false,
      default:     1,
    },
    ALLOW_SHORTS: {
      label:       "Allow Shorts",
      description: "Enable short entries (open_short) on perpetual and contract products (e.g. Deriv MULTDOWN). Ignored on spot.",
      type:        "boolean",
      required:    false,
      default:     true,
    },
    FILL_MODE: {
      label:       "Fill Mode",
      description: "'passive' = enter at the near touch (bestBid for longs); 'aggressive' = cross the spread for an immediate fill.",
      type:        "select",
      options:     ["passive", "aggressive"],
      required:    false,
      default:     "passive",
    },
    MAX_SPREAD_PCT: {
      label:       "Max Spread % (auto-aggressive)",
      description: "Above this spread % of mid, entries price aggressively so orders fill rather than sit stale.",
      type:        "number",
      required:    false,
      default:     0.5,
    },
    RSI_LONG_MAX: {
      label:       "RSI ceiling for longs",
      description: "Skip long entries when RSI-14 is above this (already stretched). Default 75.",
      type:        "number",
      required:    false,
      default:     75,
    },
    RSI_SHORT_MIN: {
      label:       "RSI floor for shorts",
      description: "Skip short entries when RSI-14 is below this. Default 25.",
      type:        "number",
      required:    false,
      default:     25,
    },
    LOSS_COOLDOWN_CANDLES: {
      label:       "Loss Cooldown (candles)",
      description: "Closed candles to pause entries after a losing exit, doubling per consecutive loss (3 → 6 → 12…) up to the cap. Deterministic engine-level version of the agents' churn veto. Positions that vanish outside the engine (contract stop-outs) count as losses. 0 disables.",
      type:        "number",
      required:    false,
      default:     3,
    },
    LOSS_COOLDOWN_MAX: {
      label:       "Loss Cooldown Cap (candles)",
      description: "Upper bound for the escalating post-loss cooldown. Default 12 (1h on 5m candles).",
      type:        "number",
      required:    false,
      default:     12,
    },
  },

  compatibility: {
    schemaVersion: 2,
    exchanges: ["*"],
    products: ["spot", "perpetual", "contract"],
    markets: ["*"],
    intervals: ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"],
    requiredCapabilities: [],
    emittedActions: ["buy", "sell", "open_long", "close_long", "open_short", "close_short"],
    requireExplicitIntents: true,
  },
};

// ─── Per-position audit state ─────────────────────────────────────────────────

interface RideState {
  candlesHeld:   number;  // closed candles since first seen
  peakPnlPct:    number;  // best candle-close PnL % seen
  armed:         boolean; // peak trail armed (close-PnL reached PEAK_ARM_PCT)
  lastAuditTime: number;  // candle time of the last audit (dedupe)
}

// ─── Engine factory ───────────────────────────────────────────────────────────

export default function createEngine(ctx: EngineContext): IQuantEngine {
  const emitter  = new EventEmitter();
  const log      = ctx.logger.child({ engineId: "loss-cutter-peak-rider" });
  const market   = ctx.config.bot.market;
  const interval = ctx.config.bot.candleInterval;

  let timerId:        ReturnType<typeof setInterval> | null = null;
  let orderbook:      Orderbook | null = null;
  let lastCandleTime  = 0;
  const guard         = new Map<string, RideState>();
  let lossStreak      = 0; // consecutive losing exits (cuts + external stop-outs)
  let cooldownRemaining = 0; // closed candles left with entries suppressed

  function registerOutcome(isLoss: boolean): void {
    if (!isLoss) { lossStreak = 0; return; }
    lossStreak += 1;
    const base = Math.max(0, Math.round(pNum("LOSS_COOLDOWN_CANDLES", 3)));
    if (base === 0) return;
    const cap = Math.max(base, Math.round(pNum("LOSS_COOLDOWN_MAX", 12)));
    cooldownRemaining = Math.max(cooldownRemaining, Math.min(cap, base * 2 ** (lossStreak - 1)));
    log.info({ event: "loss_cooldown", lossStreak, cooldownRemaining }, `Loss cooldown armed: ${cooldownRemaining} candle(s) after ${lossStreak} consecutive loss(es).`);
  }

  function p(key: string, fallback: string): string {
    return ctx.params[key] ?? process.env[key] ?? fallback;
  }
  function pNum(key: string, fallback: number): number {
    const value = Number(p(key, String(fallback)));
    return Number.isFinite(value) ? value : fallback;
  }
  function pBool(key: string, fallback: boolean): boolean {
    const raw = p(key, String(fallback)).toLowerCase();
    return raw === "true" || raw === "1" || raw === "yes";
  }

  function getBestBid(): number | null {
    if (!orderbook?.bids.length) return null;
    return Math.max(...orderbook.bids.map((b) => b.price));
  }
  function getBestAsk(): number | null {
    if (!orderbook?.asks.length) return null;
    return Math.min(...orderbook.asks.map((a) => a.price));
  }

  function entryPriceFor(direction: "long" | "short", fallback: number): number {
    const bid = getBestBid();
    const ask = getBestAsk();
    if (bid === null || ask === null) return fallback;
    const mid        = (bid + ask) / 2;
    const spreadPct  = mid > 0 ? ((ask - bid) / mid) * 100 : 0;
    const aggressive = spreadPct > pNum("MAX_SPREAD_PCT", 0.5) || p("FILL_MODE", "passive") === "aggressive";
    if (direction === "long")  return aggressive ? ask : bid;
    return aggressive ? bid : ask;
  }

  function exitPriceFor(direction: "long" | "short", fallback: number): number {
    const bid = getBestBid();
    const ask = getBestAsk();
    if (direction === "long")  return bid ?? fallback; // hit the bid to leave fast
    return ask ?? fallback;
  }

  function baseSnapshot(price: number) {
    const bid = getBestBid();
    const ask = getBestAsk();
    return {
      market,
      price,
      bestBid:        bid,
      bestAsk:        ask,
      timestamp:      Date.now(),
      candleInterval: interval,
      category:       ctx.exchange.productType === "perpetual" ? "linear" as const : "spot" as const,
      exchangeId:     ctx.exchange.id,
    };
  }

  // ── Per-candle position audit — the heart of this engine ────────────────────

  function auditPositions(current: Candle, avgRangePct: number): Signal[] {
    const cutTolerance = Math.max(0, pNum("CUT_TOLERANCE_PCT", 0));
    const minHold      = Math.max(0, Math.round(pNum("MIN_HOLD_CANDLES", 0)));
    const takeProfit   = Math.max(0, pNum("TAKE_PROFIT_PCT", 0.5));
    const armPct       = Math.max(0.01, pNum("PEAK_ARM_PCT", 0.1));
    const giveback     = Math.min(0.95, Math.max(0.05, pNum("PEAK_GIVEBACK_FRACTION", 0.3)));
    // Spot uses buy/sell; perpetual AND contract (Deriv multipliers) require explicit intents.
    const isSpot       = ctx.exchange.productType === "spot";

    const positions = ctx.getOpenPositions();
    const liveIds   = new Set(positions.map((position) => position.id));
    for (const id of guard.keys()) {
      if (!liveIds.has(id)) {
        // Vanished without an engine exit: a contract stop-out or external close.
        guard.delete(id);
        registerOutcome(true);
      }
    }

    const exits: Signal[] = [];

    for (const position of positions) {
      const direction: "long" | "short" = position.positionSide === "short" ? "short" : "long";
      const entry = position.averageFillPrice ?? position.price;
      if (!Number.isFinite(entry) || entry <= 0) continue;

      let state = guard.get(position.id);
      if (!state) {
        state = { candlesHeld: 0, peakPnlPct: 0, armed: false, lastAuditTime: 0 };
        guard.set(position.id, state);
      }
      if (state.lastAuditTime >= current.time) continue; // one audit per closed candle
      state.lastAuditTime = current.time;
      state.candlesHeld  += 1;

      const dir     = direction === "long" ? 1 : -1;
      const pnlPct  = (dir * (current.close - entry)) / entry * 100;

      state.peakPnlPct = Math.max(state.peakPnlPct, pnlPct);
      if (pnlPct >= armPct) state.armed = true;

      let manageReason = 0;
      let summary      = "";

      if (pnlPct < -cutTolerance && state.candlesHeld > minHold) {
        manageReason = 1;
        summary = `Loss cut: ${direction} closed red at ${pnlPct.toFixed(3)}% (tolerance −${cutTolerance}%) ` +
                  `after ${state.candlesHeld} candle(s). Losing positions are never held.`;
      } else if (takeProfit > 0 && pnlPct >= takeProfit) {
        manageReason = 3;
        summary = `Take profit: ${direction} closed at ${pnlPct.toFixed(3)}% ≥ TP ${takeProfit}% ` +
                  `(peak ${state.peakPnlPct.toFixed(3)}%). Banking the full move.`;
      } else if (state.armed && state.peakPnlPct > 0 && pnlPct <= state.peakPnlPct * (1 - giveback)) {
        manageReason = 2;
        summary = `Peak retrace: ${direction} closed at ${pnlPct.toFixed(3)}% after peaking at ` +
                  `${state.peakPnlPct.toFixed(3)}% (gave back ≥${(giveback * 100).toFixed(0)}% of peak). Keeping the rest.`;
      }

      if (manageReason === 0) continue;

      // Cuts (reason 1) are losses; TP and peak-trail exits keep profit — wins.
      registerOutcome(manageReason === 1);

      const action: SignalAction = isSpot
        ? "sell"
        : (direction === "short" ? "close_short" : "close_long");

      exits.push({
        id:        randomUUID(),
        market,
        timestamp: Date.now(),
        action,
        targetPositionId: position.id,
        strength:  1.0,
        indicators: {
          ema9: null, ema21: null, rsi14: null,
          confirmCandles: null, bodyFraction: null, followThrough: null,
          avgRangePct,
          positionPnlPct: pnlPct,
          peakPnlPct:     state.peakPnlPct,
          candlesHeld:    state.candlesHeld,
          manageReason,
          suggestedEntryPrice: exitPriceFor(direction, current.close),
          suggestedStopPrice:  null,
          bestBid: getBestBid(), bestAsk: getBestAsk(),
          spreadPct: null,
          openPositionCount: positions.length,
          entryMode: null,
          driftPct: null,
          lossCooldownRemaining: cooldownRemaining,
        },
        marketSnapshot: baseSnapshot(current.close),
        summary,
        flags: { bypassLlm: true }, // mechanical audit exit — no agent latency
      });

      guard.delete(position.id); // exit emitted; forget so a re-audit can't double-fire
    }

    return exits;
  }

  // ── Entry detection — follow-through momentum ────────────────────────────────

  function detectEntry(closed: Candle[], ind: Record<string, number | null>, avgRangePct: number, openCount: number): Signal | null {
    if (cooldownRemaining > 0) return null;
    const maxPositions = Math.max(1, pNum("MAX_POSITIONS", 1));
    if (openCount >= maxPositions) return null;

    const confirmNeed = Math.max(1, Math.round(pNum("CONFIRM_CANDLES", 1)));
    if (closed.length < confirmNeed + 2) return null;

    const current  = closed[closed.length - 1]!;
    const previous = closed[closed.length - 2]!;

    // Trigger direction: the side of the latest closed candle. All gates are
    // evaluated on the trigger; ENTRY_MODE decides whether we trade with it
    // (follow/momentum) or against it (fade/mean-reversion, default).
    const trigger: "long" | "short" | null =
      current.close > current.open ? "long" :
      current.close < current.open ? "short" : null;
    if (!trigger) return null;

    const fadeMode = p("ENTRY_MODE", "fade") !== "follow";

    // Net drift over the lookback — the regime yardstick for both paths below.
    const driftLook = Math.max(10, Math.round(pNum("DRIFT_LOOKBACK", 48)));
    let driftPct: number | null = null;
    if (closed.length > driftLook) {
      const anchor = closed[closed.length - 1 - driftLook]!.close;
      if (anchor > 0) driftPct = (current.close - anchor) / anchor * 100;
    }

    // Trend-rider path (measured on both regimes): in a strong one-way drift the
    // fade edge inverts — ride the drift instead, entering on counter-drift
    // pullback bursts. EMA/RSI gates are skipped here: the drift IS the regime.
    const trendGate = Math.max(0, pNum("TREND_GATE_PCT", 1.5));
    let trendRider = false;
    let direction: "long" | "short";
    if (fadeMode && trendGate > 0 && driftPct !== null && Math.abs(driftPct) >= trendGate) {
      const driftDir: "long" | "short" = driftPct > 0 ? "long" : "short";
      if (trigger === driftDir) return null; // with-drift burst = not a pullback entry
      trendRider = true;
      direction = driftDir;
    } else {
      direction = fadeMode ? (trigger === "long" ? "short" : "long") : trigger;
      // Severe-drift guard (measured): fading a persistent one-way move loses the
      // stake repeatedly. When drift opposes the entry beyond DRIFT_GUARD_PCT, sit
      // out. Flipping direction blindly was tested and lost on both regimes.
      const driftGuard = Math.max(0, pNum("DRIFT_GUARD_PCT", 1.2));
      if (driftPct !== null && driftGuard > 0) {
        if (direction === "long" && driftPct <= -driftGuard) return null;
        if (direction === "short" && driftPct >= driftGuard) return null;
      }
    }

    const isSpot = ctx.exchange.productType === "spot";
    // Shorts: perpetual shorts and Deriv MULTDOWN-style contract shorts; never on spot.
    if (direction === "short" && (isSpot || !pBool("ALLOW_SHORTS", true))) return null;

    // 1. Consecutive same-direction closes (trigger side)
    let streak = 0;
    for (let i = closed.length - 1; i >= 0; i--) {
      const candle = closed[i]!;
      const up = candle.close > candle.open;
      const down = candle.close < candle.open;
      if ((trigger === "long" && up) || (trigger === "short" && down)) streak++;
      else break;
    }
    if (streak < confirmNeed) return null;

    // 2. Conviction body on the latest candle
    const range = current.high - current.low;
    const body  = Math.abs(current.close - current.open);
    const bodyFraction = range > 0 ? body / range : 0;
    if (bodyFraction < Math.min(0.95, Math.max(0, pNum("BODY_FRACTION", 0.6)))) return null;

    // 3. Follow-through: trigger candle closed beyond the previous candle's extreme
    const followThrough = trigger === "long" ? current.close > previous.high : current.close < previous.low;
    if (!followThrough) return null;

    // 4. EMA alignment (trigger side — fade path only; trend-rider's regime check is the drift itself)
    const ema9  = ind.ema9;
    const ema21 = ind.ema21;
    if (!trendRider && ema9 !== null && ema9 !== undefined && ema21 !== null && ema21 !== undefined) {
      if (trigger === "long"  && ema9 <= ema21) return null;
      if (trigger === "short" && ema9 >= ema21) return null;
    }

    // 5. RSI not exhausted (trigger side — fade path only)
    const rsi = ind.rsi14 ?? null;
    if (!trendRider && rsi !== null) {
      if (trigger === "long"  && rsi > pNum("RSI_LONG_MAX", 75))  return null;
      if (trigger === "short" && rsi < pNum("RSI_SHORT_MIN", 25)) return null;
    }

    const entryPrice = entryPriceFor(direction, current.close);
    const stopMult   = Math.max(0.5, pNum("STOP_RANGE_MULT", 2));
    const stopDist   = entryPrice * (avgRangePct / 100) * stopMult;
    const suggestedStop = direction === "long" ? entryPrice - stopDist : entryPrice + stopDist;

    const action: SignalAction = isSpot
      ? "buy"
      : (direction === "long" ? "open_long" : "open_short");

    const bid = getBestBid();
    const ask = getBestAsk();
    const mid = bid !== null && ask !== null ? (bid + ask) / 2 : current.close;
    const spreadPct = bid !== null && ask !== null && mid > 0 ? ((ask - bid) / mid) * 100 : 0;

    const strength = Math.min(1, 0.4 + 0.15 * (streak - confirmNeed) + 0.4 * bodyFraction);

    return {
      id:        randomUUID(),
      market,
      timestamp: Date.now(),
      action,
      strength,
      indicators: {
        ema9: ema9 ?? null, ema21: ema21 ?? null, rsi14: rsi,
        confirmCandles: streak,
        bodyFraction,
        followThrough: 1,
        avgRangePct,
        positionPnlPct: null,
        peakPnlPct:     null,
        candlesHeld:    null,
        manageReason:   null,
        suggestedEntryPrice: entryPrice,
        suggestedStopPrice:  suggestedStop,
        bestBid: bid, bestAsk: ask,
        spreadPct,
        openPositionCount: openCount,
        entryMode: trendRider ? 2 : (fadeMode ? 1 : 0),
        driftPct,
        lossCooldownRemaining: 0,
      },
      marketSnapshot: baseSnapshot(current.close),
      summary: trendRider
        ? `Trend-rider ${direction}: drift ${driftPct!.toFixed(2)}% over the lookback with a counter-drift ` +
          `${trigger === "long" ? "up" : "down"}-burst pullback (${(bodyFraction * 100).toFixed(0)}% body) — ` +
          `riding the drift, not fading it. Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.`
        : fadeMode
        ? `Fade ${direction}: ${streak} consecutive ${trigger === "long" ? "up" : "down"} closes with ` +
          `${(bodyFraction * 100).toFixed(0)}% body broke the previous ${trigger === "long" ? "high" : "low"} — ` +
          `entering AGAINST the burst (mean-reversion). Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.`
        : `Follow-through ${direction}: ${streak} consecutive ${trigger === "long" ? "up" : "down"} closes, ` +
          `body ${(bodyFraction * 100).toFixed(0)}% of range, close beyond previous ${trigger === "long" ? "high" : "low"}. ` +
          `Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.`,
    };
  }

  // ── Signal loop ──────────────────────────────────────────────────────────────

  async function tick(): Promise<void> {
    try {
      const needed  = 80;
      const candles = await ctx.getCandles(market, interval, needed);
      if (candles.length < 30) return;

      const closed  = candles.slice(0, -1) as Candle[];
      const current = closed[closed.length - 1]!;
      if (current.time <= lastCandleTime) return;
      lastCandleTime = current.time;
      if (cooldownRemaining > 0) cooldownRemaining -= 1;

      const indCfg = ctx.config.indicators as unknown as IndicatorConfig;
      const ind    = ctx.computeIndicators(closed, orderbook, indCfg);

      const rangeWindow = closed.slice(-20);
      const avgRangePct = rangeWindow.length > 0
        ? rangeWindow.reduce((sum, candle) => sum + (candle.close > 0 ? ((candle.high - candle.low) / candle.close) * 100 : 0), 0) / rangeWindow.length
        : 0;

      // 1. Audit every open position first — exits take priority over entries.
      const exits = auditPositions(current, avgRangePct);
      for (const exit of exits) {
        log.info({ event: "cutter_exit", reason: exit.indicators["manageReason"], position: exit.targetPositionId }, exit.summary);
        emitter.emit("signal", exit);
      }

      // 2. Entry scan — skip on candles where we just exited (let the book settle).
      if (exits.length === 0) {
        const openCount = ctx.getOpenPositions().length;
        const entry = detectEntry(closed, ind as unknown as Record<string, number | null>, avgRangePct, openCount);
        if (entry) {
          log.info({ event: "signal_emitted", action: entry.action, strength: entry.strength.toFixed(3) }, entry.summary);
          emitter.emit("signal", entry);
        }
      }
    } catch (err) {
      log.error({ event: "tick_error", err: String(err) }, "Engine tick failed");
    }
  }

  // ─── IQuantEngine interface ──────────────────────────────────────────────────

  return {
    async start(): Promise<void> {
      ctx.exchangeWs.connect();
      ctx.exchangeWs.subscribe(market);

      ctx.exchangeWs.on("orderbook_snapshot", (data: Orderbook) => {
        if (data.market === market) orderbook = data;
      });

      ctx.exchangeWs.on("orderbook_update", (update: OrderbookUpdate) => {
        if (!orderbook || (update as { market?: string }).market !== market) return;
        const list = update.side === "buy" ? orderbook.bids : orderbook.asks;
        if (update.type === "remove") {
          const idx = list.findIndex((e) => e.id === update.id);
          if (idx >= 0) list.splice(idx, 1);
        } else {
          const idx   = list.findIndex((e) => e.id === update.id);
          const entry = { id: update.id, price: update.price, amount: update.remaining };
          if (idx >= 0) list[idx] = entry; else list.push(entry);
        }
      });

      log.info({ event: "engine_started", market, interval }, "Loss Cutter Peak Rider Engine started");

      const intervalMs = ctx.config.bot.signalIntervalSeconds * 1000;
      await tick();
      timerId = setInterval(() => void tick(), intervalMs);
    },

    stop(): void {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
      ctx.exchangeWs.unsubscribe(market);
      log.info({ event: "engine_stopped" }, "Loss Cutter Peak Rider Engine stopped");
    },

    on(event: "signal", listener: (signal: Signal) => void): IQuantEngine {
      emitter.on(event, listener);
      return this;
    },
  };
}
