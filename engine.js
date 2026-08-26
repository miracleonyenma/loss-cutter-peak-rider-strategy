// src/engine.ts
import { EventEmitter } from "events";
import { randomUUID } from "crypto";
var manifest = {
  name: "Loss Cutter Peak Rider Engine",
  version: "1.1.0",
  description: "Asymmetric exits: any candle closing with the position in the red \u2014 even marginally \u2014 is cut instantly, no grace window. Winners are never time-scratched: they ride until a fixed take-profit or until a peak-retrace trail fires after the position gives back a fraction of its best candle-close PnL. Entries reuse the measured fade/trend-rider burst logic. After losses, an escalating mechanical cooldown pauses entries \u2014 rapid re-probing into whipsaw chop was this engine's measured failure mode on synchronized-bust days.",
  indicators: {
    ema9: { type: "number", description: "9-period EMA (fast trend line)." },
    ema21: { type: "number", description: "21-period EMA (slow trend line)." },
    rsi14: { type: "number", description: "RSI-14 (0\u2013100)." },
    confirmCandles: { type: "number", description: "Consecutive same-direction closed candles behind this entry." },
    bodyFraction: { type: "number", description: "Body/range fraction of the last closed candle (0\u20131). Higher = more conviction." },
    followThrough: { type: "number", description: "1 when the close broke the previous candle's extreme in the entry direction." },
    avgRangePct: { type: "number", description: "Average candle range over the lookback window as % of price. Volatility yardstick." },
    positionPnlPct: { type: "number", description: "Management signals only: current position PnL as % of entry (index terms, before costs)." },
    peakPnlPct: { type: "number", description: "Management signals only: best candle-close PnL % seen for this position." },
    candlesHeld: { type: "number", description: "Management signals only: closed candles since the position was first seen." },
    manageReason: { type: "number", description: "Management exit reason: 1 = loss cut (red candle close), 2 = peak retrace (profit keep), 3 = take-profit hit." },
    suggestedEntryPrice: { type: "number", description: "Recommended limit price. Entries: passive bestBid/bestAsk per FILL_MODE. Exits: bestBid (long) / bestAsk (short)." },
    suggestedStopPrice: { type: "number", description: "Disaster stop for the entry: entry \u2213 STOP_RANGE_MULT \xD7 average range. The engine's per-candle audit exits far earlier in most cases." },
    bestBid: { type: "number", description: "Best bid at signal time." },
    bestAsk: { type: "number", description: "Best ask at signal time." },
    spreadPct: { type: "number", description: "Bid-ask spread as % of mid-price." },
    openPositionCount: { type: "number", description: "Open positions at signal time." },
    entryMode: { type: "number", description: "1 = fade (against the trigger candle, mean-reversion), 0 = follow (with the trigger candle, momentum), 2 = trend-rider (WITH a strong drift, entered on a counter-drift pullback burst \u2014 fires only when |driftPct| \u2265 TREND_GATE_PCT)." },
    driftPct: { type: "number", description: "Net price drift over DRIFT_LOOKBACK candles as % \u2014 the regime yardstick behind the severe-drift entry guard." },
    lossCooldownRemaining: { type: "number", description: "Closed candles left in the mechanical post-loss cooldown; entries are suppressed while > 0." }
  },
  params: {
    CUT_TOLERANCE_PCT: {
      label: "Loss Cut Tolerance %",
      description: "A candle close with PnL below \u2212this % of entry cuts the position instantly. Default 0 \u2014 ANY red close is cut, even a marginal one. Small positive values (e.g. 0.05) tolerate spread noise.",
      type: "number",
      required: false,
      default: 0
    },
    MIN_HOLD_CANDLES: {
      label: "Min Hold Candles",
      description: "Closed candles before the loss cutter activates. Default 0 \u2014 active from the very first candle close. Raise to 1 to give entries one candle of room.",
      type: "number",
      required: false,
      default: 0
    },
    TAKE_PROFIT_PCT: {
      label: "Take Profit % (index)",
      description: "Candle close with PnL at or above this % of entry exits with full profit. Default 0.5 (\u2248150% of stake at \xD7300 multiplier). 0 disables \u2014 winners then exit only on the peak trail.",
      type: "number",
      required: false,
      default: 0.5
    },
    PEAK_ARM_PCT: {
      label: "Peak Trail Arm %",
      description: "Close-PnL % of entry at which the peak-retrace trail arms. Below this, only the loss cutter manages the position. Default 0.1.",
      type: "number",
      required: false,
      default: 0.1
    },
    PEAK_GIVEBACK_FRACTION: {
      label: "Peak Giveback Fraction",
      description: "Once armed, exit when close-PnL falls to peak \xD7 (1 \u2212 this). 0.3 = keep at least 70% of the peak. Lower = tighter, exits closer to the peak.",
      type: "number",
      required: false,
      default: 0.3
    },
    CONFIRM_CANDLES: {
      label: "Confirmation Candles",
      description: "Consecutive same-direction closed candles required before entering. Default 1 \u2014 the body-conviction and follow-through gates already filter noise; higher values enter later and chase on mean-reverting markets.",
      type: "number",
      required: false,
      default: 1
    },
    ENTRY_MODE: {
      label: "Entry Mode",
      description: "'fade' (default) = enter AGAINST the breakout candle \u2014 mean-reversion, measured profitable on synthetic indices where strong candles revert. 'follow' = enter WITH the breakout candle \u2014 momentum, for genuinely trending markets. Guardian management is identical in both modes.",
      type: "select",
      options: ["fade", "follow"],
      required: false,
      default: "fade"
    },
    DRIFT_LOOKBACK: {
      label: "Drift Lookback (candles)",
      description: "Window for the severe-drift guard's net price change. Default 48 (4h on 5m candles).",
      type: "number",
      required: false,
      default: 48
    },
    DRIFT_GUARD_PCT: {
      label: "Severe Drift Guard %",
      description: "Skip FADE entries whose direction opposes a net drift larger than this % over the lookback. 0 disables.",
      type: "number",
      required: false,
      default: 1.2
    },
    TREND_GATE_PCT: {
      label: "Trend-Rider Gate %",
      description: "When |drift| over the lookback exceeds this %, fade mode switches to trend-riding: enter WITH the drift on counter-drift pullback bursts. Measured: +$91 on a \u22125% session the pure fade lost \u2212$89 on, while keeping the ranging-window profit. 0 disables the trend path.",
      type: "number",
      required: false,
      default: 1.5
    },
    BODY_FRACTION: {
      label: "Min Body Fraction",
      description: "Last closed candle's body must be at least this fraction of its high-low range (0\u20131). Filters indecision candles. Default 0.6.",
      type: "number",
      required: false,
      default: 0.6
    },
    STOP_RANGE_MULT: {
      label: "Disaster Stop (\xD7 avg range)",
      description: "Suggested hard stop distance as a multiple of the average candle range. This is a backstop only \u2014 the per-candle audit normally exits first. Default 2.",
      type: "number",
      required: false,
      default: 2
    },
    MAX_POSITIONS: {
      label: "Max Concurrent Positions",
      description: "New entries are suppressed at this many open positions. Default 1 \u2014 this engine babysits few positions well rather than many badly.",
      type: "number",
      required: false,
      default: 1
    },
    ALLOW_SHORTS: {
      label: "Allow Shorts",
      description: "Enable short entries (open_short) on perpetual and contract products (e.g. Deriv MULTDOWN). Ignored on spot.",
      type: "boolean",
      required: false,
      default: true
    },
    FILL_MODE: {
      label: "Fill Mode",
      description: "'passive' = enter at the near touch (bestBid for longs); 'aggressive' = cross the spread for an immediate fill.",
      type: "select",
      options: ["passive", "aggressive"],
      required: false,
      default: "passive"
    },
    MAX_SPREAD_PCT: {
      label: "Max Spread % (auto-aggressive)",
      description: "Above this spread % of mid, entries price aggressively so orders fill rather than sit stale.",
      type: "number",
      required: false,
      default: 0.5
    },
    RSI_LONG_MAX: {
      label: "RSI ceiling for longs",
      description: "Skip long entries when RSI-14 is above this (already stretched). Default 75.",
      type: "number",
      required: false,
      default: 75
    },
    RSI_SHORT_MIN: {
      label: "RSI floor for shorts",
      description: "Skip short entries when RSI-14 is below this. Default 25.",
      type: "number",
      required: false,
      default: 25
    },
    LOSS_COOLDOWN_CANDLES: {
      label: "Loss Cooldown (candles)",
      description: "Closed candles to pause entries after a losing exit, doubling per consecutive loss (3 \u2192 6 \u2192 12\u2026) up to the cap. Deterministic engine-level version of the agents' churn veto. Positions that vanish outside the engine (contract stop-outs) count as losses. 0 disables.",
      type: "number",
      required: false,
      default: 3
    },
    LOSS_COOLDOWN_MAX: {
      label: "Loss Cooldown Cap (candles)",
      description: "Upper bound for the escalating post-loss cooldown. Default 12 (1h on 5m candles).",
      type: "number",
      required: false,
      default: 12
    }
  },
  compatibility: {
    schemaVersion: 2,
    exchanges: ["*"],
    products: ["spot", "perpetual", "contract"],
    markets: ["*"],
    intervals: ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"],
    requiredCapabilities: [],
    emittedActions: ["buy", "sell", "open_long", "close_long", "open_short", "close_short"],
    requireExplicitIntents: true
  }
};
function createEngine(ctx) {
  const emitter = new EventEmitter();
  const log = ctx.logger.child({ engineId: "loss-cutter-peak-rider" });
  const market = ctx.config.bot.market;
  const interval = ctx.config.bot.candleInterval;
  let timerId = null;
  let orderbook = null;
  let lastCandleTime = 0;
  const guard = /* @__PURE__ */ new Map();
  let lossStreak = 0;
  let cooldownRemaining = 0;
  function registerOutcome(isLoss) {
    if (!isLoss) {
      lossStreak = 0;
      return;
    }
    lossStreak += 1;
    const base = Math.max(0, Math.round(pNum("LOSS_COOLDOWN_CANDLES", 3)));
    if (base === 0) return;
    const cap = Math.max(base, Math.round(pNum("LOSS_COOLDOWN_MAX", 12)));
    cooldownRemaining = Math.max(cooldownRemaining, Math.min(cap, base * 2 ** (lossStreak - 1)));
    log.info({ event: "loss_cooldown", lossStreak, cooldownRemaining }, `Loss cooldown armed: ${cooldownRemaining} candle(s) after ${lossStreak} consecutive loss(es).`);
  }
  function p(key, fallback) {
    return ctx.params[key] ?? process.env[key] ?? fallback;
  }
  function pNum(key, fallback) {
    const value = Number(p(key, String(fallback)));
    return Number.isFinite(value) ? value : fallback;
  }
  function pBool(key, fallback) {
    const raw = p(key, String(fallback)).toLowerCase();
    return raw === "true" || raw === "1" || raw === "yes";
  }
  function getBestBid() {
    if (!orderbook?.bids.length) return null;
    return Math.max(...orderbook.bids.map((b) => b.price));
  }
  function getBestAsk() {
    if (!orderbook?.asks.length) return null;
    return Math.min(...orderbook.asks.map((a) => a.price));
  }
  function entryPriceFor(direction, fallback) {
    const bid = getBestBid();
    const ask = getBestAsk();
    if (bid === null || ask === null) return fallback;
    const mid = (bid + ask) / 2;
    const spreadPct = mid > 0 ? (ask - bid) / mid * 100 : 0;
    const aggressive = spreadPct > pNum("MAX_SPREAD_PCT", 0.5) || p("FILL_MODE", "passive") === "aggressive";
    if (direction === "long") return aggressive ? ask : bid;
    return aggressive ? bid : ask;
  }
  function exitPriceFor(direction, fallback) {
    const bid = getBestBid();
    const ask = getBestAsk();
    if (direction === "long") return bid ?? fallback;
    return ask ?? fallback;
  }
  function baseSnapshot(price) {
    const bid = getBestBid();
    const ask = getBestAsk();
    return {
      market,
      price,
      bestBid: bid,
      bestAsk: ask,
      timestamp: Date.now(),
      candleInterval: interval,
      category: ctx.exchange.productType === "perpetual" ? "linear" : "spot",
      exchangeId: ctx.exchange.id
    };
  }
  function auditPositions(current, avgRangePct) {
    const cutTolerance = Math.max(0, pNum("CUT_TOLERANCE_PCT", 0));
    const minHold = Math.max(0, Math.round(pNum("MIN_HOLD_CANDLES", 0)));
    const takeProfit = Math.max(0, pNum("TAKE_PROFIT_PCT", 0.5));
    const armPct = Math.max(0.01, pNum("PEAK_ARM_PCT", 0.1));
    const giveback = Math.min(0.95, Math.max(0.05, pNum("PEAK_GIVEBACK_FRACTION", 0.3)));
    const isSpot = ctx.exchange.productType === "spot";
    const positions = ctx.getOpenPositions();
    const liveIds = new Set(positions.map((position) => position.id));
    for (const id of guard.keys()) {
      if (!liveIds.has(id)) {
        guard.delete(id);
        registerOutcome(true);
      }
    }
    const exits = [];
    for (const position of positions) {
      const direction = position.positionSide === "short" ? "short" : "long";
      const entry = position.averageFillPrice ?? position.price;
      if (!Number.isFinite(entry) || entry <= 0) continue;
      let state = guard.get(position.id);
      if (!state) {
        state = { candlesHeld: 0, peakPnlPct: 0, armed: false, lastAuditTime: 0 };
        guard.set(position.id, state);
      }
      if (state.lastAuditTime >= current.time) continue;
      state.lastAuditTime = current.time;
      state.candlesHeld += 1;
      const dir = direction === "long" ? 1 : -1;
      const pnlPct = dir * (current.close - entry) / entry * 100;
      state.peakPnlPct = Math.max(state.peakPnlPct, pnlPct);
      if (pnlPct >= armPct) state.armed = true;
      let manageReason = 0;
      let summary = "";
      if (pnlPct < -cutTolerance && state.candlesHeld > minHold) {
        manageReason = 1;
        summary = `Loss cut: ${direction} closed red at ${pnlPct.toFixed(3)}% (tolerance \u2212${cutTolerance}%) after ${state.candlesHeld} candle(s). Losing positions are never held.`;
      } else if (takeProfit > 0 && pnlPct >= takeProfit) {
        manageReason = 3;
        summary = `Take profit: ${direction} closed at ${pnlPct.toFixed(3)}% \u2265 TP ${takeProfit}% (peak ${state.peakPnlPct.toFixed(3)}%). Banking the full move.`;
      } else if (state.armed && state.peakPnlPct > 0 && pnlPct <= state.peakPnlPct * (1 - giveback)) {
        manageReason = 2;
        summary = `Peak retrace: ${direction} closed at ${pnlPct.toFixed(3)}% after peaking at ${state.peakPnlPct.toFixed(3)}% (gave back \u2265${(giveback * 100).toFixed(0)}% of peak). Keeping the rest.`;
      }
      if (manageReason === 0) continue;
      registerOutcome(manageReason === 1);
      const action = isSpot ? "sell" : direction === "short" ? "close_short" : "close_long";
      exits.push({
        id: randomUUID(),
        market,
        timestamp: Date.now(),
        action,
        targetPositionId: position.id,
        strength: 1,
        indicators: {
          ema9: null,
          ema21: null,
          rsi14: null,
          confirmCandles: null,
          bodyFraction: null,
          followThrough: null,
          avgRangePct,
          positionPnlPct: pnlPct,
          peakPnlPct: state.peakPnlPct,
          candlesHeld: state.candlesHeld,
          manageReason,
          suggestedEntryPrice: exitPriceFor(direction, current.close),
          suggestedStopPrice: null,
          bestBid: getBestBid(),
          bestAsk: getBestAsk(),
          spreadPct: null,
          openPositionCount: positions.length,
          entryMode: null,
          driftPct: null,
          lossCooldownRemaining: cooldownRemaining
        },
        marketSnapshot: baseSnapshot(current.close),
        summary,
        flags: { bypassLlm: true }
        // mechanical audit exit — no agent latency
      });
      guard.delete(position.id);
    }
    return exits;
  }
  function detectEntry(closed, ind, avgRangePct, openCount) {
    if (cooldownRemaining > 0) return null;
    const maxPositions = Math.max(1, pNum("MAX_POSITIONS", 1));
    if (openCount >= maxPositions) return null;
    const confirmNeed = Math.max(1, Math.round(pNum("CONFIRM_CANDLES", 1)));
    if (closed.length < confirmNeed + 2) return null;
    const current = closed[closed.length - 1];
    const previous = closed[closed.length - 2];
    const trigger = current.close > current.open ? "long" : current.close < current.open ? "short" : null;
    if (!trigger) return null;
    const fadeMode = p("ENTRY_MODE", "fade") !== "follow";
    const driftLook = Math.max(10, Math.round(pNum("DRIFT_LOOKBACK", 48)));
    let driftPct = null;
    if (closed.length > driftLook) {
      const anchor = closed[closed.length - 1 - driftLook].close;
      if (anchor > 0) driftPct = (current.close - anchor) / anchor * 100;
    }
    const trendGate = Math.max(0, pNum("TREND_GATE_PCT", 1.5));
    let trendRider = false;
    let direction;
    if (fadeMode && trendGate > 0 && driftPct !== null && Math.abs(driftPct) >= trendGate) {
      const driftDir = driftPct > 0 ? "long" : "short";
      if (trigger === driftDir) return null;
      trendRider = true;
      direction = driftDir;
    } else {
      direction = fadeMode ? trigger === "long" ? "short" : "long" : trigger;
      const driftGuard = Math.max(0, pNum("DRIFT_GUARD_PCT", 1.2));
      if (driftPct !== null && driftGuard > 0) {
        if (direction === "long" && driftPct <= -driftGuard) return null;
        if (direction === "short" && driftPct >= driftGuard) return null;
      }
    }
    const isSpot = ctx.exchange.productType === "spot";
    if (direction === "short" && (isSpot || !pBool("ALLOW_SHORTS", true))) return null;
    let streak = 0;
    for (let i = closed.length - 1; i >= 0; i--) {
      const candle = closed[i];
      const up = candle.close > candle.open;
      const down = candle.close < candle.open;
      if (trigger === "long" && up || trigger === "short" && down) streak++;
      else break;
    }
    if (streak < confirmNeed) return null;
    const range = current.high - current.low;
    const body = Math.abs(current.close - current.open);
    const bodyFraction = range > 0 ? body / range : 0;
    if (bodyFraction < Math.min(0.95, Math.max(0, pNum("BODY_FRACTION", 0.6)))) return null;
    const followThrough = trigger === "long" ? current.close > previous.high : current.close < previous.low;
    if (!followThrough) return null;
    const ema9 = ind.ema9;
    const ema21 = ind.ema21;
    if (!trendRider && ema9 !== null && ema9 !== void 0 && ema21 !== null && ema21 !== void 0) {
      if (trigger === "long" && ema9 <= ema21) return null;
      if (trigger === "short" && ema9 >= ema21) return null;
    }
    const rsi = ind.rsi14 ?? null;
    if (!trendRider && rsi !== null) {
      if (trigger === "long" && rsi > pNum("RSI_LONG_MAX", 75)) return null;
      if (trigger === "short" && rsi < pNum("RSI_SHORT_MIN", 25)) return null;
    }
    const entryPrice = entryPriceFor(direction, current.close);
    const stopMult = Math.max(0.5, pNum("STOP_RANGE_MULT", 2));
    const stopDist = entryPrice * (avgRangePct / 100) * stopMult;
    const suggestedStop = direction === "long" ? entryPrice - stopDist : entryPrice + stopDist;
    const action = isSpot ? "buy" : direction === "long" ? "open_long" : "open_short";
    const bid = getBestBid();
    const ask = getBestAsk();
    const mid = bid !== null && ask !== null ? (bid + ask) / 2 : current.close;
    const spreadPct = bid !== null && ask !== null && mid > 0 ? (ask - bid) / mid * 100 : 0;
    const strength = Math.min(1, 0.4 + 0.15 * (streak - confirmNeed) + 0.4 * bodyFraction);
    return {
      id: randomUUID(),
      market,
      timestamp: Date.now(),
      action,
      strength,
      indicators: {
        ema9: ema9 ?? null,
        ema21: ema21 ?? null,
        rsi14: rsi,
        confirmCandles: streak,
        bodyFraction,
        followThrough: 1,
        avgRangePct,
        positionPnlPct: null,
        peakPnlPct: null,
        candlesHeld: null,
        manageReason: null,
        suggestedEntryPrice: entryPrice,
        suggestedStopPrice: suggestedStop,
        bestBid: bid,
        bestAsk: ask,
        spreadPct,
        openPositionCount: openCount,
        entryMode: trendRider ? 2 : fadeMode ? 1 : 0,
        driftPct,
        lossCooldownRemaining: 0
      },
      marketSnapshot: baseSnapshot(current.close),
      summary: trendRider ? `Trend-rider ${direction}: drift ${driftPct.toFixed(2)}% over the lookback with a counter-drift ${trigger === "long" ? "up" : "down"}-burst pullback (${(bodyFraction * 100).toFixed(0)}% body) \u2014 riding the drift, not fading it. Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.` : fadeMode ? `Fade ${direction}: ${streak} consecutive ${trigger === "long" ? "up" : "down"} closes with ${(bodyFraction * 100).toFixed(0)}% body broke the previous ${trigger === "long" ? "high" : "low"} \u2014 entering AGAINST the burst (mean-reversion). Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.` : `Follow-through ${direction}: ${streak} consecutive ${trigger === "long" ? "up" : "down"} closes, body ${(bodyFraction * 100).toFixed(0)}% of range, close beyond previous ${trigger === "long" ? "high" : "low"}. Red closes are cut instantly; winners ride to TP or the peak trail. Disaster stop ${suggestedStop.toFixed(4)}.`
    };
  }
  async function tick() {
    try {
      const needed = 80;
      const candles = await ctx.getCandles(market, interval, needed);
      if (candles.length < 30) return;
      const closed = candles.slice(0, -1);
      const current = closed[closed.length - 1];
      if (current.time <= lastCandleTime) return;
      lastCandleTime = current.time;
      if (cooldownRemaining > 0) cooldownRemaining -= 1;
      const indCfg = ctx.config.indicators;
      const ind = ctx.computeIndicators(closed, orderbook, indCfg);
      const rangeWindow = closed.slice(-20);
      const avgRangePct = rangeWindow.length > 0 ? rangeWindow.reduce((sum, candle) => sum + (candle.close > 0 ? (candle.high - candle.low) / candle.close * 100 : 0), 0) / rangeWindow.length : 0;
      const exits = auditPositions(current, avgRangePct);
      for (const exit of exits) {
        log.info({ event: "cutter_exit", reason: exit.indicators["manageReason"], position: exit.targetPositionId }, exit.summary);
        emitter.emit("signal", exit);
      }
      if (exits.length === 0) {
        const openCount = ctx.getOpenPositions().length;
        const entry = detectEntry(closed, ind, avgRangePct, openCount);
        if (entry) {
          log.info({ event: "signal_emitted", action: entry.action, strength: entry.strength.toFixed(3) }, entry.summary);
          emitter.emit("signal", entry);
        }
      }
    } catch (err) {
      log.error({ event: "tick_error", err: String(err) }, "Engine tick failed");
    }
  }
  return {
    async start() {
      ctx.exchangeWs.connect();
      ctx.exchangeWs.subscribe(market);
      ctx.exchangeWs.on("orderbook_snapshot", (data) => {
        if (data.market === market) orderbook = data;
      });
      ctx.exchangeWs.on("orderbook_update", (update) => {
        if (!orderbook || update.market !== market) return;
        const list = update.side === "buy" ? orderbook.bids : orderbook.asks;
        if (update.type === "remove") {
          const idx = list.findIndex((e) => e.id === update.id);
          if (idx >= 0) list.splice(idx, 1);
        } else {
          const idx = list.findIndex((e) => e.id === update.id);
          const entry = { id: update.id, price: update.price, amount: update.remaining };
          if (idx >= 0) list[idx] = entry;
          else list.push(entry);
        }
      });
      log.info({ event: "engine_started", market, interval }, "Loss Cutter Peak Rider Engine started");
      const intervalMs = ctx.config.bot.signalIntervalSeconds * 1e3;
      await tick();
      timerId = setInterval(() => void tick(), intervalMs);
    },
    stop() {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
      ctx.exchangeWs.unsubscribe(market);
      log.info({ event: "engine_stopped" }, "Loss Cutter Peak Rider Engine stopped");
    },
    on(event, listener) {
      emitter.on(event, listener);
      return this;
    }
  };
}
export {
  createEngine as default,
  manifest
};
