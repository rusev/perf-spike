#!/usr/bin/env node
// Price-ticker spike benchmark harness.
//
//   node spikes/price-ticker/bench.js --label baseline
//   node spikes/price-ticker/bench.js --label fix1 --compare spikes/price-ticker/results/baseline.json
//
// Per run: start io.CD (dev build, main process under --inspect) -> start the launcher service window with the
// scenario as its context -> wait until every app is streaming -> warm up -> record for --duration seconds -> quit.
// Runs are repeated (--runs, default 3) and each metric is reported as the median across runs.
//
// Options:
//   --label <name>          results file name (results/<label>.json)                    default: run-<timestamp>
//   --runs <n>              repetitions                                                  default: 3
//   --count <n>             price-ticker apps                                            default: 60 (20 groups of 3)
//   --group <n>             tabs per tab group                                           default: 3
//   --title-interval <ms>   document.title write interval (0 = never write the title)    default: 30
//   --echo <true|false>     apps subscribe to their own title-changed event              default: true
//   --warmup <s>            seconds after all apps stream, before recording              default: 10
//   --duration <s>          recording window (CPU is averaged over all of it)            default: 120
//   --mem-at <s,s>          seconds into the window at which memory is snapshotted       default: 45,90
//   --profile               also record a CPU profile of the main process (results/<label>-run<i>-main.cpuprofile)
//   --compare <file>        print the delta against an earlier results file
//   --attach                use an already running io.CD started with --inspect=<inspect-port> (no start/quit)
//   --inspect-port <n>      main-process inspector port                                  default: 9339
//   --port <n>              price server port                                            default: 8787
//   --keep-open             leave io.CD and the apps running after the last run
//   --dev-profile           run with the normal dev config/user data instead of the isolated spike profile
//   --rdp-port <n>          also open Chromium's remote debugging port (renderer diagnostics, see diag.js)
//   --gw-transport <t>      gw.transport.client for the isolated profile: ws | messagePort | auto  default: not set (ws)

"use strict";

const { spawn, execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

// The installed io.Connect Desktop to measure: IOCD_EXE = full path of "io.Connect Desktop.exe" (not needed with --attach).
// IOCD_CONFIG (optional) = the installed system.json, used as the base of the isolated profile.
const IOCD_EXE = process.env.IOCD_EXE;
const WebSocket = require("ws");

const args = parseArgs(process.argv.slice(2));
const opt = {
    label: args.label || `run-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    runs: Number(args.runs ?? 3),
    count: Number(args.count ?? 60),
    group: Number(args.group ?? 3),
    titleIntervalMs: Number(args["title-interval"] ?? 30),
    echo: String(args.echo ?? "true") !== "false",
    warmup: Number(args.warmup ?? 10),
    duration: Number(args.duration ?? 120),
    memAt: String(args["mem-at"] ?? "45,90").split(",").map(Number).filter((n) => n > 0),
    profile: !!args.profile,
    compare: args.compare,
    attach: !!args.attach,
    inspectPort: Number(args["inspect-port"] ?? 9339),
    port: Number(args.port ?? 8787),
    keepOpen: !!args["keep-open"],
    devProfile: !!args["dev-profile"],
    rdpPort: args["rdp-port"] ? Number(args["rdp-port"]) : undefined,
    gwTransport: args["gw-transport"]
};
const RESULTS = path.join(__dirname, "results");
let iocdExit; // set when the io.CD process of the current run exits; aborts every wait
class FatalError extends Error {} // thrown from a waitFor probe to stop waiting immediately
fs.mkdirSync(RESULTS, { recursive: true });

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

async function main() {
    console.log(`[bench] ${opt.label}: ${opt.runs} run(s), ${opt.count} apps / groups of ${opt.group}, title every ${opt.titleIntervalMs}ms, echo ${opt.echo}, warmup ${opt.warmup}s, record ${opt.duration}s, gw transport ${opt.gwTransport || "not set"}`);
    const power = await powerState();
    console.log(`[bench] power: ${power.mode} mode, plan ${power.plan}, ${power.onAC ? "on mains" : "ON BATTERY"}`);
    if (!power.onAC || power.mode !== (process.platform === "darwin" ? "Normal" : "Balanced")) {
        console.log("[bench] WARNING: the baseline was measured in Balanced mode on mains - this measurement is not comparable");
    }
    const server = await ensureServer();
    const runs = [];
    try {
        for (let i = 1; i <= opt.runs; i++) {
            console.log(`\n[bench] run ${i}/${opt.runs}`);
            runs.push(await oneRun(i, i === opt.runs && opt.keepOpen));
        }
    } finally {
        if (server && !opt.keepOpen) {
            server.kill();
        }
    }

    const median = medianOf(runs.map((r) => r.metrics));
    const result = {
        label: opt.label,
        at: new Date().toISOString(),
        git: await gitInfo(),
        machine: { cpus: os.cpus().length, cpuModel: os.cpus()[0].model, totalMemGB: Math.round(os.totalmem() / 2 ** 30), power },
        options: opt,
        median,
        // run-to-run spread per metric: (max - min) / |median| in %. A change smaller than this is within noise.
        spreadPct: spreadOf(runs.map((r) => r.metrics), median),
        runs
    };
    const out = path.join(RESULTS, `${opt.label}.json`);
    fs.writeFileSync(out, JSON.stringify(result, null, 2));
    console.log(`\n[bench] wrote ${path.relative(__dirname, out)}`);
    appendHistory(result);
    printSummary(result, opt.compare ? JSON.parse(fs.readFileSync(opt.compare, "utf8")) : undefined);
}

// ---------------------------------------------------------------- one run

async function oneRun(i, keepOpen) {
    const machineBusyBeforePct = await machineBusy(5000);
    console.log(`[bench] machine CPU before io.CD: ${machineBusyBeforePct}% of ${os.cpus().length} cores`);
    const proc = opt.attach ? undefined : startIocd(i);
    if (proc) {
        proc.once("exit", (code) => {
            iocdExit = `io.CD exited early (code ${code}) - see results/${opt.label}-run${i}-iocd.log`;
        });
    }
    iocdExit = undefined;
    const cdp = await connectInspector(opt.inspectPort, 120_000);
    try {
        await waitFor("io.CD app manager", async () => (await evalMain(cdp, `(() => { try { return !!ctx().appManager.getApplication("spike-price-ticker-launcher"); } catch { return false; } })()`)), 180_000);
        const electronPid = await evalMain(cdp, `process.pid`);

        console.log("[bench] starting launcher");
        // fire and forget: readiness is "every app streams", read from the price server
        await evalMain(cdp, `(ctx().appManager.start("spike-price-ticker-launcher", undefined, ${JSON.stringify({
            count: opt.count, groupSize: opt.group, titleIntervalMs: opt.titleIntervalMs, echo: opt.echo, wsUrl: `ws://127.0.0.1:${opt.port}`, autoLaunch: true
        })}).catch((e) => console.error("[price-ticker] launcher start failed", e)), true)`);
        const tLaunch = Date.now();
        await waitFor(`${opt.count} apps streaming`, async () => {
            if (await evalMain(cdp, `ctx().isShuttingDown`)) {
                throw new FatalError("io.CD is shutting down (gateway or another critical app stopped?) - see the run's iocd.log and .bench/userdata/logs");
            }
            return (await getJson(`/status`)).apps >= opt.count;
        }, Math.max(240_000, opt.count * 3000));
        const launchMs = Date.now() - tLaunch;
        console.log(`[bench] all apps streaming after ${launchMs}ms, warming up ${opt.warmup}s`);
        await sleep(opt.warmup * 1000);

        // ---- record ----
        await evalMain(cdp, MONITOR_START);
        await postJson("/record/start");
        const os0 = await osSnapshot(electronPid);
        const cpus0 = os.cpus();
        if (opt.profile) {
            await cdp.send("Profiler.enable");
            await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
            await cdp.send("Profiler.start");
        }
        console.log(`[bench] recording ${opt.duration}s (memory at ${opt.memAt.join("s, ")}s)`);
        const tRec = Date.now();
        const memSnaps = {};
        for (const at of opt.memAt.filter((s) => s < opt.duration)) {
            await sleep(Math.max(0, tRec + at * 1000 - Date.now()));
            memSnaps[at] = await osSnapshot(electronPid);
        }
        await sleep(Math.max(0, tRec + opt.duration * 1000 - Date.now()));
        let profileFile;
        if (opt.profile) {
            const { profile } = await cdp.send("Profiler.stop");
            profileFile = path.join(RESULTS, `${opt.label}-run${i}-main.cpuprofile`);
            fs.writeFileSync(profileFile, JSON.stringify(profile));
        }
        const appStats = await postJson("/record/stop");
        const os1 = await osSnapshot(electronPid);
        const cpus1 = os.cpus();
        const mainStats = await evalMain(cdp, MONITOR_STOP);

        const metrics = buildMetrics({ appStats, mainStats, os0, os1, cpus0, cpus1, launchMs, electronPid, memSnaps });
        metrics.machineBusyBeforePct = machineBusyBeforePct;
        if (machineBusyBeforePct > 15) {
            console.log(`[bench] WARNING: machine was ${machineBusyBeforePct}% busy before io.CD started - this run is noisy`);
            metrics.noisy = true;
        }
        let profileTop;
        if (profileFile) {
            const profile = JSON.parse(fs.readFileSync(profileFile, "utf8"));
            profileTop = profileSummary(profile, 25);
            metrics.main.jsBusyPct = profileTop.jsBusyPct;
        }
        printRun(metrics);
        if (profileFile) {
            console.log(`[bench] main profile: ${path.relative(__dirname, profileFile)}`);
            printProfileTop(profileTop, 15);
        }
        const processes = processTable({ mainStats, os0, os1, electronPid });
        console.log("[bench] top processes by CPU:");
        console.table(processes.slice(0, 12).map((p) => ({ pid: p.pid, category: p.category, kind: p.kind, cpu: p.cpu, privMB: p.privMB, wsMB: p.memMB, url: p.url.slice(0, 70) })));
        return { run: i, metrics, perApp: appStats.perApp, processes, profile: profileFile && path.relative(__dirname, profileFile), profileTop };
    } finally {
        if (!keepOpen && !opt.attach) {
            await postJson("/control", { cmd: "stop" }).catch(() => undefined);
            await quitIocd(cdp, proc);
        } else {
            cdp.close();
        }
    }
}

// Isolated profile (default): the system config is config/system.json plus an override whose only app store holds a
// copy of the spike's app definitions and whose user-data folder is the spike's own. That keeps the dev profile's
// autoStart apps (demo servers, client-list apps) and any restored layout out of the measurement.
function isolatedArgs() {
    const root = path.join(__dirname, ".bench");
    const apps = path.join(root, "apps");
    fs.mkdirSync(apps, { recursive: true });
    for (const f of fs.readdirSync(apps)) fs.unlinkSync(path.join(apps, f));
    const definition = fs.readFileSync(path.join(__dirname, "config", "spike-price-ticker.json"), "utf8")
        .replace(/\{\{SPIKE_DIR\}\}/g, __dirname.replace(/\\/g, "/"));
    fs.writeFileSync(path.join(apps, "spike-price-ticker.json"), definition);
    const override = {
        appStores: [{ type: "path", details: { path: apps } }],
        folders: { userData: path.join(root, "userdata") },
        shutdownOnEmptyAppList: false,
        ...(opt.gwTransport ? { gw: { transport: { client: opt.gwTransport } } } : {})
    };
    const overrideFile = path.join(root, "system.override.json");
    fs.writeFileSync(overrideFile, JSON.stringify(override, null, 2));
    const base = process.env.IOCD_CONFIG ? [`--config=${process.env.IOCD_CONFIG}`] : [];
    return [...base, "--configOverrides", `--config0=${overrideFile}`];
}

function startIocd(i) {
    if (!IOCD_EXE || !fs.existsSync(IOCD_EXE)) {
        console.error(`[bench] IOCD_EXE must be the full path of the installed "io.Connect Desktop.exe" (got ${IOCD_EXE || "nothing"}). Or start io.CD yourself with --inspect=${opt.inspectPort} and pass --attach.`);
        process.exit(1);
    }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const log = fs.openSync(path.join(RESULTS, `${opt.label}-run${i}-iocd.log`), "w");
    const extra = opt.devProfile ? [] : isolatedArgs();
    console.log(`[bench] starting io.CD (inspector :${opt.inspectPort}, ${opt.devProfile ? "dev profile" : "isolated profile"})`);
    const rdp = opt.rdpPort ? [`--remote-debugging-port=${opt.rdpPort}`] : [];
    const proc = spawn(IOCD_EXE, [`--inspect=${opt.inspectPort}`, ...rdp, ...extra], { env, stdio: ["ignore", log, log], windowsHide: false });
    proc.on("exit", (code) => console.log(`[bench] io.CD exited (${code})`));
    return proc;
}

async function quitIocd(cdp, proc) {
    console.log("[bench] quitting io.CD");
    try {
        // io.CD ignores a bare app.quit(); use its own shutdown flow, without saving the layout or asking
        await Promise.race([evalMain(cdp, `(appMod("gd/shutdown.js").performShutdown({ autoSave: false, showDialog: false, reason: "price-ticker bench" }).catch(() => undefined), true)`), sleep(5000)]);
    } catch { /* inspector goes away during quit */ }
    cdp.close();
    if (!proc) {
        return;
    }
    const exited = await Promise.race([new Promise((r) => proc.once("exit", () => r(true))), sleep(30_000).then(() => false)]);
    if (!exited || proc.exitCode === null) {
        console.log("[bench] io.CD did not quit in 30s, killing the process tree");
        if (process.platform === "darwin") {
            const snap = await osSnapshotMac(proc.pid).catch(() => ({ tree: new Map([[proc.pid, {}]]) }));
            for (const pid of snap.tree.keys()) {
                try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
            }
        } else {
            await new Promise((r) => execFile("taskkill", ["/T", "/F", "/PID", String(proc.pid)], () => r()));
        }
    }
    // single-instance lock + gateway shutdown need a moment before the next run
    await sleep(3000);
}

// ---------------------------------------------------------------- main-process monitor (evaluated in io.CD main)

// process.mainModule is Electron's bootstrap module, and an installed app has an unknown (asar) root, so app modules
// are found through the module cache: the already loaded gd/context.js gives the app directory, and the other modules
// are required by absolute path from it. The cache is keyed by the resolved file name, so this is the same GDContext
// instance io.CD uses.
const APP_MOD = `const appMod = (rel) => {
    const key = Object.keys(process.mainModule.constructor._cache).find((k) => /[\\\\/]gd[\\\\/]context\\.js$/.test(k));
    if (!key) throw new Error("io.CD app modules are not loaded yet");
    return process.mainModule.require(key.replace(/gd[\\\\/]context\\.js$/, rel));
};
`;
const PRELUDE = `${APP_MOD}const ctx = () => appMod("gd/context.js").default;`;

const MONITOR_START = `(() => {
    const r = process.mainModule.require;
    const { monitorEventLoopDelay, performance } = r("perf_hooks");
    const { app, webContents } = r("electron");
    const g = globalThis.__pt || (globalThis.__pt = { hooked: new WeakSet() });
    if (g.eld) g.eld.disable();
    clearInterval(g.timer);
    g.eld = monitorEventLoopDelay({ resolution: 10 });
    g.eld.enable();
    g.elu0 = performance.eventLoopUtilization();
    g.cpu0 = process.cpuUsage();
    g.t0 = Date.now();
    g.titleEvents = 0;
    // gateway memory every 5s (getAppMetrics memory is in KB); "gone" once its process is no longer there
    clearInterval(g.gwTimer);
    const gwMetric = app.getAppMetrics().find((m) => m.type === "Utility" && /gateway/i.test(m.name || m.serviceName || ""));
    g.gwPid = gwMetric && gwMetric.pid;
    g.gw = [];
    const gwSample = () => {
        const m = app.getAppMetrics().find((x) => x.pid === g.gwPid);
        g.gw.push(m ? { s: Math.round((Date.now() - g.t0) / 1000), privMB: Math.round((m.memory.privateBytes ?? m.memory.workingSetSize) / 1024), wsMB: Math.round(m.memory.workingSetSize / 1024) } : { s: Math.round((Date.now() - g.t0) / 1000), gone: true });
    };
    gwSample();
    g.gwTimer = setInterval(gwSample, 5000);
    for (const wc of webContents.getAllWebContents()) {
        if (!g.hooked.has(wc)) { g.hooked.add(wc); wc.on("page-title-updated", () => { g.titleEvents++; }); }
    }
    return true;
})()`;

const MONITOR_STOP = `(() => {
    const r = process.mainModule.require;
    const { performance } = r("perf_hooks");
    const { webContents } = r("electron");
    const g = globalThis.__pt;
    clearInterval(g.timer);
    g.eld.disable();
    const durMs = Date.now() - g.t0;
    const cpu = process.cpuUsage(g.cpu0);
    const elu = performance.eventLoopUtilization(g.elu0);
    const ns = (v) => Math.round(v / 1e4) / 100;
    const pids = new Map();
    for (const wc of webContents.getAllWebContents()) {
        let url = ""; try { url = wc.getURL(); } catch {}
        const pid = wc.getOSProcessId();
        if (!pids.has(pid)) pids.set(pid, []);
        pids.get(pid).push(url);
    }
    return {
        durMs,
        cpuPct: Math.round(((cpu.user + cpu.system) / 1000 / durMs) * 1000) / 10,
        elu: Math.round(elu.utilization * 1000) / 10,
        eld: { p50: ns(g.eld.percentile(50)), p95: ns(g.eld.percentile(95)), p99: ns(g.eld.percentile(99)), max: ns(g.eld.max) },
        titleEventsPerSec: Math.round((g.titleEvents / durMs) * 100000) / 100,
        gwSeries: (clearInterval(g.gwTimer), g.gw),
        // one call, only to learn each pid's process type; CPU and memory come from OS counters
        samples: [r("electron").app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, name: m.name || m.serviceName || "" }))],
        rendererUrls: [...pids.entries()].map(([pid, urls]) => ({ pid, urls }))
    };
})()`;

async function evalMain(cdp, expression) {
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `(async () => { ${PRELUDE} return await (${expression}); })()`,
        awaitPromise: true,
        returnByValue: true
    });
    if (exceptionDetails) {
        throw new Error(`main eval failed: ${exceptionDetails.exception && exceptionDetails.exception.description || exceptionDetails.text}`);
    }
    return result.value;
}

// ---------------------------------------------------------------- OS-level CPU of the whole io.CD process tree

function osSnapshot(rootPid) {
    return process.platform === "darwin" ? osSnapshotMac(rootPid) : osSnapshotWin(rootPid);
}

// macOS: ps for the tree, cumulative CPU (M:SS.ss) and RSS; top for each process's physical footprint, the closest
// equivalent of Windows private bytes. cpu100ns keeps the Windows unit so buildMetrics is unchanged.
function osSnapshotMac(rootPid) {
    const run = (cmd, argv) => new Promise((resolve, reject) => execFile(cmd, argv, { maxBuffer: 64 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))));
    const cpuSec = (t) => {
        const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
        return Number(d) * 86400 + rest.split(":").reduce((a, v) => a * 60 + Number(v), 0);
    };
    const bytes = (m) => {
        const x = /^([\d.]+)([BKMGT]?)/.exec(m || "");
        return x ? Number(x[1]) * ({ B: 1, "": 1, K: 1024, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 })[x[2]] : 0;
    };
    return Promise.all([run("ps", ["-axo", "pid=,ppid=,time=,rss=,comm="]), run("top", ["-l", "1", "-stats", "pid,mem"])]).then(([psOut, topOut]) => {
        const footprint = new Map();
        for (const line of topOut.split("\n")) {
            const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
            if (m) footprint.set(Number(m[1]), bytes(m[2]));
        }
        const all = [];
        for (const line of psOut.split("\n")) {
            const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
            if (m) all.push({ pid: Number(m[1]), ppid: Number(m[2]), cpu: cpuSec(m[3]), rssKB: Number(m[4]), name: path.basename(m[5].trim()) });
        }
        const children = new Map();
        for (const p of all) {
            if (!children.has(p.ppid)) children.set(p.ppid, []);
            children.get(p.ppid).push(p);
        }
        const tree = new Map();
        const stack = all.filter((p) => p.pid === rootPid);
        while (stack.length) {
            const p = stack.pop();
            const ws = p.rssKB * 1024;
            tree.set(p.pid, { pid: p.pid, name: p.name, cpu100ns: Math.round(p.cpu * 1e7), ws, priv: footprint.get(p.pid) ?? ws });
            stack.push(...(children.get(p.pid) || []));
        }
        return { at: Date.now(), tree };
    });
}

function osSnapshotWin(rootPid) {
    // PrivatePageCount is in bytes despite its name (= private bytes / commit charge of the process)
    const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress";
    return new Promise((resolve, reject) => {
        execFile("powershell.exe", ["-NoProfile", "-Command", ps], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
            if (err) {
                return reject(err);
            }
            const all = JSON.parse(stdout);
            const children = new Map();
            for (const p of all) {
                if (!children.has(p.ParentProcessId)) children.set(p.ParentProcessId, []);
                children.get(p.ParentProcessId).push(p);
            }
            const tree = new Map();
            const stack = all.filter((p) => p.ProcessId === rootPid);
            while (stack.length) {
                const p = stack.pop();
                tree.set(p.ProcessId, { pid: p.ProcessId, name: p.Name, cpu100ns: Number(p.KernelModeTime) + Number(p.UserModeTime), ws: Number(p.WorkingSetSize), priv: Number(p.PrivatePageCount) });
                stack.push(...(children.get(p.ProcessId) || []));
            }
            resolve({ at: Date.now(), tree });
        });
    });
}

// ---------------------------------------------------------------- metrics

function categorize(mainStats, electronPid) {
    const byPid = new Map(); // pid -> category
    const types = new Map();
    for (const s of mainStats.samples) {
        for (const m of s) {
            types.set(m.pid, m);
        }
    }
    for (const [pid, { type, name }] of types) {
        if (type === "Browser") byPid.set(pid, "main");
        else if (type === "GPU") byPid.set(pid, "gpu");
        else if (type === "Tab") byPid.set(pid, "otherRenderers");
        else if (/gateway|\bgw\b/i.test(name)) byPid.set(pid, "gateway");
        else byPid.set(pid, "utility");
    }
    for (const { pid, urls } of mainStats.rendererUrls) {
        const u = urls.join(" ");
        if (/price-ticker\/app\.html/.test(u)) byPid.set(pid, "priceApps");
        else if (/price-ticker\/launcher\.html/.test(u)) byPid.set(pid, "launcher");
        else if (/webGroups|web-groups|webgroups/i.test(u)) byPid.set(pid, "webGroupFrames");
        else if (/workspaces/i.test(u)) byPid.set(pid, "workspaceFrames");
    }
    if (electronPid) byPid.set(electronPid, "main");
    return byPid;
}

function buildMetrics({ appStats, mainStats, os0, os1, cpus0, cpus1, launchMs, electronPid, memSnaps }) {
    const cat = categorize(mainStats, electronPid);
    const sec = (os1.at - os0.at) / 1000;

    // OS CPU per category, % of one core, averaged over the window
    const cpu = {};
    const add = (k, v) => (cpu[k] = (cpu[k] || 0) + v);
    for (const [pid, p1] of os1.tree) {
        const p0 = os0.tree.get(pid);
        const used = (p1.cpu100ns - (p0 ? p0.cpu100ns : 0)) / 1e7; // s of CPU
        const pct = (used / sec) * 100;
        const name = (p1.name || "").toLowerCase();
        const k = cat.get(pid) || (/gw|gateway|node/.test(name) ? "gateway" : `other:${name}`);
        add(k, pct);
        add("total", pct);
    }
    for (const k of Object.keys(cpu)) cpu[k] = round1(cpu[k]);

    // memory: OS snapshots of the whole io.CD tree at fixed points of the window, MB per category.
    // private = private bytes (memory only that process holds; sums across processes without double counting);
    // ws = working set (resident pages incl. shared DLL/code pages, so its sum over-counts shared memory).
    const memAt = {};
    for (const [at, snap] of Object.entries(memSnaps || {})) {
        const priv = {}, ws = {};
        for (const [pid, p] of snap.tree) {
            const k = cat.get(pid) || `other:${p.name}`;
            priv[k] = (priv[k] || 0) + p.priv / 2 ** 20;
            ws[k] = (ws[k] || 0) + p.ws / 2 ** 20;
            priv.total = (priv.total || 0) + p.priv / 2 ** 20;
            ws.total = (ws.total || 0) + p.ws / 2 ** 20;
        }
        for (const o of [priv, ws]) for (const k of Object.keys(o)) o[k] = Math.round(o[k]);
        memAt[`s${at}`] = { processes: snap.tree.size, privateMB: priv, workingSetMB: ws };
    }

    // whole-machine CPU, % of all cores
    let idle = 0, total = 0;
    cpus1.forEach((c, i) => {
        const a = c.times, b = cpus0[i].times;
        const t = (a.user - b.user) + (a.nice - b.nice) + (a.sys - b.sys) + (a.idle - b.idle) + (a.irq - b.irq);
        total += t;
        idle += a.idle - b.idle;
    });

    const appBucket = (b) => ({
        priceMsgsPerAppSec: b.priceMsgsPerAppSec,
        priceLatP50: b.priceLatMs.p50, priceLatP95: b.priceLatMs.p95, priceLatP99: b.priceLatMs.p99,
        paintLatP50: b.paintLatMs.p50, paintLatP95: b.paintLatMs.p95,
        titleWritesPerAppSec: b.titleWritesPerAppSec,
        titleIntervalP95: b.titleIntervalMs.p95,
        titleEchoesPerAppSec: b.titleEchoesPerAppSec,
        titleEchoRatio: b.titleEchoRatio,
        titleEchoLatP50: b.titleEchoLatMs.p50, titleEchoLatP95: b.titleEchoLatMs.p95, titleEchoLatP99: b.titleEchoLatMs.p99,
        titleFreshP50: b.titleFreshLatMs && b.titleFreshLatMs.p50, titleFreshP95: b.titleFreshLatMs && b.titleFreshLatMs.p95, titleFreshP99: b.titleFreshLatMs && b.titleFreshLatMs.p99,
        longTaskMsPerAppSec: b.longTaskMsPerAppSec,
        appSeconds: b.appSeconds
    });

    return {
        launchMs,
        appsReporting: appStats.appsReporting,
        machineCpuPct: round1((1 - idle / total) * 100),
        cpu,
        mem: memAt,
        main: { cpuPct: mainStats.cpuPct, eldP50: mainStats.eld.p50, eldP95: mainStats.eld.p95, eldP99: mainStats.eld.p99, eldMax: mainStats.eld.max, titleEventsPerSec: mainStats.titleEventsPerSec },
        selected: appBucket(appStats.selected),
        background: appBucket(appStats.background),
        serverTickLateP99: appStats.serverTickLateMs.p99,
        gateway: gatewaySummary(mainStats.gwSeries),
        // what io.CD was asked to do vs what it delivered, and CPU per unit of delivered work
        throughput: {
            titleWritesPerSec: appStats.totals.titleWritesPerSec,
            titleEventsDeliveredPerSec: appStats.totals.titleEventsDeliveredPerSec,
            deliveredShare: appStats.totals.titleWritesPerSec ? round2(appStats.totals.titleEventsDeliveredPerSec / appStats.totals.titleWritesPerSec) : null,
            priceMsgsPerSec: appStats.totals.priceMsgsPerSec
        },
        efficiency: {
            // cores / (events per second) = CPU-seconds per event; x1000 = CPU-seconds per 1,000 delivered events
            cpuSecPer1kEvents: appStats.totals.titleEventsDeliveredPerSec ? round1((cpu.total / 100 / appStats.totals.titleEventsDeliveredPerSec) * 1000) : null
        }
    };
}

// Gateway memory over the window: start/end/peak private MB, growth per minute (least-squares slope) and survival.
function gatewaySummary(series) {
    const pts = (series || []).filter((p) => !p.gone);
    if (!pts.length) return { alive: false, samples: 0 };
    const n = pts.length;
    const mx = pts.reduce((a, p) => a + p.s, 0) / n, my = pts.reduce((a, p) => a + p.privMB, 0) / n;
    const sxx = pts.reduce((a, p) => a + (p.s - mx) ** 2, 0), sxy = pts.reduce((a, p) => a + (p.s - mx) * (p.privMB - my), 0);
    return {
        alive: !(series || []).some((p) => p.gone),
        samples: n,
        privStartMB: pts[0].privMB,
        privEndMB: pts[n - 1].privMB,
        privPeakMB: Math.max(...pts.map((p) => p.privMB)),
        privGrowthMBPerMin: sxx ? Math.round((sxy / sxx) * 60 * 10) / 10 : 0,
        series: pts.map((p) => `${p.s}:${p.privMB}`).join(" ")
    };
}

// One row per bench invocation in results/history.csv: identity, scenario and the median of every headline metric -
// the input for before/after charts. Columns are the KEY_METRICS paths, so adding a metric adds a column; rows written
// before that keep it empty (the header is rewritten as the union).
function appendHistory(result) {
    const file = path.join(RESULTS, "history.csv");
    const fixed = ["label", "at", "gitHead", "appDirty", "count", "groupSize", "titleIntervalMs", "echo", "durationS", "runs", "noisyRuns", "gatewayAliveRuns", "powerMode", "onAC"];
    // each metric's median, then its run-to-run spread (% of the median) as "spread:<metric>"
    const metricCols = [...KEY_METRICS.map(([p]) => p), ...KEY_METRICS.map(([p]) => `spread:${p}`)];
    const row = {
        label: result.label,
        at: result.at,
        gitHead: result.git.head.split(" ")[0],
        appDirty: result.git.appDirty,
        count: result.options.count,
        groupSize: result.options.group,
        titleIntervalMs: result.options.titleIntervalMs,
        echo: result.options.echo,
        durationS: result.options.duration,
        runs: result.runs.length,
        noisyRuns: result.runs.filter((r) => r.metrics.noisy).length,
        gatewayAliveRuns: result.runs.filter((r) => r.metrics.gateway && r.metrics.gateway.alive).length,
        powerMode: result.machine.power && result.machine.power.mode,
        onAC: result.machine.power && result.machine.power.onAC
    };
    for (const p of metricCols) row[p] = p.startsWith("spread:") ? get(result.spreadPct, p.slice(7)) : get(result.median, p);
    let rows = [];
    let cols = [...fixed, ...metricCols];
    if (fs.existsSync(file)) {
        const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
        const header = lines[0].split(",");
        rows = lines.slice(1).map((l) => Object.fromEntries(l.split(",").map((v, i) => [header[i], v])));
        cols = [...new Set([...header, ...cols])];
    }
    rows = rows.filter((r) => r.label !== row.label); // re-running a label replaces its row
    rows.push(row);
    const cell = (v) => (v === undefined || v === null ? "" : String(v).replace(/[,\r\n]/g, " "));
    fs.writeFileSync(file, [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n");
    console.log(`[bench] history: ${path.relative(__dirname, file)} (${rows.length} row(s))`);
}

// ---------------------------------------------------------------- reporting

const KEY_METRICS = [
    // [path, label, lowerIsBetter]
    ["cpu.total", "CPU io.CD tree (% of 1 core)", true],
    ["throughput.titleWritesPerSec", "Title writes / s, all apps (demand)", null],
    ["throughput.titleEventsDeliveredPerSec", "Title events delivered / s, all apps", false],
    ["throughput.deliveredShare", "Share of title writes delivered", false],
    ["efficiency.cpuSecPer1kEvents", "CPU-s per 1,000 delivered title events", true],
    ["throughput.priceMsgsPerSec", "Price messages received / s, all apps", false],
    ["cpu.main", "CPU main", true],
    ["cpu.gpu", "CPU GPU", true],
    ["cpu.priceApps", "CPU price-app renderers", true],
    ["cpu.webGroupFrames", "CPU web-group frames", true],
    ["cpu.gateway", "CPU gateway", true],
    ["machineCpuPct", "Machine CPU (% all cores)", true],
    ["main.jsBusyPct", "Main JS busy % (profile runs only)", true],
    ["cpu.utility", "CPU utility processes", true],
    ["cpu.otherRenderers", "CPU other renderers", true],
    ["machineBusyBeforePct", "Machine CPU before io.CD (noise)", null],
    ["main.eldP99", "Main event-loop delay p99 ms", true],
    ["main.eldMax", "Main event-loop delay max ms", true],
    ["main.titleEventsPerSec", "page-title-updated / s (main)", null],
    ["mem.s45.privateMB.total", "Memory @45s private MB (tree)", true],
    ["mem.s90.privateMB.total", "Memory @90s private MB (tree)", true],
    ["mem.s45.workingSetMB.total", "Memory @45s working set MB (tree)", true],
    ["mem.s90.workingSetMB.total", "Memory @90s working set MB (tree)", true],
    ["mem.s90.privateMB.main", "Memory @90s private MB main", true],
    ["mem.s90.privateMB.gateway", "Memory @90s private MB gateway", true],
    ["mem.s90.privateMB.webGroupFrames", "Memory @90s private MB web-group frames", true],
    ["mem.s90.privateMB.priceApps", "Memory @90s private MB price apps", true],
    ["mem.s90.processes", "Processes in io.CD tree @90s", null],
    ["selected.priceLatP95", "Selected: price latency p95 ms", true],
    ["selected.paintLatP95", "Selected: price->frame p95 ms", true],
    ["selected.titleWritesPerAppSec", "Selected: title writes / app / s", false],
    ["selected.titleFreshP50", "Selected: title freshness p50 ms", true],
    ["selected.titleFreshP95", "Selected: title freshness p95 ms", true],
    ["background.titleFreshP95", "Background: title freshness p95 ms", true],
    ["selected.titleEchoLatP50", "Selected: title echo p50 ms", true],
    ["selected.titleEchoLatP95", "Selected: title echo p95 ms", true],
    ["selected.titleEchoRatio", "Selected: title echo ratio", false],
    ["background.priceLatP95", "Background: price latency p95 ms", true],
    ["background.titleWritesPerAppSec", "Background: title writes / app / s", null],
    ["background.titleEchoLatP95", "Background: title echo p95 ms", true],
    ["gateway.privGrowthMBPerMin", "Gateway private MB growth / min", true],
    ["gateway.privPeakMB", "Gateway private MB peak", true],
    ["launchMs", "Launch all apps ms", true]
];

function printRun(m) {
    const rows = KEY_METRICS.map(([p, label]) => [label, fmt(get(m, p))]);
    console.table(Object.fromEntries(rows));
}

function printSummary(result, baseline) {
    console.log(`\n[bench] ${result.label} - median of ${result.runs.length} run(s)${baseline ? ` vs ${baseline.label}` : ""}`);
    const table = {};
    for (const [p, label, lowerIsBetter] of KEY_METRICS) {
        const v = get(result.median, p);
        const spread = result.runs.map((r) => get(r.metrics, p)).filter((x) => typeof x === "number");
        const row = { value: fmt(v), runs: spread.map(fmt).join(" / "), spread: fmtSpread(get(result.spreadPct, p)) };
        if (baseline) {
            const b = get(baseline.median, p);
            row.baseline = fmt(b);
            if (typeof v === "number" && typeof b === "number" && b !== 0) {
                const d = ((v - b) / Math.abs(b)) * 100;
                const noise = Math.max(get(result.spreadPct, p) || 0, get(baseline.spreadPct || {}, p) || 0);
                const verdict = Math.abs(d) <= noise ? " within noise" : lowerIsBetter === null ? "" : (lowerIsBetter ? d < 0 : d > 0) ? " better" : " worse";
                row.delta = `${d > 0 ? "+" : ""}${d.toFixed(1)}%${verdict}`;
            }
        }
        table[label] = row;
    }
    console.table(table);
}

function fmtSpread(s) {
    return typeof s === "number" ? `±${(s / 2).toFixed(1)}%` : "-";
}

// (max - min) / |median| * 100 for every numeric leaf, across runs
function spreadOf(list, median) {
    const out = {};
    const walk = (objs, med, target) => {
        for (const k of Object.keys(med || {})) {
            const m = med[k];
            const vals = objs.map((o) => o && o[k]);
            if (m && typeof m === "object") {
                target[k] = {};
                walk(vals, m, target[k]);
            } else if (typeof m === "number") {
                const nums = vals.filter((v) => typeof v === "number");
                target[k] = nums.length > 1 && m !== 0 ? round1(((Math.max(...nums) - Math.min(...nums)) / Math.abs(m)) * 100) : nums.length > 1 ? 0 : undefined;
            }
        }
    };
    walk(list, median, out);
    return out;
}

// Windows power plan, power mode (the Settings > Power "mode" overlay) and mains/battery - they change how much CPU
// work a core-second is, so each measurement records them.
function powerState() {
    if (process.platform === "darwin") {
        // macOS has no power plans; record Low Power Mode and mains/battery. "Normal" is the comparable state.
        return new Promise((resolve) => execFile("pmset", ["-g"], (e1, settings) => execFile("pmset", ["-g", "batt"], (e2, batt) => {
            const low = /lowpowermode\s+1/.test(settings || "");
            resolve({ plan: "macOS", mode: low ? "Low Power" : "Normal", onAC: /AC Power/.test(batt || "") });
        })));
    }
    const ps = [
        "$plan = (powercfg /getactivescheme) -replace '.*\\((.*)\\).*', '$1';",
        "$k = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes' -ErrorAction SilentlyContinue;",
        "$b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue;",
        "@{ plan = $plan; overlayAc = [string]$k.ActiveOverlayAcPowerScheme; overlayDc = [string]$k.ActiveOverlayDcPowerScheme; onAC = (-not $b) -or ($b.BatteryStatus -eq 2) } | ConvertTo-Json -Compress"
    ].join(" ");
    const MODES = {
        "00000000-0000-0000-0000-000000000000": "Balanced",
        "ded574b5-45a0-4f42-8737-46345c09c238": "Best performance",
        "961cc777-2547-4f9d-8174-7d86181b8a7a": "Best power efficiency"
    };
    return new Promise((resolve) => execFile("powershell.exe", ["-NoProfile", "-Command", ps], (err, stdout) => {
        try {
            const p = JSON.parse(stdout);
            const overlay = (p.onAC ? p.overlayAc : p.overlayDc) || "00000000-0000-0000-0000-000000000000";
            resolve({ plan: p.plan.trim(), mode: MODES[overlay.toLowerCase()] || overlay, onAC: !!p.onAC });
        } catch {
            resolve({ plan: "unknown", mode: "unknown", onAC: true });
        }
    }));
}

// Self time per function and per source file, as % of the wall-clock sampled. "jsBusyPct" = everything that is not
// idle, i.e. time the main thread spent in JS, GC or V8/Node internals ((program)).
function profileSummary(profile, n) {
    const byId = new Map(profile.nodes.map((nd) => [nd.id, nd]));
    const dt = profile.timeDeltas;
    const counts = new Map();
    profile.samples.forEach((id, i) => counts.set(id, (counts.get(id) || 0) + (dt[i] || 0)));
    const self = new Map();
    const files = new Map();
    let totalUs = 0, idleUs = 0, gcUs = 0, programUs = 0;
    for (const [id, us] of counts) {
        const cf = byId.get(id).callFrame;
        totalUs += us;
        if (cf.functionName === "(idle)") { idleUs += us; continue; }
        if (cf.functionName === "(garbage collector)") { gcUs += us; continue; }
        if (cf.functionName === "(program)") { programUs += us; continue; }
        const file = shortUrl(cf.url) || "(native)";
        const key = `${cf.functionName || "(anonymous)"} ${file}:${cf.lineNumber + 1}`;
        self.set(key, (self.get(key) || 0) + us);
        files.set(file, (files.get(file) || 0) + us);
    }
    const pct = (us) => Math.round((us / totalUs) * 1000) / 10;
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, us]) => ({ pct: pct(us), name: k }));
    return {
        sampledS: Math.round(totalUs / 1e5) / 10,
        jsBusyPct: pct(totalUs - idleUs),
        gcPct: pct(gcUs),
        programPct: pct(programUs),
        functions: top(self),
        files: top(files)
    };
}

function printProfileTop(s, n) {
    console.log(`[bench] main profile: ${s.sampledS}s sampled, busy ${s.jsBusyPct}% (gc ${s.gcPct}%, program ${s.programPct}%)`);
    console.log("  top functions (self):");
    for (const f of s.functions.slice(0, n)) console.log(`    ${String(f.pct).padStart(5)}%  ${f.name}`);
    console.log("  top files (self):");
    for (const f of s.files.slice(0, 10)) console.log(`    ${String(f.pct).padStart(5)}%  ${f.name}`);
}

// Every process in the io.CD tree with its category, CPU (% of one core, OS counters) and memory, highest CPU first.
function processTable({ mainStats, os0, os1, electronPid }) {
    const cat = categorize(mainStats, electronPid);
    const info = new Map();
    for (const s of mainStats.samples) for (const m of s) info.set(m.pid, m);
    const urls = new Map(mainStats.rendererUrls.map((r) => [r.pid, r.urls]));
    const sec = (os1.at - os0.at) / 1000;
    const rows = [];
    for (const [pid, p1] of os1.tree) {
        const p0 = os0.tree.get(pid);
        const m = info.get(pid);
        rows.push({
            pid,
            category: cat.get(pid) || `other:${p1.name}`,
            kind: m ? `${m.type}${m.name ? ":" + m.name : ""}` : p1.name,
            cpu: round1(((p1.cpu100ns - (p0 ? p0.cpu100ns : 0)) / 1e7 / sec) * 100),
            memMB: Math.round(p1.ws / 2 ** 20),
            privMB: Math.round(p1.priv / 2 ** 20),
            url: (urls.get(pid) || []).map(shortPageUrl).join(" | ")
        });
    }
    return rows.sort((a, b) => b.cpu - a.cpu);
}

function shortPageUrl(u) {
    return u.replace(/^file:\/\/\/[A-Za-z]:\/code\/desktop\//, "").replace(/\?.*$/, "");
}

function machineBusy(ms) {
    const a = os.cpus();
    return sleep(ms).then(() => {
        const b = os.cpus();
        let idle = 0, total = 0;
        b.forEach((c, i) => {
            const t1 = c.times, t0 = a[i].times;
            total += (t1.user - t0.user) + (t1.nice - t0.nice) + (t1.sys - t0.sys) + (t1.idle - t0.idle) + (t1.irq - t0.irq);
            idle += t1.idle - t0.idle;
        });
        return round1((1 - idle / total) * 100);
    });
}

function shortUrl(u) {
    if (!u) return "";
    const i = u.replace(/\\/g, "/").lastIndexOf("/app/");
    return i >= 0 ? u.replace(/\\/g, "/").slice(i + 1) : u.replace(/\\/g, "/").split("/").slice(-2).join("/");
}

function pctOf(v, t) {
    return `${((v / t) * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------- helpers

function medianOf(list) {
    const out = {};
    const walk = (objs, target) => {
        const keys = new Set(objs.flatMap((o) => (o && typeof o === "object" ? Object.keys(o) : [])));
        for (const k of keys) {
            const vals = objs.map((o) => o && o[k]);
            if (vals.some((v) => v && typeof v === "object")) {
                target[k] = {};
                walk(vals, target[k]);
            } else {
                const nums = vals.filter((v) => typeof v === "number").sort((a, b) => a - b);
                target[k] = nums.length ? (nums.length % 2 ? nums[(nums.length - 1) / 2] : (nums[nums.length / 2 - 1] + nums[nums.length / 2]) / 2) : undefined;
            }
        }
    };
    walk(list, out);
    return out;
}

function get(o, p) {
    return p.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
}

function fmt(v) {
    return typeof v === "number" ? (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 100) / 100) : v === undefined ? "-" : String(v);
}

function round2(v) {
    return Math.round(v * 100) / 100;
}

function round1(v) {
    return Math.round(v * 10) / 10;
}

async function ensureServer() {
    try {
        await getJson("/status");
        console.log(`[bench] using running price server on :${opt.port}`);
        return undefined;
    } catch { /* start one */ }
    const server = spawn(process.execPath, [path.join(__dirname, "server.js"), "--port", String(opt.port)], { stdio: ["ignore", "inherit", "inherit"] });
    await waitFor("price server", async () => !!(await getJson("/status")), 10_000);
    return server;
}

function request(method, urlPath, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: opt.port, path: urlPath, method, headers: { "content-type": "application/json" } }, (res) => {
            let data = "";
            res.on("data", (c) => (data += c));
            res.on("end", () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}
const getJson = (p) => request("GET", p);
const postJson = (p, b) => request("POST", p, b);

function connectInspector(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            http.get({ host: "127.0.0.1", port, path: "/json/list" }, (res) => {
                let data = "";
                res.on("data", (c) => (data += c));
                res.on("end", () => {
                    try {
                        const target = JSON.parse(data)[0];
                        resolve(cdpClient(target.webSocketDebuggerUrl));
                    } catch (e) {
                        retry(e);
                    }
                });
            }).on("error", retry);
        };
        const retry = (e) => (Date.now() > deadline ? reject(new Error(`inspector :${port} not reachable: ${e && e.message}`)) : setTimeout(attempt, 500));
        attempt();
    });
}

function cdpClient(url) {
    const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    let id = 0;
    const pending = new Map();
    const open = new Promise((r, j) => {
        ws.once("open", r);
        ws.once("error", j);
    });
    ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        }
    });
    ws.on("close", () => {
        for (const { reject } of pending.values()) reject(new Error("inspector closed"));
        pending.clear();
    });
    return {
        async send(method, params) {
            await open;
            const mid = ++id;
            return new Promise((resolve, reject) => {
                pending.set(mid, { resolve, reject });
                ws.send(JSON.stringify({ id: mid, method, params }));
            });
        },
        close: () => ws.close()
    };
}

async function waitFor(what, fn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        if (iocdExit) {
            throw new Error(`${iocdExit} (while waiting for ${what})`);
        }
        try {
            if (await fn()) return;
        } catch (e) {
            if (e instanceof FatalError) throw e;
            last = e;
        }
        await sleep(500);
    }
    throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

// Stands in for the git head of a source run: the installed build's version (history.csv keeps the column name).
function gitInfo() {
    if (!IOCD_EXE) return Promise.resolve({ head: "attached", appDirty: false });
    const ps = `(Get-Item -LiteralPath '${IOCD_EXE.replace(/'/g, "''")}').VersionInfo.ProductVersion`;
    return new Promise((resolve) => execFile("powershell.exe", ["-NoProfile", "-Command", ps], (e, out) => resolve({ head: (out || "").trim() || "unknown", appDirty: false })));
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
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
