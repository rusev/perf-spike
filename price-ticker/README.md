# Price-ticker performance spike

Measures how io.Connect Desktop (Universal mode) copes with many apps that stream prices and rewrite
`document.title` at a high rate.

| Piece | File | What it does |
| --- | --- | --- |
| Price server | `server.js` | WebSocket feed on `127.0.0.1:8787`: one price per app every 100 ms. Collects the apps' 1 s stats and aggregates them on `POST /record/stop`. |
| Price app | `app.html` | Shows symbol, price and sparkline. Writes `document.title = "<SYM> <price> #<seq>"` every 30 ms (every write changes it). Subscribes to its own window's `onTitleChanged` to time the echo. |
| Launcher | `launcher.html` | Service window. Opens 30 apps as 10 tab groups of 3, tiled 5 x 2 over the primary display. First tab of each group is selected. |
| App definitions | `config/spike-price-ticker.json` | `spike-price-ticker` (tab), `spike-price-ticker-launcher` (service, hidden), `spike-price-ticker-launcher-ui` (visible, for manual runs). |
| Harness | `bench.js` | Starts io.CD with the main process under `--inspect`, starts the launcher, records, quits; repeats and reports medians. |

## Run (Windows, installed io.Connect Desktop)

The spike drives an **installed** io.Connect Desktop; no desktop checkout is needed. Only Node.js is required on the machine.

```bat
npm install
set IOCD_EXE=C:\path\to\io.Connect Desktop.exe
set IOCD_CONFIG=C:\path\to\system.json      REM optional: the installed system.json, base of the isolated profile
npm run bench:baseline
npm run bench -- --label fix-x
npm run bench:compare -- --label fix-x      REM compares against results\baseline.json
npm run bench:profile -- --label fix-x      REM adds a main-process CPU profile
```

Extra bench options go after `--` (see the header of `bench.js`). Other scripts: `server`, `bench:open` (leaves io.CD and the
apps running), `bench:attach`, `diag`, `viz`.

Close any running io.CD first (single-instance lock). The bench starts the exe with `--inspect=9339` and an **isolated
profile**: `--configOverrides` whose only app store is `config\spike-price-ticker.json` from this folder (`{{SPIKE_DIR}}` is
replaced with this folder's path) and whose user data lives in `.bench\`, so the installed profile's autoStart apps and
restored layouts stay out of the numbers. It finds io.CD's app modules (`gd/context.js`, `gd/shutdown.js`) through the main
process's module cache, so the install layout does not matter.

**Not verified against a packed build:** whether the installed exe accepts `--inspect` (an Electron fuse can disable it), and
whether `--configOverrides` works without `--config`. If the exe refuses `--inspect`, start io.CD yourself with a build that
allows it, then use `--attach` (`npm run bench:attach -- --label x`). The recorded "git head" is the exe's ProductVersion.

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
