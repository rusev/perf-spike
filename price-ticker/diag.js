#!/usr/bin/env node
// Renderer diagnostics for a running price-ticker spike (start it with bench.js --keep-open --rdp-port 9223).
//
//   node spikes/price-ticker/diag.js [--rdp-port 9223] [--seconds 10] [--label diag]
//
// For one selected-tab price app, one background-tab price app and one web-group frame it records, over the same
// window: every WebSocket frame received/sent (grouped by socket, gateway message type and window-event type, with
// bytes), and for the selected app a CPU profile summarised by function and by file.
// Writes results/<label>-renderers.json and the profile as results/<label>-selected-app.cpuprofile.

"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const REPO = path.resolve(__dirname, "../..");
const WebSocket = require(require.resolve("ws", { paths: [REPO] }));

const args = {};
process.argv.slice(2).forEach((a, i, all) => { if (a.startsWith("--")) args[a.slice(2)] = all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true; });
const PORT = Number(args["rdp-port"] || 9223);
const SECONDS = Number(args.seconds || 10);
const LABEL = args.label || "diag";
const RESULTS = path.join(__dirname, "results");

main().catch((e) => { console.error(e); process.exit(1); });

async function main() {
    const targets = await getJson(`http://127.0.0.1:${PORT}/json/list`);
    const pages = targets.filter((t) => t.webSocketDebuggerUrl);
    const apps = pages.filter((t) => /price-ticker\/app\.html/.test(t.url));
    const frames = pages.filter((t) => /webGroups\/app-native/.test(t.url));
    console.log(`[diag] ${apps.length} price apps, ${frames.length} web-group frames`);

    // classify apps by visibility (selected tab = visible document)
    const sessions = [];
    for (const t of apps.slice(0, 12)) {
        const c = await cdp(t.webSocketDebuggerUrl);
        const vis = await c.eval("document.visibilityState");
        sessions.push({ t, c, vis });
    }
    const selected = sessions.find((s) => s.vis === "visible");
    const background = sessions.find((s) => s.vis !== "visible");
    for (const s of sessions) if (s !== selected && s !== background) s.c.close();
    if (!selected || !background) throw new Error("need one visible and one hidden price app");
    const frame = frames[0] && { t: frames[0], c: await cdp(frames[0].webSocketDebuggerUrl) };

    const subjects = [["selectedApp", selected], ["backgroundApp", background], ...(frame ? [["webGroupFrame", frame]] : [])];
    const counters = {};
    for (const [name, s] of subjects) counters[name] = await countFrames(s.c);

    await selected.c.send("Profiler.enable");
    await selected.c.send("Profiler.setSamplingInterval", { interval: 250 });
    await selected.c.send("Profiler.start");
    console.log(`[diag] recording ${SECONDS}s`);
    await new Promise((r) => setTimeout(r, SECONDS * 1000));
    const { profile } = await selected.c.send("Profiler.stop");

    const out = { at: new Date().toISOString(), seconds: SECONDS, subjects: {} };
    for (const [name, s] of subjects) {
        out.subjects[name] = { url: s.t.url.replace(/^file:\/\/\/[A-Za-z]:\/code\/desktop\//, ""), ...counters[name].summary(SECONDS) };
    }
    out.selectedAppProfile = summarizeProfile(profile, 25);
    fs.writeFileSync(path.join(RESULTS, `${LABEL}-selected-app.cpuprofile`), JSON.stringify(profile));
    fs.writeFileSync(path.join(RESULTS, `${LABEL}-renderers.json`), JSON.stringify(out, null, 2));

    for (const [name] of subjects) {
        const s = out.subjects[name];
        console.log(`\n[diag] ${name}: received ${s.recvPerSec} frames/s (${s.recvKBPerSec} KB/s), sent ${s.sentPerSec} frames/s`);
        console.table(s.bySocket);
        console.table(s.byKind.slice(0, 12));
    }
    const p = out.selectedAppProfile;
    console.log(`\n[diag] selected app CPU profile: busy ${p.busyPct}% of ${p.sampledS}s (gc ${p.gcPct}%)`);
    console.table(p.functions.slice(0, 15));
    console.table(p.files.slice(0, 10));
    for (const [, s] of subjects) s.c.close();
}

// Count WebSocket frames on a page via the Network domain, grouped by socket URL and message kind.
async function countFrames(c) {
    const sockets = new Map(); // requestId -> url
    const bySocket = new Map();
    const byKind = new Map();
    let recv = 0, sent = 0, recvBytes = 0;
    c.on("Network.webSocketCreated", (p) => sockets.set(p.requestId, p.url));
    c.on("Network.webSocketFrameReceived", (p) => {
        const url = sockets.get(p.requestId) || "(opened before recording)";
        const data = p.response.payloadData || "";
        recv++;
        recvBytes += data.length;
        const sock = bySocket.get(url) || { frames: 0, bytes: 0 };
        sock.frames++; sock.bytes += data.length; bySocket.set(url, sock);
        const kind = classify(data);
        const k = byKind.get(kind) || { frames: 0, bytes: 0 };
        k.frames++; k.bytes += data.length; byKind.set(kind, k);
    });
    c.on("Network.webSocketFrameSent", () => { sent++; });
    await c.send("Network.enable");
    return {
        summary(sec) {
            const rate = (n) => Math.round((n / sec) * 10) / 10;
            return {
                recvPerSec: rate(recv), recvKBPerSec: rate(recvBytes / 1024), sentPerSec: rate(sent),
                bySocket: [...bySocket.entries()].map(([url, v]) => ({ socket: url.replace(/\?.*/, ""), framesPerSec: rate(v.frames), KBPerSec: rate(v.bytes / 1024) })),
                byKind: [...byKind.entries()].map(([kind, v]) => ({ kind, framesPerSec: rate(v.frames), avgBytes: Math.round(v.bytes / v.frames) })).sort((a, b) => b.framesPerSec - a.framesPerSec)
            };
        }
    };
}

// Gateway frames are JSON; label them by message type plus, for stream data, the window event type when present.
function classify(text) {
    if (text.startsWith("{\"type\":\"price\"") || /"type":"price"/.test(text.slice(0, 40))) return "price feed";
    let m;
    try { m = JSON.parse(text); } catch { return "non-JSON"; }
    if (m && m.type === "price") return "price feed";
    const type = m && (m.type || m.t) || "?";
    const d = m && (m.data || m.d);
    const inner = d && typeof d === "object" ? (d.type || d.data && d.data.type || d.event && d.event.type) : undefined;
    const domain = m && m.domain ? `${m.domain}/` : "";
    return `${domain}${type}${inner ? ` > ${inner}` : ""}`;
}

function summarizeProfile(profile, n) {
    const byId = new Map(profile.nodes.map((nd) => [nd.id, nd]));
    const counts = new Map();
    profile.samples.forEach((id, i) => counts.set(id, (counts.get(id) || 0) + (profile.timeDeltas[i] || 0)));
    const fns = new Map(), files = new Map();
    let total = 0, idle = 0, gc = 0;
    for (const [id, us] of counts) {
        const cf = byId.get(id).callFrame;
        total += us;
        if (cf.functionName === "(idle)") { idle += us; continue; }
        if (cf.functionName === "(garbage collector)") gc += us;
        const file = (cf.url || "(native)").replace(/^.*\//, "");
        const key = `${cf.functionName || "(anonymous)"} ${file}:${cf.lineNumber + 1}`;
        fns.set(key, (fns.get(key) || 0) + us);
        files.set(file, (files.get(file) || 0) + us);
    }
    const pct = (us) => Math.round((us / total) * 1000) / 10;
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, us]) => ({ pct: pct(us), name }));
    return { sampledS: Math.round(total / 1e5) / 10, busyPct: pct(total - idle), gcPct: pct(gc), functions: top(fns), files: top(files) };
}

function cdp(url) {
    const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    let id = 0;
    const pending = new Map();
    const handlers = new Map();
    const open = new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
    ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        } else if (msg.method && handlers.has(msg.method)) {
            for (const h of handlers.get(msg.method)) h(msg.params);
        }
    });
    const api = {
        async send(method, params) {
            await open;
            const mid = ++id;
            return new Promise((resolve, reject) => { pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params })); });
        },
        on(method, fn) { if (!handlers.has(method)) handlers.set(method, []); handlers.get(method).push(fn); },
        async eval(expression) { const r = await api.send("Runtime.evaluate", { expression, returnByValue: true }); return r.result.value; },
        close: () => ws.close()
    };
    return api;
}

function getJson(url) {
    return new Promise((resolve, reject) => http.get(url, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on("error", reject));
}
