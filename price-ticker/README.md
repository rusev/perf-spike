# Price-ticker performance spike

Measures how io.Connect Desktop (Universal mode) copes with many apps that stream prices and rewrite
`document.title` at a high rate.

| Piece | File | What it does |
| --- | --- | --- |
| Price server | `server.js` | WebSocket feed on `127.0.0.1:8787`: one price per app every 100 ms. Collects the apps' 1 s stats and aggregates them on `POST /record/stop`. |
| Price app | `app.html` | Shows symbol, price and sparkline. Writes `document.title = "<SYM> <price> #<seq>"` every 30 ms (every write changes it). Subscribes to its own window's `onTitleChanged` to time the echo. |
| Launcher | `launcher.html` | Service window. Opens 30 apps as 10 tab groups of 3, tiled 5 x 2 over the primary display. First tab of each group is selected. |
| App definitions | `config/apps/spike-price-ticker.json` | `spike-price-ticker` (tab), `spike-price-ticker-launcher` (service, hidden), `spike-price-ticker-launcher-ui` (visible, for manual runs). |
| Harness | `bench.js` | Starts io.CD with the main process under `--inspect`, starts the launcher, records, quits; repeats and reports medians. |

## Run

```sh
npm run build:dev                                     # once, and after every app/ change
node spikes/price-ticker/bench.js --label baseline
node spikes/price-ticker/bench.js --label fix-x --compare spikes/price-ticker/results/baseline.json
```

Close any running io.CD first (single-instance lock). By default the bench runs an **isolated profile**:
`config/system.json` plus an override whose only app store is a copy of `config/apps/spike-price-ticker.json` and
whose user data lives in `spikes/price-ticker/.bench/` - so the dev profile's autoStart apps and restored layouts
stay out of the numbers. `--dev-profile` runs against the normal dev setup instead. Add `--profile` for a main-process CPU profile
(`results/<label>-run<n>-main.cpuprofile`, open in Chrome DevTools > Performance) and a top-self-time list.

Manual: `node spikes/price-ticker/server.js`, `npm start`, then start **Price Ticker Launcher (visible)** from the launchpad.

## Visualize

`node spikes/price-ticker/viz-export.js` turns every `results/<label>.json` into tidy CSVs in `results/viz/`
(CPU and memory by process group, gateway memory over the window, app-side latency, and a copy of
`results/history.csv`). The **Price Ticker Perf** dashboard (claude.ai artifact) charts those files; after a new
measurement, re-run the exporter and re-attach the five CSVs to the dashboard - the new label then shows up in its
run picker and history table, with its change against `baseline`.

## What is measured (recording window, default 60 s after 15 s warm-up)

- **CPU per process category** (% of one core, OS counters for the whole io.CD process tree): main, GPU,
  price-app renderers, web-group frames, gateway, total. Plus whole-machine CPU.
- **Main process**: event-loop utilization, event-loop delay p50/p95/p99/max, `page-title-updated` events/s.
- **Memory** (working set) per category.
- **Per app, split selected vs background tab**: price latency (server send -> app receive), price -> next frame,
  title writes/s actually achieved (timer throttling), title echo latency (`document.title` -> own window's
  `title-changed` event) and echo ratio (echo events / writes), long-task ms.

The selected/background split comes from each app's `isTabSelected` at report time.

- **Throughput and efficiency**: title writes/s across all apps (the demand), title events delivered/s (title-changed
  events that reached the app whose title changed) and their share, and **CPU-seconds per 1,000 delivered events**.
  Read every CPU change against these: a fix that delivers more work can raise total CPU and still be a win.
- **Noise**: each result stores `spreadPct` = (max - min) / median across its runs, per metric. `--compare` calls a
  change "within noise" when it is no larger than the bigger spread of the two measurements.
- **Power state**: Windows power mode, plan and mains/battery are recorded per measurement. The baseline is
  Balanced mode on mains; the bench warns when a run differs.
