# Price-ticker spike: where the cost is and what to change

Scenario: 60 tabbed apps (20 tab groups of 3, Universal mode), each writing `document.title` every 30 ms (selected
tabs; background tabs are throttled by Chromium to ~1/s) and receiving a price every 100 ms. Measured 2026-11-11 on
the dev PC (Core Ultra 7 165H, 22 logical processors, Balanced mode, on mains). Numbers are medians of 3 runs unless
marked; `V` = verified by measurement or in code, `I` = inferred.

## 1. The size of the prize

| | Baseline (titles on) | Control: titles off | Caused by titles |
| --- | --- | --- | --- |
| CPU, whole io.CD tree | 12.9 cores | 0.67 cores (1 run) | **95%** |
| Price-app renderers | 7.6 cores | 0.33 cores | 96% |
| GPU process | 1.75 cores | 0.26 cores | 85% |
| Web-group frames | 1.35 cores | 0.01 cores | 99% |
| Network Service | 0.97 cores | 0.04 cores | 96% |
| Main / gateway | 0.43 / 0.39 cores | 0.02 / 0.00 cores | 95% / 100% |
| Private memory at 90 s | 9.5 GB | 5.4 GB | 43% |
| Gateway memory | +1.4 GB/min | flat, 126 MB | all |
| Price latency p95, selected tab | 11.0 s | 0.3 s | |

Demand is 708 title changes/s. io.CD delivers 66/s of them back to the app whose title changed (9%), at 194
CPU-seconds per 1,000 delivered events. **Essentially all of io.CD's cost in this scenario is the title path.** (V)

## 2. What one title change costs, end to end

```
renderer: document.title = …                         (×708/s across apps)
  └─ main: page-title-updated → TitleHandler → ElectronStickyWindow.applyEffectiveTitle
       ├─ web groups: windowManager "window-event" → shared AsyncSequelizer hop → group.updateWindowProperties
       │     → rebuild 11 properties incl. every channel → webContents.send(UpdatePageProperties)  ── 1 IPC / change
       │     → web-group frame re-sets the tab caption → repaint (GPU)
       ├─ tracing span: webContents.getOSProcessId() (native) per change
       └─ windows facade: T42.Wnd.OnEvent.push(TitleChanged)  — no branch → ALL subscribers
            └─ gateway: 1 JSON.stringify + 1 ws send PER SUBSCRIBER (~65: 60 apps + launcher + system pages)
                 → ~46,000 msgs/s demanded → localhost TCP → Chromium Network Service (one process, all sockets)
                      → every renderer: JSON.parse w/ reviver, cloneDeep, span, promise → onTitleChanged
```

Measured on a live instance (V, `results/diag/diag-60-renderers.json`): **every app receives every window's
`TitleChanged` (234 B each)**, not just its own, but only 57/s (selected tab) to 259/s (background tab) of the ~708/s
arrive, because delivery is backed up. The receiving renderer's JS is only 5.5% busy, so the apps are not the
choke point. The **Network Service sits at ~100% of one core**: it carries every renderer WebSocket (gateway traffic and
the price feed alike), which is why prices arrive 11 s late. The gateway uses only ~0.4 cores but has no
slow-consumer handling: `socket.send` ignores backpressure (`gateway-server ws/core.ts:95`, V), so undelivered JSON
strings pile up on its heap until it hits V8's ~4 GB cap (seen at 90 and 120 apps, V). Its memory monitor first runs
after 300 s, after the crash (V).

## 3. Candidate changes, ranked by expected impact in this scenario

| # | Change | Where | Cuts | Expected effect | Risk |
| --- | --- | --- | --- | --- | --- |
| 1 | **Coalesce title updates per window at the source**: latest title wins, applied at most every N ms (e.g. 100 ms; configurable) | main: `electronStickyWindow.ts` `page-title-updated` → `TitleHandler` | everything downstream ×3.3 for selected tabs: IPC to frames, caption repaints, event pushes, gateway fan-out | large: GPU, web-group frames, main and gateway all scale with the change rate; fan-out 708/s → ~240/s | Low. Final title always lands within N ms; no one can read >10 titles/s. Apps that need *every* intermediate title over the API lose them. |
| 2 | **Stop broadcasting TitleChanged to everyone**: post it to the owning window immediately (`WindowEventTarget.Window`, already used for Hibernated/Resumed), broadcast to other clients coalesced at a slower rate (e.g. 1 s) | `windows/agm/facade.ts` `pushEvent` | gateway fan-out from ~65× per change to 1× (+ slow broadcast) | very large on gateway, Network Service and renderers: ~46k msgs/s → ~0.3k/s owner posts + ≤ 60×65/s broadcast | Medium. Other apps' view of `win.title` for foreign windows lags up to the broadcast interval; owner keeps full fidelity. No client-library change. |
| 3 | **Gateway slow-consumer protection**: per-socket high-water mark on `bufferedAmount` (drop stream events or close with a code); stopgap: `ws` ping in `gw.configuration` to cut sockets that lag > 1–2 intervals | gateway (vendor) / `config/system.json` | unbounded gateway memory | turns "io.CD dies" into "one slow client reconnects"; no CPU change | Dropping events breaks stream semantics; ping stopgap can cause reconnect storms. Needed even after 1–2: a frozen or debugger-paused renderer will still blow the gateway. |
| 4 | **Web-group IPC per change**: send only the changed property (caption), skip the channel rebuild, coalesce per frame, don't queue title updates behind layout ops in the shared sequelizer | `webGroups/manager.ts:469`, `helpers/content.ts:204`, `group.ts` | main CPU + frame renderer work per change | medium on main and web-group frames (1.35 cores) | Low; touches web-group update path. |
| 5 | **Per-event overhead in main**: drop the native `getOSProcessId()` in the title span, Map lookup instead of `subscriptions().find` per targeted event, fix the duplicate raw push of window events (`facade.ts:961`) | main | main CPU | small (main is 0.43 cores) | Low. |
| 6 | **Client-library per-event cost**: no DIAGNOSTIC payload/`cloneDeep` per stream event with one handler, skip the `finished.finally` promise when already resolved | `packages/desktop-client` + core | renderer JS (~30–50% of a small number) | small: renderer JS is ~5.5%; most renderer cost is native receive | Library release; needs care with semantics. |

Bugs found along the way (not hot here, worth separate tickets): channel selector re-styled on every title change
when a window has channel restrictions (reference comparison, `internalChannelSelector.ts:64`); a 10 s timer +
listener leaked per window event while any workspace window is loading (`workspaces/handlers/window.ts:54`); the
gateway's memory monitor never runs before 300 s.

Not worth doing: raising the gateway heap (`--max-old-space-size`, capped ~4 GB by Electron), `clients.buffer_size`
and `limits.large_msg_threshold` (both ignored by the gateway), `clients.inactive_seconds` (scavenges healthy clients).

## Results so far

### Fix 2 — owner-first title events (`fix2-title-owner-first`, 3 runs, vs `baseline`)

`app/windows/agm/eventRouter.ts` (used by `facade.ts`): a window's title change after a quiet second is broadcast as
before; faster changes go to the owning app at once and to everyone else as the latest title once per second. A
window's pending title is broadcast before any other broadcast event of that window and before every
`CommandExecuted`, so `await win.setTitle()` and event order still hold for every caller. Owner lookups use a map kept
by the stream's subscription handlers instead of scanning `subscriptions()` per event. Tests:
`app/windows/agm/eventRouter.spec.ts` (19, incl. this 60-window scenario in fake time).

| | Baseline | Fix 2 | Change |
| --- | --- | --- | --- |
| CPU, io.CD tree | 12.9 cores | 5.7 cores | −56% |
| Title events delivered / s | 66 | 769 | ×11.6 (every write arrives) |
| CPU-s per 1,000 delivered events | 194 | 6.2 | −97% |
| Private memory at 90 s | 9.5 GB | 5.8 GB | −39% |
| Gateway memory | +1.4 GB/min, 3.1 GB | flat, 110 MB | backlog gone |
| Price latency p95, selected | 11.0 s | 5 ms | |
| Title echo p50 / p95, selected | 57 s / 115 s | 1 ms / 10 ms | |
| Network Service + utility | 0.97 cores | 0.26 cores | −73% |

Unchanged within noise: main (0.37 cores), GPU (1.4 cores), web-group frames (1.27 cores) - the caption IPC and
repaint per change are fix 1/4 territory. Main event-loop delay p99 rose 18.9 → 22.2 ms (beyond its ±1% spread):
small, to watch. Delivered share is 1.08: the owner of a rapidly changing window gets its latest title once more with
each trailing broadcast (at most 1/s), as designed. A live check from a non-owner (the launcher) saw rapidly changing
windows update ~1.3 times/s.

### Fix 1 — document titles coalesced at the source (`fix1-title-coalesce`, 3 runs, vs `fix2-title-owner-first`)

`TitleHandler.queueDocumentTitle` (used by the `page-title-updated` handlers of `ElectronStickyWindow` and
`FramelessWindow`): the first document title after a quiet 100 ms is applied at once; faster ones replace each other
and the latest is applied when the 100 ms ends. A custom (`setTitle`) or user (header) title applies a queued document
title first, so write order is kept; the window's `dispose()` drops a queued title. Everything downstream - caption IPC
and repaint, window events, the router from fix 2 - now runs at most 10 times a second per window. Tests:
`titleHandler.documentTitleQueue.spec.ts` (13). Fix 2 was re-measured with the new title-freshness metric first
(5.3 cores, ±3.4%), so this comparison is like for like.

| | Fix 2 | Fix 1 + 2 | Change | vs baseline |
| --- | --- | --- | --- | --- |
| CPU, io.CD tree | 5.3 cores | 3.5 cores | −35% | 12.9 → 3.5 (−73%) |
| Main | 0.38 | 0.18 | −53% | |
| GPU | 1.32 | 0.74 | −44% | |
| Web-group frames | 1.20 | 0.46 | −62% | |
| Gateway | 0.23 | 0.12 | −49% | |
| Price-app renderers | 1.85 | 1.67 | within noise | |
| Title freshness p50 / p95, selected | 1 / 8 ms | 59 / 108 ms | the 100 ms cap | |
| Price latency p95, selected | 5 ms | 5 ms | unchanged | 11 s → 5 ms |

Delivered events (768 → 284/s) and CPU per delivered event read "worse" by design: intermediate titles are skipped.
Main event-loop delay p99 rose again, 22.3 → 24.7 ms (spread ±0.3%), while main CPU halved - consistent with more
short timers (inferred); worth a look, not user-visible at this size. The no-titles floor is 0.67 cores; the remaining
title-driven cost is mostly the price apps' own renderers (1.67 cores), which set `document.title` 33 times a second
themselves - io.CD cannot avoid that work.

## 4. Proposed order

1. **Fix 1** (coalesce at source): one place, low risk, helps every consumer. Measure as `fix1-title-coalesce`.
2. **Fix 2** (owner-only + slow broadcast): the structural fan-out fix; should remove the gateway backlog.
3. **Fix 3** (gateway protection): reliability, measured by surviving 120 apps for the window.
4. Fixes 4–6 as clean-ups, each measured; keep any that move a headline metric beyond noise.

Each fix is judged on: CPU (cores) and CPU per 1,000 delivered events (lower), delivered events/s and delivered
share (higher), gateway growth (≈0), price and echo latency (lower) — against `baseline`, beyond the run-to-run spread.
