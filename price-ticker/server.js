#!/usr/bin/env node
// Price-ticker spike: WebSocket price feed + stats collector.
//
//   node spikes/price-ticker/server.js [--port 8787] [--interval 100]
//
// WebSocket (same port):
//   app      -> {type:"hello", role:"app", id, symbol, group, slot}
//               {type:"stats", id, selected, visibility, ...raw samples for the last second}
//   launcher -> {type:"hello", role:"launcher"}
//   server   -> app:      {type:"price", symbol, price, seq, serverTs}   every --interval ms
//               launcher: {type:"control", cmd, ...}                    forwarded from POST /control
//
// HTTP (same port):
//   GET  /status          connected apps/launchers, recording flag, server tick health
//   POST /record/start    clear samples, start recording app stats
//   POST /record/stop     stop recording, return the aggregated result
//   POST /control         body {cmd:"stop"|...} forwarded to every launcher

"use strict";

const http = require("http");
const path = require("path");
const { WebSocketServer } = require(require.resolve("ws", { paths: [path.resolve(__dirname, "../..")] }));

const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port ?? 8787);
const INTERVAL = Number(args.interval ?? 100);

const apps = new Map(); // ws -> {id, symbol, group, slot}
const launchers = new Set();
const prices = new Map(); // symbol -> price

let recording = false;
let recordStartedAt = 0;
let samples = newSamples();
let tickSeq = 0;
let tickLate = []; // server-side tick lateness while recording (ms) - proves the feed is not the bottleneck

function newSamples() {
    return {
        // keyed by "selected" | "background"
        selected: newBucket(),
        background: newBucket(),
        perApp: new Map()
    };
}

function newBucket() {
    return {
        reports: 0,
        priceMsgs: 0,
        priceLat: [],
        paintLat: [],
        titleWrites: 0,
        titleInterval: [],
        titleEchoes: 0,
        titleEchoLat: [],
        titleFreshLat: [],
        longTasks: 0,
        longTaskMs: 0
    };
}

const server = http.createServer(async (req, res) => {
    try {
        if (req.method === "GET" && req.url === "/status") {
            return json(res, 200, status());
        }
        if (req.method === "POST" && req.url === "/record/start") {
            samples = newSamples();
            tickLate = [];
            recording = true;
            recordStartedAt = Date.now();
            return json(res, 200, { recording: true, at: recordStartedAt });
        }
        if (req.method === "POST" && req.url === "/record/stop") {
            recording = false;
            return json(res, 200, aggregate(Date.now() - recordStartedAt));
        }
        if (req.method === "POST" && req.url === "/control") {
            const body = JSON.parse((await readBody(req)) || "{}");
            let sent = 0;
            for (const ws of launchers) {
                ws.send(JSON.stringify({ type: "control", ...body }));
                sent++;
            }
            return json(res, 200, { sent });
        }
        json(res, 404, { error: "not found" });
    } catch (e) {
        json(res, 500, { error: String(e && e.stack || e) });
    }
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString());
        } catch {
            return;
        }
        if (msg.type === "hello") {
            if (msg.role === "launcher") {
                launchers.add(ws);
            } else {
                apps.set(ws, { id: msg.id, symbol: msg.symbol, group: msg.group, slot: msg.slot });
                if (!prices.has(msg.symbol)) {
                    prices.set(msg.symbol, 100 + Math.random() * 100);
                }
            }
        } else if (msg.type === "stats") {
            if (recording) {
                addStats(msg);
            }
        }
    });
    ws.on("close", () => {
        apps.delete(ws);
        launchers.delete(ws);
    });
});

// One tick loop for every client; each app gets its own symbol's price.
let nextTick = Date.now() + INTERVAL;
function tick() {
    const now = Date.now();
    if (recording) {
        tickLate.push(now - nextTick);
    }
    tickSeq++;
    for (const [ws, info] of apps) {
        const prev = prices.get(info.symbol) ?? 100;
        const price = Math.max(1, prev * (1 + (Math.random() - 0.5) * 0.002));
        prices.set(info.symbol, price);
        if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: "price", symbol: info.symbol, price: Number(price.toFixed(4)), seq: tickSeq, serverTs: Date.now() }));
        }
    }
    nextTick += INTERVAL;
    // self-correcting schedule so the feed rate stays at 1000/INTERVAL per app
    setTimeout(tick, Math.max(0, nextTick - Date.now()));
}
setTimeout(tick, INTERVAL);

function addStats(msg) {
    const bucket = msg.selected ? samples.selected : samples.background;
    mergeInto(bucket, msg);
    let per = samples.perApp.get(msg.id);
    if (!per) {
        per = { id: msg.id, group: msg.group, slot: msg.slot, ...newBucket(), selectedReports: 0 };
        samples.perApp.set(msg.id, per);
    }
    mergeInto(per, msg);
    if (msg.selected) {
        per.selectedReports++;
    }
}

function mergeInto(b, m) {
    b.reports++;
    b.priceMsgs += m.priceMsgs || 0;
    pushAll(b.priceLat, m.priceLat);
    pushAll(b.paintLat, m.paintLat);
    b.titleWrites += m.titleWrites || 0;
    pushAll(b.titleInterval, m.titleInterval);
    b.titleEchoes += m.titleEchoes || 0;
    pushAll(b.titleEchoLat, m.titleEchoLat);
    pushAll(b.titleFreshLat, m.titleFreshLat);
    b.longTasks += m.longTasks || 0;
    b.longTaskMs += m.longTaskMs || 0;
}

function pushAll(target, src) {
    if (Array.isArray(src)) {
        for (const v of src) {
            target.push(v);
        }
    }
}

function summarizeBucket(b) {
    // reports are 1 per app-second, so "per app per second" rates divide by reports
    const perAppSec = (n) => (b.reports ? round(n / b.reports) : 0);
    return {
        appSeconds: b.reports,
        priceMsgsPerAppSec: perAppSec(b.priceMsgs),
        priceLatMs: pct(b.priceLat),
        paintLatMs: pct(b.paintLat),
        titleWritesPerAppSec: perAppSec(b.titleWrites),
        titleIntervalMs: pct(b.titleInterval),
        titleEchoesPerAppSec: perAppSec(b.titleEchoes),
        titleEchoRatio: b.titleWrites ? round(b.titleEchoes / b.titleWrites) : 0,
        titleEchoLatMs: pct(b.titleEchoLat),
        // per title write: time until that title or a newer one came back to the app (see app.html)
        titleFreshLatMs: pct(b.titleFreshLat),
        longTasksPerAppSec: perAppSec(b.longTasks),
        longTaskMsPerAppSec: perAppSec(b.longTaskMs)
    };
}

function aggregate(durationMs) {
    // Throughput over the whole window, summed across every app: what was asked of io.CD (title writes) and what it
    // delivered back (title-changed events received by the app whose title changed), plus the price feed.
    const sec = durationMs / 1000;
    const sum = (k) => samples.selected[k] + samples.background[k];
    const perSec = (v) => (sec > 0 ? round(v / sec) : 0);
    return {
        durationMs,
        totals: {
            titleWritesPerSec: perSec(sum("titleWrites")),
            titleEventsDeliveredPerSec: perSec(sum("titleEchoes")),
            priceMsgsPerSec: perSec(sum("priceMsgs"))
        },
        appsConnected: apps.size,
        appsReporting: samples.perApp.size,
        serverTickLateMs: pct(tickLate),
        selected: summarizeBucket(samples.selected),
        background: summarizeBucket(samples.background),
        perApp: [...samples.perApp.values()].map((p) => ({ id: p.id, group: p.group, slot: p.slot, selectedShare: p.reports ? round(p.selectedReports / p.reports) : 0, ...summarizeBucket(p) }))
    };
}

function status() {
    return {
        apps: apps.size,
        launchers: launchers.size,
        recording,
        intervalMs: INTERVAL,
        tickSeq
    };
}

function pct(arr) {
    if (!arr.length) {
        return { n: 0 };
    }
    const s = Float64Array.from(arr).sort();
    const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    let sum = 0;
    for (const v of s) {
        sum += v;
    }
    return { n: s.length, mean: round(sum / s.length), p50: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(s[s.length - 1]) };
}

function round(v) {
    return Math.round(v * 100) / 100;
}

function json(res, code, body) {
    res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(body));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => resolve(data));
        req.on("error", reject);
    });
}

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith("--")) {
            const key = argv[i].slice(2);
            const next = argv[i + 1];
            out[key] = next === undefined || next.startsWith("--") ? true : (i++, next);
        }
    }
    return out;
}

server.listen(PORT, "127.0.0.1", () => {
    console.log(`[price-ticker] ws+http on 127.0.0.1:${PORT}, price every ${INTERVAL}ms`);
});
