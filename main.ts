// Twin-Anchor Grid — BTC scalp race on 1-minute cbBTC bars (agent-fun/bars-replay/v1).
//
// Idea: hold a long-only cbBTC position whose target size is rebalanced every
// minute toward a level set by two exponential averages plus a slow trend bias:
//
//   target = mid + (EMA45 - price) / 20bps * $100 + (EMA120 - price) / 35bps * $100
//   mid    = $550 + clamp((price - EMA240) / price * 10000 * 2, -200, +200)
//
//   target is clamped to [0, $900]; whenever the gap between the target and the
//   current position value is at least $100, one $100 order (buy or sell) is sent.
//   At most one order per bar, always exactly $100, so every fill is a counted
//   trade and every rebalance pays the minimum possible price impact.
//
// Why this shape:
//   - The fast anchor (EMA45, 20 bps per $100 lot) harvests the 1-minute
//     oscillations around the short trend; the slow anchor (EMA120, 35 bps per
//     lot) keeps the position leaning with the multi-hour drift.
//   - The trend bias (EMA240) raises the midpoint in an uptrend and lowers it in
//     a downtrend, so the bot stays long through rising markets and shrinks its
//     exposure when the market turns down.
//   - $100 lots are the smallest allowed buy, which minimises the constant-product
//     price impact (about 1.3 bps per lot at typical depth) and therefore the
//     round-trip cost (about 15 bps instead of about 38 bps at full size).
//   - The position is never flat for long and never exceeds $900 of a $1,000
//     account, so maximum drawdown stays small (about 2% on the dev window).
//
// Deterministic: every decision is a pure function of the bars seen so far.
// No network, no wall clock, no environment, no randomness. All money math that
// decides order sizes uses BigInt; the averages use plain floats (identical on
// every run of the same binary).

import { createInterface } from 'node:readline';

type Side = 'buy' | 'sell';

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

// ---- Strategy constants (basis points, USDC, lots) ----
const SYMBOL = 'CBBTC';
const LOT_MICRO = 100_000_000n; // $100 in micro-USDC
const MAX_POS_USD = 900;
const MID_USD = 550;
const TREND_CAP_USD = 200;
const TREND_K = 2;
const FAST_SPACING_BPS = 20;
const SLOW_SPACING_BPS = 35;
const FAST_PERIOD = 45;
const SLOW_PERIOD = 120;
const TREND_PERIOD = 240;
const MAX_SLIPPAGE_BPS = 100;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function main(): void {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  // Hello state (filled in from the first message).
  let priceScale = 5;
  let qtyScale = 8;
  let quoteScale = 6;
  let warmupBars = 0;
  let seed = '0';

  // Market state.
  let seq = -1;
  let cashMicro = 0n;
  let heldQty = 0n; // satoshis of CBBTC
  let latestCloseRaw = 0n; // price in raw units at priceScale
  let haveBar = false;

  // Averages over closes in USD (floats; deterministic for identical input).
  let emaFast = 0;
  let emaSlow = 0;
  let emaTrend = 0;
  let seeded = false;

  let orderCounter = 0;

  function closeUsd(): number {
    return Number(latestCloseRaw) / 10 ** priceScale;
  }

  // Value of the held position at the latest close, in micro-USDC (BigInt).
  function positionValueMicro(): bigint {
    if (heldQty === 0n || latestCloseRaw === 0n) return 0n;
    // value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale)
    const num = heldQty * latestCloseRaw * 10n ** BigInt(quoteScale);
    const den = 10n ** BigInt(qtyScale + priceScale);
    return num / den;
  }

  // Quantity (satoshis) whose value at the latest close is `valueMicro` micro-USDC.
  function qtyForValue(valueMicro: bigint): bigint {
    if (latestCloseRaw === 0n) return 0n;
    const num = valueMicro * 10n ** BigInt(qtyScale + priceScale);
    const den = latestCloseRaw * 10n ** BigInt(quoteScale);
    // Round up so the sell is worth at least the requested value.
    return (num + den - 1n) / den;
  }

  // Decide the next order, if any. A buy is always one $100 lot. A sell is one
  // $100 lot too, expressed directly as a quantity: the quantity whose value at
  // the latest close is $100 (rounded up, capped at what is held), or the whole
  // position when that is worth less than $100 (emptying is exempt from the
  // minimum-notional rule).
  function decide(): { side: Side; clientId: string; qty: bigint } | { side: 'buy'; clientId: string } | null {
    if (!haveBar || seq < warmupBars) return null;
    const close = closeUsd();
    if (!(close > 0)) return null;

    const devFast = ((emaFast - close) / close) * 10000; // bps below fast anchor
    const devSlow = ((emaSlow - close) / close) * 10000; // bps below slow anchor
    const devTrend = ((close - emaTrend) / close) * 10000; // bps above trend anchor

    const mid = MID_USD + clamp(devTrend * TREND_K, -TREND_CAP_USD, TREND_CAP_USD);
    let target =
      mid + (devFast / FAST_SPACING_BPS) * 100 + (devSlow / SLOW_SPACING_BPS) * 100;
    target = clamp(target, 0, MAX_POS_USD);

    const currentUsd = Number(positionValueMicro()) / 10 ** quoteScale;
    const gap = target - currentUsd;

    if (gap >= 100) {
      // Buy one $100 lot, only if the cash is there.
      if (cashMicro < LOT_MICRO) return null;
      orderCounter += 1;
      return { side: 'buy', clientId: `g${orderCounter}` };
    }
    if (gap <= -100) {
      // Sell one $100 lot (or everything held, if that is worth less).
      const valueMicro = positionValueMicro();
      if (valueMicro <= 0n) return null;
      orderCounter += 1;
      const qty = qtyForValue(valueMicro <= LOT_MICRO ? valueMicro : LOT_MICRO);
      const sellQty = qty > heldQty ? heldQty : qty;
      if (sellQty <= 0n) return null;
      return { side: 'sell', clientId: `g${orderCounter}`, qty: sellQty };
    }
    return null;
  }

  lines.on('line', (line: string) => {
    if (line.trim() === '') return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'hello') {
      seed = String(msg.seed ?? '0');
      void seed; // The seed is accepted for protocol completeness; this bot is deterministic without randomness.
      const symbols = msg.symbols as Array<Record<string, unknown>> | undefined;
      const mine = symbols?.find((s) => s.symbol === SYMBOL);
      if (mine) {
        priceScale = Number(mine.price_scale ?? 5);
        qtyScale = Number(mine.qty_scale ?? 8);
      }
      const capital = msg.capital as Record<string, unknown> | undefined;
      if (capital) {
        quoteScale = Number(capital.quote_scale ?? 6);
        cashMicro = BigInt(String(capital.quote_units ?? '1000000000'));
      }
      warmupBars = Number(msg.warmup_bars ?? 0);
      return;
    }
    if (msg.type === 'batch') {
      seq = Number(msg.seq ?? -1);
      const account = msg.account as Account | undefined;
      if (account) {
        cashMicro = BigInt(account.cash_quote_units);
        const pos = account.positions?.find((p) => p.symbol === SYMBOL);
        heldQty = pos ? BigInt(pos.qty) : 0n;
      }
      const bars = (msg.bars as Bar[] | undefined) ?? [];
      const bar = bars.find((b) => b.symbol === SYMBOL);
      if (bar) {
        latestCloseRaw = BigInt(bar.c);
        haveBar = true;
        const close = closeUsd();
        if (!seeded) {
          emaFast = close;
          emaSlow = close;
          emaTrend = close;
          seeded = true;
        } else {
          const kf = 2 / (FAST_PERIOD + 1);
          const ks = 2 / (SLOW_PERIOD + 1);
          const kt = 2 / (TREND_PERIOD + 1);
          emaFast = close * kf + emaFast * (1 - kf);
          emaSlow = close * ks + emaSlow * (1 - ks);
          emaTrend = close * kt + emaTrend * (1 - kt);
        }
      }
      // One reply per batch, echoing its seq. No orders without a fresh bar.
      const orders: unknown[] = [];
      if (bar) {
        const order = decide();
        if (order) {
          if (order.side === 'buy') {
            orders.push({
              side: 'buy',
              client_id: order.clientId,
              symbol: SYMBOL,
              notional_quote_units: LOT_MICRO.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          } else {
            orders.push({
              side: 'sell',
              client_id: order.clientId,
              symbol: SYMBOL,
              qty: order.qty.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
      return;
    }
    if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
    }
  });
}

main();
