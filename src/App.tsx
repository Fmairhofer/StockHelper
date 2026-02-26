import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';

type PricePoint = {
  date: string;
  close: number;
  ret: number;
};

type StrategySettings = {
  symbol: string;
  initialCapital: number;
  fastSma: number;
  slowSma: number;
  commissionBps: number;
  slippageBps: number;
  stopLossPct: number;
  takeProfitPct: number;
};

type EquityPoint = {
  date: string;
  equity: number;
  benchmark: number;
  drawdown: number;
  position: number;
};

type Trade = {
  entryDate: string;
  exitDate: string;
  entry: number;
  exit: number;
  pnlPct: number;
  pnlCash: number;
  reason: 'signal' | 'stop' | 'take';
};

type BacktestResult = {
  equityCurve: EquityPoint[];
  trades: Trade[];
  metrics: Record<string, string>;
  returnsHistogram: { bucket: string; count: number }[];
};

type OptimizerResult = {
  fastSma: number;
  slowSma: number;
  winRate: number;
  trades: number;
  totalReturn: number;
};

type DataRange = '1Y' | '3Y' | '5Y';

type YahooChartResponse = {
  chart: {
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          close?: Array<number | null>;
        }>;
      };
    }>;
    error?: {
      description?: string;
    };
  };
};

const currency = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0
});

const pct1 = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1
});

const pct2 = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 2
});

function generateSyntheticPrices(days = 756): PricePoint[] {
  const series: PricePoint[] = [];
  let price = 100;
  let seed = 42;

  for (let i = 0; i < days; i += 1) {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    const rnd = seed / 4294967296;
    const noise = (rnd - 0.5) * 0.02;
    const regime = Math.sin(i / 70) * 0.002;
    const drift = 0.00045;
    const ret = drift + regime + noise;
    price *= 1 + ret;

    const date = new Date(2023, 0, 1 + i).toISOString().slice(0, 10);
    series.push({ date, close: Number(price.toFixed(2)), ret });
  }

  return series;
}

async function fetchYahooPrices(symbol: string, range: DataRange): Promise<PricePoint[]> {
  const normalizedSymbol = symbol.trim().toUpperCase().replace('.', '-');
  const period2 = Math.floor(Date.now() / 1000);
  const years = range === '1Y' ? 1 : range === '3Y' ? 3 : 5;
  const period1 = period2 - 60 * 60 * 24 * 365 * years;
  const url = `/api/yahoo/v8/finance/chart/${encodeURIComponent(normalizedSymbol)}?period1=${period1}&period2=${period2}&interval=1d&events=history&includeAdjustedClose=true`;

  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Market data request failed (${response.status})`);
  }

  const payload = (await response.json()) as YahooChartResponse;
  const result = payload.chart.result?.[0];

  if (!result || payload.chart.error) {
    throw new Error(payload.chart.error?.description ?? 'No market data was returned for this symbol');
  }

  const timestamps = result.timestamp ?? [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];

  const prices: PricePoint[] = [];
  let previousClose: number | null = null;

  for (let i = 0; i < Math.min(timestamps.length, closes.length); i += 1) {
    const close = closes[i];
    const timestamp = timestamps[i];
    if (close === null || !Number.isFinite(close)) {
      continue;
    }

    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const ret = previousClose && previousClose > 0 ? close / previousClose - 1 : 0;
    prices.push({ date, close: Number(close.toFixed(2)), ret });
    previousClose = close;
  }

  if (prices.length < 120) {
    throw new Error('Not enough historical bars returned for reliable backtest statistics');
  }

  return prices;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(values.length, 1);
}

function std(values: number[]): number {
  const m = mean(values);
  const variance = mean(values.map((value) => (value - m) ** 2));
  return Math.sqrt(variance);
}

function sma(values: number[], period: number, index: number): number | null {
  if (index + 1 < period) {
    return null;
  }
  const start = index - period + 1;
  let sum = 0;
  for (let i = start; i <= index; i += 1) {
    sum += values[i];
  }
  return sum / period;
}

function buildHistogram(returns: number[]): { bucket: string; count: number }[] {
  const edges = [-0.04, -0.02, -0.01, 0, 0.01, 0.02, 0.04];
  const labels = ['<-4%', '-4 to -2%', '-2 to -1%', '-1 to 0%', '0 to 1%', '1 to 2%', '2 to 4%', '>4%'];
  const counts = new Array(labels.length).fill(0);

  returns.forEach((value) => {
    let idx = edges.findIndex((edge) => value < edge);
    if (idx === -1) {
      idx = labels.length - 1;
    }
    counts[idx] += 1;
  });

  return labels.map((bucket, index) => ({ bucket, count: counts[index] }));
}

function runBacktest(prices: PricePoint[], settings: StrategySettings): BacktestResult {
  const closes = prices.map((point) => point.close);
  const equityCurve: EquityPoint[] = [];
  const trades: Trade[] = [];

  let equity = settings.initialCapital;
  let benchmark = settings.initialCapital;
  let peak = equity;
  let inPosition = false;
  let entryPrice = 0;
  let entryDate = '';

  const strategyDailyReturns: number[] = [];
  const tradeReturns: number[] = [];

  for (let i = 1; i < prices.length; i += 1) {
    const price = prices[i].close;
    const prevPrice = prices[i - 1].close;
    const fast = sma(closes, settings.fastSma, i);
    const slow = sma(closes, settings.slowSma, i);

    const tradeCost = (settings.commissionBps + settings.slippageBps) / 10000;

    let dailyReturn = 0;
    let exitReason: Trade['reason'] | null = null;

    if (inPosition && entryPrice > 0) {
      const pnlPctFromEntry = price / entryPrice - 1;
      if (settings.stopLossPct > 0 && pnlPctFromEntry <= -settings.stopLossPct / 100) {
        exitReason = 'stop';
      } else if (settings.takeProfitPct > 0 && pnlPctFromEntry >= settings.takeProfitPct / 100) {
        exitReason = 'take';
      }
    }

    if (inPosition) {
      dailyReturn = price / prevPrice - 1;
      if (exitReason || (fast !== null && slow !== null && fast < slow)) {
        const netExit = price * (1 - tradeCost);
        const netEntry = entryPrice * (1 + tradeCost);
        const tradeRet = netExit / netEntry - 1;
        const pnlCash = equity * tradeRet;
        equity *= 1 + tradeRet;
        trades.push({
          entryDate,
          exitDate: prices[i].date,
          entry: Number(netEntry.toFixed(2)),
          exit: Number(netExit.toFixed(2)),
          pnlPct: tradeRet,
          pnlCash,
          reason: exitReason ?? 'signal'
        });
        tradeReturns.push(tradeRet);
        inPosition = false;
        entryPrice = 0;
        entryDate = '';
        dailyReturn = 0;
      }
    }

    if (!inPosition && fast !== null && slow !== null && fast > slow) {
      inPosition = true;
      entryPrice = price;
      entryDate = prices[i].date;
      equity *= 1 - tradeCost;
    } else if (inPosition && dailyReturn !== 0) {
      equity *= 1 + dailyReturn;
    }

    benchmark *= 1 + prices[i].ret;
    peak = Math.max(peak, equity);
    const drawdown = peak > 0 ? (equity - peak) / peak : 0;

    strategyDailyReturns.push(dailyReturn);
    equityCurve.push({
      date: prices[i].date,
      equity: Number(equity.toFixed(2)),
      benchmark: Number(benchmark.toFixed(2)),
      drawdown,
      position: inPosition ? 1 : 0
    });
  }

  const nDays = strategyDailyReturns.length;
  const totalReturn = equity / settings.initialCapital - 1;
  const years = nDays / 252;
  const cagr = years > 0 ? (equity / settings.initialCapital) ** (1 / years) - 1 : 0;
  const vol = std(strategyDailyReturns) * Math.sqrt(252);
  const sharpe = vol > 0 ? (mean(strategyDailyReturns) * 252) / vol : 0;

  const downside = strategyDailyReturns.filter((value) => value < 0);
  const downsideVol = std(downside) * Math.sqrt(252);
  const sortino = downsideVol > 0 ? (mean(strategyDailyReturns) * 252) / downsideVol : 0;

  const maxDrawdown = Math.min(...equityCurve.map((point) => point.drawdown), 0);
  const calmar = Math.abs(maxDrawdown) > 0 ? cagr / Math.abs(maxDrawdown) : 0;

  const wins = tradeReturns.filter((value) => value > 0);
  const losses = tradeReturns.filter((value) => value <= 0);
  const winRate = tradeReturns.length > 0 ? wins.length / tradeReturns.length : 0;
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : 0;

  const metrics: Record<string, string> = {
    'Total Return': pct1.format(totalReturn),
    CAGR: pct1.format(cagr),
    Volatility: pct1.format(vol),
    Sharpe: sharpe.toFixed(2),
    Sortino: sortino.toFixed(2),
    'Max Drawdown': pct1.format(maxDrawdown),
    Calmar: calmar.toFixed(2),
    'Win Rate': pct1.format(winRate),
    'Profit Factor': profitFactor.toFixed(2),
    Trades: String(tradeReturns.length),
    'Avg Trade': pct2.format(mean(tradeReturns)),
    'Ending Equity': currency.format(equity)
  };

  return {
    equityCurve,
    trades,
    metrics,
    returnsHistogram: buildHistogram(tradeReturns)
  };
}

function getWinRate(trades: Trade[]): number {
  if (trades.length === 0) {
    return 0;
  }
  const winners = trades.filter((trade) => trade.pnlPct > 0).length;
  return winners / trades.length;
}

export default function App() {
  const [settings, setSettings] = useState<StrategySettings>({
    symbol: 'AAPL',
    initialCapital: 100000,
    fastSma: 20,
    slowSma: 100,
    commissionBps: 3,
    slippageBps: 2,
    stopLossPct: 8,
    takeProfitPct: 20
  });

  const [prices, setPrices] = useState<PricePoint[]>(() => generateSyntheticPrices());
  const [dataSource, setDataSource] = useState<string>('Synthetic fallback');
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dataRange, setDataRange] = useState<DataRange>('5Y');
  const [isOptimizing, setIsOptimizing] = useState(false);
  const [optimizerError, setOptimizerError] = useState<string | null>(null);
  const [optimizerResult, setOptimizerResult] = useState<OptimizerResult | null>(null);

  const loadMarketData = useCallback(async (symbol: string, range: DataRange) => {
    const nextSymbol = symbol.trim().toUpperCase();
    if (!nextSymbol) {
      return;
    }

    setIsLoading(true);
    setLoadError(null);

    try {
      const marketPrices = await fetchYahooPrices(nextSymbol, range);
      setPrices(marketPrices);
      setSettings((prev) => ({ ...prev, symbol: nextSymbol }));
      setDataSource(`Yahoo Finance • ${range} • ${marketPrices.length} daily bars`);
    } catch (error) {
      setPrices(generateSyntheticPrices());
      setDataSource('Synthetic fallback');
      setLoadError(error instanceof Error ? error.message : 'Unable to load market data');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMarketData('AAPL', '5Y');
  }, [loadMarketData]);

  const result = useMemo(() => runBacktest(prices, settings), [prices, settings]);

  const setNum = (key: keyof StrategySettings, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: Number(value) }));
  };

  const runSmaOptimizer = useCallback(async () => {
    if (prices.length < 150) {
      setOptimizerError('Not enough data bars to optimize SMA parameters.');
      setOptimizerResult(null);
      return;
    }

    setIsOptimizing(true);
    setOptimizerError(null);

    await new Promise<void>((resolve) => {
      window.setTimeout(() => resolve(), 0);
    });

    let best: OptimizerResult | null = null;

    for (let fast = 5; fast <= 60; fast += 1) {
      for (let slow = 30; slow <= 240; slow += 5) {
        if (slow <= fast + 5) {
          continue;
        }

        const candidateSettings: StrategySettings = {
          ...settings,
          fastSma: fast,
          slowSma: slow
        };

        const backtest = runBacktest(prices, candidateSettings);
        const trades = backtest.trades.length;
        if (trades < 8) {
          continue;
        }

        const winRate = getWinRate(backtest.trades);
        const endingEquity =
          backtest.equityCurve.length > 0
            ? backtest.equityCurve[backtest.equityCurve.length - 1].equity
            : settings.initialCapital;
        const totalReturn = endingEquity / settings.initialCapital - 1;

        const next: OptimizerResult = {
          fastSma: fast,
          slowSma: slow,
          winRate,
          trades,
          totalReturn
        };

        const isBetter =
          !best ||
          next.winRate > best.winRate ||
          (next.winRate === best.winRate && next.trades > best.trades) ||
          (next.winRate === best.winRate && next.trades === best.trades && next.totalReturn > best.totalReturn);

        if (isBetter) {
          best = next;
        }
      }
    }

    if (!best) {
      setOptimizerError('No valid SMA combinations found. Try a longer range or different symbol.');
      setOptimizerResult(null);
    } else {
      setOptimizerResult(best);
      setOptimizerError(null);
    }

    setIsOptimizing(false);
  }, [prices, settings]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>StockHelper Quant Lab</h1>
          <p>Professional strategy analytics, performance attribution, and backtest visualization</p>
        </div>
        <span className="badge">{isLoading ? 'Loading Market Data…' : dataSource}</span>
      </header>

      {loadError ? <p className="status-error">{loadError}</p> : null}

      <section className="panel strategy-panel">
        <h2>Strategy Configuration</h2>
        <div className="form-grid">
          <label>
            Symbol
            <input
              value={settings.symbol}
              onChange={(e) => setSettings((prev) => ({ ...prev, symbol: e.target.value.toUpperCase() }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void loadMarketData(settings.symbol, dataRange);
                }
              }}
            />
          </label>
          <label className="range-label">
            Time Range
            <div className="range-group">
              {(['1Y', '3Y', '5Y'] as const).map((range) => (
                <button
                  key={range}
                  className={`range-button ${range === dataRange ? 'active' : ''}`}
                  type="button"
                  onClick={() => {
                    setDataRange(range);
                    void loadMarketData(settings.symbol, range);
                  }}
                  disabled={isLoading}
                >
                  {range}
                </button>
              ))}
            </div>
          </label>
          <label className="button-label">
            Data Feed
            <button
              className="load-button"
              type="button"
              onClick={() => void loadMarketData(settings.symbol, dataRange)}
              disabled={isLoading}
            >
              {isLoading ? 'Loading…' : 'Load Real Market Data'}
            </button>
          </label>
          <label>
            Initial Capital
            <input
              type="number"
              value={settings.initialCapital}
              onChange={(e) => setNum('initialCapital', e.target.value)}
            />
          </label>
          <label>
            Fast SMA
            <input type="number" value={settings.fastSma} onChange={(e) => setNum('fastSma', e.target.value)} />
          </label>
          <label>
            Slow SMA
            <input type="number" value={settings.slowSma} onChange={(e) => setNum('slowSma', e.target.value)} />
          </label>
          <label>
            Commission (bps)
            <input
              type="number"
              value={settings.commissionBps}
              onChange={(e) => setNum('commissionBps', e.target.value)}
            />
          </label>
          <label>
            Slippage (bps)
            <input
              type="number"
              value={settings.slippageBps}
              onChange={(e) => setNum('slippageBps', e.target.value)}
            />
          </label>
          <label>
            Stop Loss (%)
            <input
              type="number"
              value={settings.stopLossPct}
              onChange={(e) => setNum('stopLossPct', e.target.value)}
            />
          </label>
          <label>
            Take Profit (%)
            <input
              type="number"
              value={settings.takeProfitPct}
              onChange={(e) => setNum('takeProfitPct', e.target.value)}
            />
          </label>
        </div>

        <div className="optimizer-box">
          <div>
            <h3>SMA Optimizer</h3>
            <p>Searches fast/slow SMA pairs and maximizes win rate on the loaded history.</p>
          </div>
          <div className="optimizer-actions">
            <button className="load-button" type="button" onClick={() => void runSmaOptimizer()} disabled={isOptimizing}>
              {isOptimizing ? 'Optimizing…' : 'Optimize Fast/Slow SMA'}
            </button>
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                if (!optimizerResult) {
                  return;
                }
                setSettings((prev) => ({
                  ...prev,
                  fastSma: optimizerResult.fastSma,
                  slowSma: optimizerResult.slowSma
                }));
              }}
              disabled={!optimizerResult || isOptimizing}
            >
              Apply Best Pair
            </button>
          </div>
          {optimizerError ? <p className="status-error">{optimizerError}</p> : null}
          {optimizerResult ? (
            <p className="optimizer-result">
              Best Pair: fast {optimizerResult.fastSma}, slow {optimizerResult.slowSma} • Win Rate {pct1.format(optimizerResult.winRate)} • Trades {optimizerResult.trades} • Total Return {pct1.format(optimizerResult.totalReturn)}
            </p>
          ) : null}
        </div>
      </section>

      <section className="metrics-grid">
        {Object.entries(result.metrics).map(([name, value]) => (
          <article key={name} className="metric-card">
            <span>{name}</span>
            <strong>{value}</strong>
          </article>
        ))}
      </section>

      <section className="chart-grid">
        <article className="panel">
          <h2>Equity Curve vs Benchmark</h2>
          <div className="chart-wrap">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={result.equityCurve}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
                <XAxis dataKey="date" tick={false} stroke="#9ca3af" />
                <YAxis stroke="#9ca3af" />
                <Tooltip />
                <Legend />
                <Line type="monotone" dataKey="equity" stroke="#34d399" dot={false} strokeWidth={2} />
                <Line type="monotone" dataKey="benchmark" stroke="#60a5fa" dot={false} strokeWidth={2} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </article>

        <article className="panel">
          <h2>Drawdown Profile</h2>
          <div className="chart-wrap">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={result.equityCurve}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
                <XAxis dataKey="date" tick={false} stroke="#9ca3af" />
                <YAxis stroke="#9ca3af" tickFormatter={(value) => `${(value * 100).toFixed(0)}%`} />
                <Tooltip formatter={(value: number) => `${(value * 100).toFixed(2)}%`} />
                <Area type="monotone" dataKey="drawdown" stroke="#f87171" fill="#7f1d1d" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </article>

        <article className="panel">
          <h2>Trade Return Distribution</h2>
          <div className="chart-wrap">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={result.returnsHistogram}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
                <XAxis dataKey="bucket" stroke="#9ca3af" />
                <YAxis stroke="#9ca3af" />
                <Tooltip />
                <Bar dataKey="count" fill="#818cf8" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </article>
      </section>

      <section className="panel trades-panel">
        <h2>Recent Trades</h2>
        <div className="trades-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Entry</th>
                <th>Exit</th>
                <th>Entry Px</th>
                <th>Exit Px</th>
                <th>PnL %</th>
                <th>PnL $</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {result.trades.slice(-12).reverse().map((trade) => (
                <tr key={`${trade.entryDate}-${trade.exitDate}`}>
                  <td>{trade.entryDate}</td>
                  <td>{trade.exitDate}</td>
                  <td>{trade.entry.toFixed(2)}</td>
                  <td>{trade.exit.toFixed(2)}</td>
                  <td className={trade.pnlPct >= 0 ? 'pos' : 'neg'}>{pct2.format(trade.pnlPct)}</td>
                  <td className={trade.pnlCash >= 0 ? 'pos' : 'neg'}>{currency.format(trade.pnlCash)}</td>
                  <td>{trade.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
