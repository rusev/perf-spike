#!/usr/bin/env node
// Turns every results/<label>.json into tidy CSVs for charts (results/viz/), one row per label x run x item.
// "run" is 1..n for each measured run and "median" for the median across runs.
//
//   node spikes/price-ticker/viz-export.js
//
// Files:
//   cpu_by_category.csv     label, run, category, cpuPct            (% of one core, averaged over the window)
//   memory_by_category.csv  label, run, atS, category, privateMB, workingSetMB
//   gateway_memory.csv      label, run, tS, privateMB                (gateway, every 5 s through the window)
//   latency.csv             label, run, tab, priceLatP50, priceLatP95, paintLatP95, titleWritesPerAppSec,
//                           titleEchoLatP50, titleEchoLatP95, titleEchoRatio, titleFreshP50, titleFreshP95
//   history.csv             copied from results/history.csv (one row of headline medians per label)

"use strict";

const fs = require("fs");
const path = require("path");

const RESULTS = path.join(__dirname, "results");
const OUT = path.join(RESULTS, "viz");
fs.mkdirSync(OUT, { recursive: true });

// order labels by when they were measured, so charts read left to right as the work went
const results = fs.readdirSync(RESULTS)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS, f), "utf8")))
    .filter((r) => r.label && r.median && Array.isArray(r.runs))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));

const cpu = [], mem = [], gw = [], lat = [];

for (const r of results) {
    const sets = [["median", r.median], ...r.runs.map((x) => [String(x.run), x.metrics])];
    for (const [run, m] of sets) {
        for (const [category, v] of Object.entries(m.cpu || {})) {
            if (category === "total" || category.startsWith("other:") || typeof v !== "number") continue;
            cpu.push({ label: r.label, run, category, cpuPct: v });
        }
        for (const [at, snap] of Object.entries(m.mem || {})) {
            const atS = at.replace(/^s/, "");
            for (const category of Object.keys(snap.privateMB || {})) {
                if (category === "total" || category.startsWith("other:")) continue;
                mem.push({ label: r.label, run, atS, category, privateMB: snap.privateMB[category], workingSetMB: (snap.workingSetMB || {})[category] });
            }
        }
        for (const tab of ["selected", "background"]) {
            const b = m[tab];
            if (!b) continue;
            lat.push({
                label: r.label, run, tab,
                priceLatP50: b.priceLatP50, priceLatP95: b.priceLatP95, paintLatP95: b.paintLatP95,
                titleWritesPerAppSec: b.titleWritesPerAppSec,
                titleEchoLatP50: b.titleEchoLatP50, titleEchoLatP95: b.titleEchoLatP95, titleEchoRatio: b.titleEchoRatio,
                titleFreshP50: b.titleFreshP50, titleFreshP95: b.titleFreshP95
            });
        }
    }
    for (const x of r.runs) {
        const series = x.metrics.gateway && x.metrics.gateway.series;
        if (!series) continue;
        for (const pt of series.split(" ")) {
            const [tS, privateMB] = pt.split(":").map(Number);
            gw.push({ label: r.label, run: String(x.run), tS, privateMB });
        }
    }
}

function writeCsv(name, rows, cols) {
    const cell = (v) => (v === undefined || v === null ? "" : String(v).replace(/[,\r\n]/g, " "));
    fs.writeFileSync(path.join(OUT, name), [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n");
    console.log(`[viz] ${name}: ${rows.length} rows`);
}

writeCsv("cpu_by_category.csv", cpu, ["label", "run", "category", "cpuPct"]);
writeCsv("memory_by_category.csv", mem, ["label", "run", "atS", "category", "privateMB", "workingSetMB"]);
writeCsv("gateway_memory.csv", gw, ["label", "run", "tS", "privateMB"]);
writeCsv("latency.csv", lat, ["label", "run", "tab", "priceLatP50", "priceLatP95", "paintLatP95", "titleWritesPerAppSec", "titleEchoLatP50", "titleEchoLatP95", "titleEchoRatio", "titleFreshP50", "titleFreshP95"]);
if (fs.existsSync(path.join(RESULTS, "history.csv"))) {
    fs.copyFileSync(path.join(RESULTS, "history.csv"), path.join(OUT, "history.csv"));
    console.log("[viz] history.csv copied");
}
