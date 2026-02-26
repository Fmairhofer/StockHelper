# StockHelper Quant Lab

Professional stock visualization and strategy analytics UI built with React + TypeScript + Vite.

## Features

- Strategy controls: symbol, SMA windows, capital, commission/slippage, stop loss, take profit
- Real market data loader (Yahoo Finance daily historical candles)
- Professional metrics: Total Return, CAGR, Volatility, Sharpe, Sortino, Max Drawdown, Calmar, Win Rate, Profit Factor
- Visual analytics: equity curve vs benchmark, drawdown profile, trade return distribution
- Backtest output table with entry/exit, PnL %, PnL $, and exit reason

## Run

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
npm run preview
```

## Notes

- App loads real historical data from Yahoo Finance and updates charts/metrics from those candles.
- If the request fails (invalid symbol, rate limit, network/CORS), app falls back to deterministic synthetic data and shows an error message.
