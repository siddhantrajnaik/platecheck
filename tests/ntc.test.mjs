// NTC checks: ntc_amplification is rated by the gap to the sample group with the highest mean Ct of the target (NTC
// margin, default 5 cycles), with a Ct floor (threshold − margin) and the Ct threshold as fallback; ntc_recurring compares
// an amplifying NTC with the NTCs of the same target in earlier saved runs (passed as opts.history, each with the run's
// C.ntcSummary). Review decisions on these flags follow rkey, not the wording.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import * as C from "../web/core.js";

const pos = i => String.fromCharCode(65 + Math.floor(i / 12)) + ((i % 12) + 1);
// wells: [sample, target, role, ct, extra?] with extra = { omit, tm, bio_unit }; the extra columns are written only when used
const EXTRA = ["bio_unit", "omit", "tm"];
const csv = wells => {
  const extra = EXTRA.filter(k => wells.some(w => w[4] && k in w[4]));
  return ["well,sample,target,role,quantity,ct" + extra.map(k => `,${k}`).join(""),
    ...wells.map(([s, t, role, ct, x = {}], i) => [pos(i), s, t, role, "", ct == null ? "Undetermined" : ct, ...extra.map(k => x[k] ?? "")].join(","))].join("\n") + "\n";
};
function exp(wells, { values = {}, title = "this run", date } = {}) {
  const e = C.newExperiment({ title, date }, "t");
  e.source = { name: "r.csv", text: csv(wells), sha256: "-" };
  Object.assign(e.ruleset.values, values);
  return e;
}
const run = (wells, opts = {}) => C.analyze(exp(wells, opts), opts.history ? { history: opts.history } : undefined);
const by = (res, rule) => res.findings.filter(f => f.rule === rule);
const one = (res, rule) => { const f = by(res, rule); assert.equal(f.length, 1, `${rule}: ${f.length} flags`); return f[0]; };
const reps = (s, t, cts, x) => cts.map(ct => [s, t, "sample", ct, x]);
const ntc = (t, ct = null, x) => ["NTC", t, "ntc", ct, x];
const ntcOf = (wells, opts) => one(run(wells, opts), "ntc_amplification");

// ------------------------------------------------------------------ severity by the gap to the latest sample group
test("NTC fewer than 5 cycles after the latest sample group is high, even after Ct 35", () => {
  const f = ntcOf([...reps("a", "IL6", [31.5, 32]), ...reps("b", "IL6", [33, 32.8]), ntc("IL6", 36)]);
  assert.equal(f.severity, "high");
  assert.equal(f.description, "NTC well A5 reports Ct 36 for 'IL6'.");
  assert.match(f.evidence, /sample with the highest Ct: 'b' \(mean Ct 32\.90, 2 well\(s\)\); gap 3\.10 cycles; < NTC margin 5; 2 of 2 sample group\(s\) of 'IL6' within the margin/);
  assert.match(f.evidence, /about 12% of that sample's signal at 100% efficiency/);
  assert.deepEqual(f.wells, ["A5"]);
  assert.equal(f.rkey, "A5|IL6|36");
  assert.equal(f.legacySeverity, "medium", "the old Ct-threshold rating, kept for decisions saved before rkey");
});

test("NTC 5 or more cycles after the latest sample group is medium, even before Ct 35", () => {
  const f = ntcOf([...reps("a", "IL6", [20, 20.2]), ...reps("b", "IL6", [21.8, 22]), ntc("IL6", 30)]);
  assert.equal(f.severity, "medium");
  assert.equal(f.legacySeverity, "high");
  assert.match(f.evidence, /'b' \(mean Ct 21\.90, 2 well\(s\)\); gap 8\.10 cycles; ≥ NTC margin 5; 0 of 2 sample group\(s\)/);
  assert.match(f.evidence, /about 0\.36% of that sample's signal/);
  // exactly at the margin counts as far enough behind
  assert.equal(ntcOf([...reps("a", "IL6", [25, 25]), ntc("IL6", 30)]).severity, "medium");
  // the margin is a setting
  assert.equal(ntcOf([...reps("a", "IL6", [20, 20.2]), ...reps("b", "IL6", [21.8, 22]), ntc("IL6", 30)], { values: { ntcMargin: 10 } }).severity, "high");
});

test("only samples of the same target count, and only those with a Ct", () => {
  // GAPDH's late sample must not be the reference for IL6; an undetermined IL6 sample is skipped
  const f = ntcOf([...reps("a", "IL6", [20, null]), ...reps("a", "GAPDH", [33, 33]), ntc("IL6", 31), ntc("GAPDH")]);
  assert.equal(f.target, "IL6");
  assert.equal(f.severity, "medium");
  assert.match(f.evidence, /'a' \(mean Ct 20\.00, 1 well\(s\)\); gap 11\.00 cycles/);
});

test("no sample Ct: falls back to the Ct threshold and says the gap could not be worked out", () => {
  const w = ct => [...reps("a", "IL6", [null, null]), ntc("IL6", ct)];
  const early = ntcOf(w(31));
  assert.equal(early.severity, "high");
  assert.equal(early.description, "NTC well A3 reports Ct 31 for 'IL6'.");
  assert.match(early.evidence, /Ct 31 < threshold 35; no sample of 'IL6' has a usable Ct \(omitted wells and wells named as negatives are left out\), so the gap to the samples could not be worked out/);
  assert.doesNotMatch(early.evidence, /sample with the highest Ct/);
  const late = ntcOf(w(37));
  assert.equal(late.severity, "medium");
  assert.match(late.evidence, /Ct 37 ≥ threshold 35; .*could not be worked out/);
  // a target with no sample wells at all behaves the same
  assert.equal(ntcOf([...reps("a", "GAPDH", [20, 20]), ntc("GAPDH"), ntc("IL6", 31)]).severity, "high");
});

test("NTC margin 0: the Ct threshold decides, and the gap is still reported", () => {
  const w = [...reps("a", "IL6", [20, 20.2]), ntc("IL6", 30)];
  const f = ntcOf(w, { values: { ntcMargin: 0 } });
  assert.equal(f.severity, "high");
  assert.match(f.evidence, /gap 9\.90 cycles; NTC margin is off; Ct 30 < threshold 35; if this is the same product/);
  assert.doesNotMatch(f.evidence, /before Ct \d/, "no Ct floor with the margin off");
  assert.equal(ntcOf(w, { values: { ntcMargin: 0, ntcCtThreshold: 28 } }).severity, "medium");
  // close behind the samples but after Ct 35: medium with the margin off
  assert.equal(ntcOf([...reps("a", "IL6", [34, 34]), ntc("IL6", 36)], { values: { ntcMargin: 0 } }).severity, "medium");
  const r = run(w, { values: { ntcMargin: 0 } });
  assert.ok(r.checksRun.some(x => /an amplifying NTC rated high when below Ct 35[;)]/.test(x)), "checksRun describes the Ct rule");
  assert.ok(run(w).checksRun.some(x => /fewer than 5 cycles after the sample with the highest Ct, or before Ct 30 whatever the gap, or below Ct 35 when no sample has a Ct/.test(x)));
});

test("NTC as early as or earlier than the latest sample group is high, with text that says so", () => {
  const before = ntcOf([...reps("a", "IL6", [31, 32]), ntc("IL6", 30)]);
  assert.equal(before.severity, "high");
  assert.match(before.evidence, /gap -1\.50 cycles; < NTC margin 5; 1 of 1 sample group\(s\).*the NTC comes up as early as that sample or earlier, so it could be all of its signal/);
  assert.doesNotMatch(before.evidence, /%/);
  const same = ntcOf([...reps("a", "IL6", [31, 32]), ntc("IL6", 31.5)]);
  assert.equal(same.severity, "high");
  assert.match(same.evidence, /gap 0 cycles; < NTC margin 5/);
  assert.match(same.evidence, /as early as that sample or earlier/);
});

test("an NTC that did not amplify is not flagged", () => {
  assert.equal(by(run([...reps("a", "IL6", [20, 20]), ntc("IL6")]), "ntc_amplification").length, 0);
});

// ------------------------------------------------------------------ which samples are the reference
test("reference: a sample-role well named as a no-RT (or other negative) is left out", () => {
  const base = [...reps("a", "IL6", [24, 24.2]), ntc("IL6", 33)];
  for (const s of ["c1 -RT", "No RT", "c1 noRT", "NTC 2", "water", "H2O", "blank", "Neg Ctrl", "negative control"]) {
    // some of these names are read as NTC / no-RT by default; the plate map keeps them as samples (a mislabelled control)
    const e = exp([...base, ...reps(s, "IL6", [34, 34])]);
    e.map = Object.fromEntries(C.analyze(e).rows.filter(r => r.sample === s).map(r => [r.id, { role: "sample" }]));
    const res = C.analyze(e);
    assert.equal(res.rows.filter(r => r.sample === s && r.role === "sample").length, 2, s);
    const f = one(res, "ntc_amplification");
    assert.equal(f.severity, "medium", s);
    assert.match(f.evidence, /sample with the highest Ct: 'a' \(mean Ct 24\.10, 2 well\(s\)\); gap 8\.90 cycles; ≥ NTC margin 5; 0 of 1 sample group/, s);
  }
  // a negative named only in the biological unit counts too
  const f = ntcOf([...base, ...reps("s9", "IL6", [34, 34], { bio_unit: "s9 minus RT" })]);
  assert.match(f.evidence, /'a' \(mean Ct 24\.10/);
});

test("reference: IgG and mock stay samples", () => {
  for (const s of ["IgG", "mock"]) {
    const f = ntcOf([...reps("a", "IL6", [24, 24]), ...reps(s, "IL6", [32, 32.2]), ntc("IL6", 34)]);
    assert.equal(f.severity, "high", s);
    assert.match(f.evidence, new RegExp(`sample with the highest Ct: '${s}' \\(mean Ct 32\\.10, 2 well\\(s\\)\\); gap 1\\.90 cycles`), s);
  }
});

test("reference: omitted wells are left out", () => {
  const f = ntcOf([...reps("a", "IL6", [24, 24.2]), ...reps("b", "IL6", [32, 32], { omit: "true" }), ntc("IL6", 33)]);
  assert.equal(f.severity, "medium");
  assert.match(f.evidence, /'a' \(mean Ct 24\.10, 2 well\(s\)\); gap 8\.90/);
  // one omitted replicate of a group: the group mean is of the wells that are kept
  const g = ntcOf([...reps("a", "IL6", [24, 24.2]), ["a", "IL6", "sample", 31, { omit: "true" }], ntc("IL6", 33)]);
  assert.match(g.evidence, /'a' \(mean Ct 24\.10, 2 well\(s\)\)/);
});

test("reference: an outlier well is averaged with its replicates (the group mean is used, not the latest well)", () => {
  const f = ntcOf([...reps("a", "IL6", [24, 24.2, 31]), ...reps("b", "IL6", [22, 22]), ntc("IL6", 33)]);
  assert.equal(f.severity, "medium", "against the single latest well (Ct 31) the gap would be 2 cycles");
  assert.match(f.evidence, /'a' \(mean Ct 26\.40, 3 well\(s\)\); gap 6\.60 cycles; ≥ NTC margin 5; 0 of 2 sample group/);
  // replicates are grouped by biological unit when there is one
  const u = ntcOf([["s1", "IL6", "sample", 24, { bio_unit: "u1" }], ["s2", "IL6", "sample", 30, { bio_unit: "u1" }], ...reps("b", "IL6", [22, 22], { bio_unit: "u2" }), ntc("IL6", 33)]);
  assert.match(u.evidence, /'u1' \(mean Ct 27\.00, 2 well\(s\)\); gap 6\.00/);
});

// ------------------------------------------------------------------ Ct floor, early NTC, Tm
test("Ct floor: an NTC before Ct 30 (threshold 35 − margin 5) is high whatever the gap", () => {
  const f = ntcOf([...reps("a", "IL6", [22, 22.2]), ntc("IL6", 29)]);
  assert.equal(f.severity, "high");
  assert.match(f.evidence, /gap 6\.90 cycles; ≥ NTC margin 5/);
  assert.match(f.evidence, /before Ct 30 \(roughly 248 or more copies, taking 10 copies at Ct 35 and 90% efficiency\): reagent or gross contamination is possible whatever the gap/);
  // at the floor itself it is the gap that decides
  const at = ntcOf([...reps("a", "IL6", [24, 24]), ntc("IL6", 30)]);
  assert.equal(at.severity, "medium");
  assert.doesNotMatch(at.evidence, /before Ct 30/);
  // the floor follows both settings
  const moved = ntcOf([...reps("a", "IL6", [24, 24]), ntc("IL6", 32)], { values: { ntcCtThreshold: 38 } });
  assert.equal(moved.severity, "high");
  assert.match(moved.evidence, /before Ct 33 \(roughly 36 or more copies/);
  assert.equal(ntcOf([...reps("a", "IL6", [20, 20]), ntc("IL6", 29)], { values: { ntcMargin: 8 } }).severity, "medium", "floor 27 with margin 8");
});

test("early NTC: before every sample group it is noted as more often baseline or noise, and the next step changes", () => {
  const f = ntcOf([...reps("a", "IL6", [33, 33.4]), ...reps("b", "IL6", [34, 34]), ntc("IL6", 32)]);
  assert.equal(f.severity, "high");
  assert.doesNotMatch(f.evidence, /before Ct 30/, "not below the floor: the early note stands on its own");
  assert.match(f.evidence, /the NTC comes up before every sample group of 'IL6', which is more often a baseline or noise crossing than template/);
  assert.match(f.next_check, /^Look at this well's amplification curve and the baseline first/);
  // before only some sample groups: no note, the usual next step
  const g = ntcOf([...reps("a", "IL6", [20, 20]), ...reps("b", "IL6", [33, 33.4]), ntc("IL6", 32)]);
  assert.doesNotMatch(g.evidence, /before every sample group/);
  assert.match(g.next_check, /^Review the amplification and melt curves/);
});

test("Tm note: the NTC Tm is compared with the samples' median Tm; primer-dimer named past meltTmTolerance", () => {
  const w = ntm => [...reps("a", "IL6", [24, 24.2], { tm: 80.1 }), ...reps("b", "IL6", [23, 23], { tm: 80.3 }), ntc("IL6", 33, { tm: ntm })];
  const dimer = ntcOf(w(74.5));
  assert.match(dimer.evidence, /NTC Tm 74\.5 °C against 80\.2 °C for the product \(median of the samples\): a different product, so primer-dimer is more likely than template/);
  const same = ntcOf(w(80));
  assert.match(same.evidence, /NTC Tm 80 °C against 80\.2 °C for the product \(median of the samples\)(;|$)/);
  assert.doesNotMatch(same.evidence, /primer-dimer/);
  assert.doesNotMatch(ntcOf(w(74.5), { values: { meltTmTolerance: 6 } }).evidence, /primer-dimer/);
  // no Tm in the file: no Tm note
  assert.doesNotMatch(ntcOf([...reps("a", "IL6", [24, 24.2]), ntc("IL6", 33)]).evidence, /Tm/);
});

// ------------------------------------------------------------------ ntcSummary and fileRunDate
test("ntcSummary: targets with an NTC, one entry per amplifying target (earliest Ct, well count), fingerprint, file date", () => {
  const res = run([...reps("a", "IL6", [20, 20]), ...reps("a", "GAPDH", [18, 18]), ...reps("a", "ACTB", [19, 19]),
    ntc("IL6", 36), ntc("IL6"), ntc("GAPDH"), ["water", "IL6", "ntc", 33.5]]);
  const s = C.ntcSummary(res);
  assert.deepEqual(Object.keys(s).sort(), ["d", "fp", "h", "t"]);
  assert.deepEqual(s.t, ["IL6", "GAPDH"]);
  assert.deepEqual(s.h, [{ target: "IL6", ct: 33.5, n: 2 }]);
  assert.match(s.fp, /^[0-9a-f]{16}$/);
  assert.equal(s.d, null, "a plain CSV has no run date");
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, "plain JSON, so it can be saved with the run");
  assert.deepEqual(C.ntcSummary(null), { t: [], h: [], fp: "", d: null });
  assert.deepEqual(C.ntcSummary({}), { t: [], h: [], fp: "", d: null });
});

test("ntcSummary: h has one entry per target even with more than 200 NTC wells", () => {
  const rows = [];
  for (let i = 0; i < 250; i++) rows.push({ well: `W${i}`, role: "ntc", target: i % 2 ? "IL6" : "GAPDH", ct: String(30 + (i % 7)) });
  rows.push({ well: "S1", role: "sample", target: "IL6", ct: "20" }, { well: "N1", role: "ntc", target: "ACTB", ct: "Undetermined" });
  const s = C.ntcSummary({ rows });
  assert.deepEqual(s.t, ["GAPDH", "IL6", "ACTB"]);
  assert.deepEqual(s.h, [{ target: "GAPDH", ct: 30, n: 125 }, { target: "IL6", ct: 30, n: 125 }]);
});

test("ntcSummary fingerprint: the same for a re-import, different when one Ct changes", () => {
  const w = [...reps("a", "IL6", [24, 24.2]), ...reps("b", "IL6", [25, 25.1]), ntc("IL6", 33), ntc("GAPDH")];
  const fp = wells => C.ntcSummary(run(wells)).fp;
  assert.equal(fp(w), fp(w), "the same file imported into another run");
  assert.equal(fp(w.map(x => [...x])), fp(w));
  // Cts are taken to 2 decimals, so a re-export with more digits is still the same plate
  assert.equal(fp(w.map(x => (x[3] === 24.2 ? [...x.slice(0, 3), 24.2001] : x))), fp(w));
  assert.notEqual(fp(w.map(x => (x[3] === 25.1 ? [...x.slice(0, 3), 25.3] : x))), fp(w), "one sample Ct changed");
  assert.notEqual(fp(w.map(x => (x[3] === 33 ? [...x.slice(0, 3), 34] : x))), fp(w), "the NTC Ct changed");
});

test("fileRunDate reads the run date from the file's run details, not the export date", () => {
  const d = metadata => C.fileRunDate({ metadata });
  assert.equal(d({ "Experiment Run End Time": "2019-04-22 16:47:26 PM EDT" }), "2019-04-22 16:47");
  assert.equal(d({ "* Experiment Run End Time:": "2019-04-22 16:47:26 PM EDT" }), "2019-04-22 16:47");
  assert.equal(d({ "Run End Date/Time": "6/2/13 8:51:19 PM" }), "2013-06-02 20:51");
  assert.equal(d({ "Run End Data/Time": "4/23/2019 1:08:00 PM" }), "2019-04-23 13:08", "the misspelt key some instruments write");
  assert.equal(d({ "Run Date": "Thu Mar 05 21:46:44 EST 2018" }), "2018-03-05 21:46");
  assert.equal(d({ "Date Created": "2019-04-22 16:47:26" }), null, "an export date alone is not a run date");
  assert.equal(d({ "Date Created": "2020-01-01 10:00:00", "Run Date": "2019-04-22" }), "2019-04-22");
  assert.equal(d({}), null);
  assert.equal(C.fileRunDate(null), null);
  assert.equal(d({ "Run Date": "not a date" }), null);
});

// ------------------------------------------------------------------ ntc_recurring
const hit = (target, ct = 34) => ({ target, ct, n: 1 });
const past = (title, date, t, h = []) => ({ id: `id-${title}`, title, date, updated: `${date}T12:00:00Z`, ntc: { t, h } });
const dirty = [...reps("a", "IL6", [24, 24.2]), ...reps("a", "GAPDH", [18, 18.1]), ntc("IL6", 33), ntc("GAPDH")];
const recurEv = /Open them from Your runs, which shows each run's date\. Runs are matched by target name only$/;

test("recurring: one earlier run with an amplifying NTC for the target is enough by default, and is named by date", () => {
  const res = run(dirty, { history: [past("Plate 7", "2024-03-02", ["IL6", "GAPDH"], [hit("IL6", 35.1)]), past("Plate 6", "2024-03-01", ["IL6"])] });
  const f = one(res, "ntc_recurring");
  assert.equal(f.target, "IL6");
  assert.equal(f.severity, "medium");
  assert.equal(f.rkey, "il6");
  assert.deepEqual(f.wells, ["A5"]);
  assert.equal(f.description, "The NTC for 'IL6' also amplified in earlier runs of this target.");
  assert.match(f.evidence, /^this run: A5 Ct 33\. Earlier runs of 'IL6' whose NTC amplified \(1 of the last 2\): 2024-03-02 \(NTC Ct 35\.1\)\. Earlier runs with a clean NTC: 2024-03-01\. /);
  assert.match(f.evidence, recurEv);
  assert.doesNotMatch(f.evidence, /Plate [67]/, "no titles");
  assert.ok(res.checksRun.includes("NTC across runs: an amplifying NTC is compared with the NTCs of the same target in up to 5 earlier saved run(s) (2 earlier run(s) saved, copies of the same plate left out); flagged when they also amplified in at least 1. Only runs saved in the browser that made this analysis are compared; a packet opened in another browser is compared with that browser's runs"));
  assert.ok(!res.notAssessed.some(x => x.startsWith("NTC across runs")));
});

test("recurring: target names match ignoring case and surrounding spaces", () => {
  const f = one(run(dirty, { history: [past("old", "2024-01-01", ["il6 "], [hit(" Il6", 36)])] }), "ntc_recurring");
  assert.equal(f.target, "IL6");
  assert.match(f.evidence, /\(1 of the last 1\): 2024-01-01 \(NTC Ct 36\)\. Open them/);
});

test("recurring: not flagged when the earlier runs' NTCs were clean", () => {
  const res = run(dirty, { history: [past("a", "2024-03-02", ["IL6", "GAPDH"]), past("b", "2024-03-01", ["IL6"])] });
  assert.equal(by(res, "ntc_recurring").length, 0);
  assert.equal(by(res, "ntc_amplification").length, 1, "the run's own NTC is still flagged");
});

test("recurring: not flagged for a hit on a different target", () => {
  const res = run(dirty, { history: [past("a", "2024-03-02", ["IL6", "GAPDH"], [hit("GAPDH")]), past("b", "2024-03-01", ["IL6x"], [hit("IL6x")])] });
  assert.equal(by(res, "ntc_recurring").length, 0);
  // and this run's clean GAPDH NTC is not flagged however often GAPDH's NTC amplified before
  assert.ok(!by(run(dirty, { history: [past("c", "2024-03-02", ["GAPDH"], [hit("GAPDH")])] }), "ntc_recurring").length);
});

test("recurring: only the ntcRecurRuns most recent earlier runs with the target count (sorted by date, newest first)", () => {
  const history = [
    past("old hit", "2024-01-01", ["IL6"], [hit("IL6")]),          // given first, but the oldest
    past("clean 2", "2024-03-01", ["IL6"]),
    past("other target", "2024-04-01", ["GAPDH"], [hit("GAPDH")]), // newest, but no IL6 NTC: not one of the window
    past("clean 1", "2024-02-01", ["IL6"]),
  ];
  assert.equal(by(run(dirty, { values: { ntcRecurRuns: 2 }, history }), "ntc_recurring").length, 0, "old hit is outside a window of 2");
  const f = one(run(dirty, { values: { ntcRecurRuns: 3 }, history }), "ntc_recurring");
  assert.match(f.evidence, /\(1 of the last 3\): 2024-01-01 \(NTC Ct 34\)\. Earlier runs with a clean NTC: 2024-03-01; 2024-02-01\./);
  // with no date the saved time is used
  const noDate = [{ ...past("undated hit", "", ["IL6"], [hit("IL6")]), updated: "2024-05-01T00:00:00Z" }, past("clean", "2024-04-01", ["IL6"])];
  assert.match(one(run(dirty, { values: { ntcRecurRuns: 1 }, history: noDate }), "ntc_recurring").evidence, /\(1 of the last 1\): 2024-05-01 00:00 \(NTC Ct 34\)/);
  // the run date written in the file (ntc.d) comes before the run's date field
  const fileDated = [{ ...past("hit", "2024-01-01", ["IL6"], [hit("IL6")]), ntc: { t: ["IL6"], h: [hit("IL6")], d: "2024-06-01 09:30" } }, past("clean", "2024-04-01", ["IL6"])];
  assert.match(one(run(dirty, { values: { ntcRecurRuns: 1 }, history: fileDated }), "ntc_recurring").evidence, /\(1 of the last 1\): 2024-06-01 09:30/);
});

test("recurring: ntcRecurMin 2 needs two earlier runs with a hit", () => {
  const two = [past("a", "2024-03-03", ["IL6"], [hit("IL6")]), past("b", "2024-03-02", ["IL6"]), past("c", "2024-03-01", ["IL6"], [hit("IL6", 37)])];
  assert.equal(by(run(dirty, { values: { ntcRecurMin: 2 }, history: two.slice(0, 2) }), "ntc_recurring").length, 0);
  const f = one(run(dirty, { values: { ntcRecurMin: 2 }, history: two }), "ntc_recurring");
  assert.match(f.evidence, /\(2 of the last 3\): 2024-03-03 \(NTC Ct 34\); 2024-03-01 \(NTC Ct 37\)\. Earlier runs with a clean NTC: 2024-03-02\./);
});

test("recurring: fewer earlier runs with the target than ntcRecurMin is listed as not assessed", () => {
  const res = run(dirty, { values: { ntcRecurMin: 2 }, history: [past("a", "2024-03-03", ["IL6"], [hit("IL6")]), past("g", "2024-03-02", ["GAPDH"])] });
  assert.equal(by(res, "ntc_recurring").length, 0);
  assert.ok(res.notAssessed.includes("NTC across runs: fewer earlier saved runs with the target than the 2 needed for 'IL6' (1)."), res.notAssessed.join("\n"));
});

test("recurring: switched off by ntcRecurMin 0 or ntcRecurRuns 0", () => {
  const history = [past("a", "2024-03-02", ["IL6"], [hit("IL6")])];
  for (const values of [{ ntcRecurMin: 0 }, { ntcRecurRuns: 0 }]) {
    const res = run(dirty, { values, history });
    assert.equal(by(res, "ntc_recurring").length, 0, JSON.stringify(values));
    assert.ok(res.notAssessed.includes("NTC across runs: switched off in the rule set."), JSON.stringify(values));
    assert.ok(!res.checksRun.some(x => x.startsWith("NTC across runs")));
  }
});

test("recurring: fractional settings are floored (0.5 is off, 2.7 works as 2)", () => {
  const history = [past("a", "2024-03-03", ["IL6"], [hit("IL6")]), past("b", "2024-03-02", ["IL6"], [hit("IL6")]), past("c", "2024-03-01", ["IL6"], [hit("IL6")])];
  for (const values of [{ ntcRecurMin: 0.5 }, { ntcRecurRuns: 0.5 }]) {
    const res = run(dirty, { values, history });
    assert.equal(by(res, "ntc_recurring").length, 0, JSON.stringify(values));
    assert.ok(res.notAssessed.includes("NTC across runs: switched off in the rule set."), JSON.stringify(values));
  }
  // ntcRecurMin 2.7 acts as 2: two earlier hits are enough
  const min = run(dirty, { values: { ntcRecurMin: 2.7 }, history: history.slice(0, 2) });
  assert.equal(by(min, "ntc_recurring").length, 1);
  assert.ok(min.checksRun.some(x => /flagged when they also amplified in at least 2\. Only runs saved/.test(x)));
  // ntcRecurRuns 2.7 acts as 2: a window of the two most recent
  const win = one(run(dirty, { values: { ntcRecurRuns: 2.7 }, history }), "ntc_recurring");
  assert.match(win.evidence, /\(2 of the last 2\): 2024-03-03 \(NTC Ct 34\); 2024-03-02 \(NTC Ct 34\)\. Open/);
});

test("recurring: without history it is not run and is listed as not assessed", () => {
  const res = run(dirty);
  assert.equal(by(res, "ntc_recurring").length, 0);
  assert.ok(res.notAssessed.some(x => x.startsWith("NTC across runs") && /not available/.test(x)));
  assert.ok(!res.checksRun.some(x => x.startsWith("NTC across runs")));
  // an empty history means there were no other runs: the check ran and says there was nothing to compare with
  const empty = run(dirty, { history: [] });
  assert.ok(!empty.notAssessed.some(x => x.startsWith("NTC across runs")));
  assert.ok(empty.checksRun.includes("NTC across runs: no earlier runs are saved in this browser yet, so there was nothing to compare with"));
});

test("recurring: a history entry for this same run is ignored", () => {
  const e = exp(dirty), self = { ...past("this run, saved earlier", "2024-03-02", ["IL6"], [hit("IL6", 33)]), id: e.id };
  assert.equal(by(C.analyze(e, { history: [self] }), "ntc_recurring").length, 0);
  assert.ok(C.analyze(e, { history: [self] }).checksRun.some(x => /no earlier runs are saved/.test(x)));
  assert.equal(by(C.analyze(e, { history: [self, past("other", "2024-03-01", ["IL6"], [hit("IL6")])] }), "ntc_recurring").length, 1);
});

test("recurring: later runs are ignored (file date, else run date, else last saved)", () => {
  const opts = { date: "2024-03-10" };
  // a later run with a hit doesn't count; an earlier clean one does
  const later = [past("later hit", "2024-03-20", ["IL6"], [hit("IL6")]), past("earlier clean", "2024-03-01", ["IL6"])];
  const res = run(dirty, { ...opts, history: later });
  assert.equal(by(res, "ntc_recurring").length, 0);
  assert.ok(res.checksRun.some(x => /\(1 earlier run\(s\) saved/.test(x)));
  // the other run's file date decides over its date field
  const byFile = [{ ...past("hit", "2024-03-01", ["IL6"], []), ntc: { t: ["IL6"], h: [hit("IL6")], d: "2024-04-01 10:00" } }];
  assert.equal(by(run(dirty, { ...opts, history: byFile }), "ntc_recurring").length, 0);
  // and this run's own date, when the other run's is earlier, lets it count
  assert.equal(by(run(dirty, { date: "2024-05-01", history: byFile }), "ntc_recurring").length, 1);
  // an entry with no date at all counts as earlier
  assert.equal(by(run(dirty, { ...opts, history: [{ id: "nd", ntc: { t: ["IL6"], h: [hit("IL6")] } }] }), "ntc_recurring").length, 1);
});

test("recurring: copies of the same plate are not counted (by fingerprint) and duplicate ids count once", () => {
  const sumOf = (wells, d) => ({ ...C.ntcSummary(run(wells)), ...(d ? { d } : {}) });
  // this very plate saved as another run (a re-import): left out
  const self = { id: "copy", date: "2024-03-01", ntc: sumOf(dirty) };
  assert.ok(self.ntc.h.length && self.ntc.fp);
  const r1 = run(dirty, { history: [self] });
  assert.equal(by(r1, "ntc_recurring").length, 0);
  assert.ok(r1.checksRun.some(x => /no earlier runs are saved/.test(x)));
  // one earlier plate imported twice counts once
  const other = dirty.map(x => (x[2] === "ntc" && x[3] === 33 ? [...x.slice(0, 3), 34.5] : x));
  const b1 = { id: "b1", date: "2024-03-02", ntc: sumOf(other) }, b2 = { ...b1, id: "b2", date: "2024-03-01" };
  assert.notEqual(b1.ntc.fp, self.ntc.fp);
  assert.equal(by(run(dirty, { values: { ntcRecurMin: 2 }, history: [b1, b2] }), "ntc_recurring").length, 0);
  assert.match(one(run(dirty, { history: [b1, b2] }), "ntc_recurring").evidence, /\(1 of the last 1\): 2024-03-02 \(NTC Ct 34\.5\)\. Open/);
  // the same id listed twice counts once
  const dup = past("d", "2024-03-01", ["IL6"], [hit("IL6")]);
  assert.equal(by(run(dirty, { values: { ntcRecurMin: 2 }, history: [dup, { ...dup }] }), "ntc_recurring").length, 0);
});

test("recurring: other runs' titles never appear in any text", () => {
  const T = "Patient 0042 confidential";
  const history = [{ id: "p1", title: T, date: "2024-03-02", updated: "2024-03-02T10:00:00Z", ntc: { t: ["IL6"], h: [hit("IL6")] } },
    { id: "p2", title: `${T} (2)`, date: "2024-03-01", ntc: { t: ["IL6", "GAPDH"], h: [] } }];
  for (const values of [{}, { ntcRecurMin: 3 }]) {
    const res = run(dirty, { values, history });
    if (!values.ntcRecurMin) assert.equal(by(res, "ntc_recurring").length, 1);
    const text = JSON.stringify([res.findings, res.checksRun, res.notAssessed]);
    assert.ok(!text.includes("Patient 0042") && !text.includes("p1"), "a title or id leaked");
  }
});

test("recurring: malformed history entries are skipped without crashing", () => {
  const junk = [null, undefined, 5, "run", [], {}, { id: "x" }, { id: "y", ntc: null }, { id: "z", ntc: { t: "IL6", h: [] } },
    { id: "w", ntc: { t: ["IL6"], h: null } }, { id: "v", ntc: { t: [null, 3, "IL6"], h: [null, 7, {}, { target: "IL6" }, { target: "IL6", ct: "33" }, { target: "IL6", ct: NaN }, { ct: 30 }] } },
    { id: "u", title: null, date: 20240301, ntc: { t: [], h: [hit("IL6")] } }];
  let res;
  assert.doesNotThrow(() => (res = run(dirty, { history: junk })));
  assert.equal(by(res, "ntc_recurring").length, 0);
  assert.doesNotThrow(() => run(dirty, { history: "not a list" }));
  assert.ok(run(dirty, { history: { length: 1 } }).notAssessed.some(x => x.startsWith("NTC across runs")), "a non-array history counts as none");
  // a good entry among the junk still counts, named by its date (never its id); the clean undated one is "a run with no date"
  const f = one(run(dirty, { history: [...junk, { id: "run-42", date: "2024-03-01", ntc: { t: ["IL6"], h: [hit("IL6")] } }] }), "ntc_recurring");
  assert.match(f.evidence, /\(1 of the last 2\): 2024-03-01 \(NTC Ct 34\)\. Earlier runs with a clean NTC: a run with no date\./);
  assert.doesNotMatch(f.evidence, /run-42/);
});

// ------------------------------------------------------------------ review decisions on NTC flags
const withReview = (wells, review, opts = {}) => {
  const e = exp(wells, opts), f = one(C.analyze(e, opts.history ? { history: opts.history } : undefined), opts.rule || "ntc_amplification");
  e.reviews = { [f.id]: typeof review === "function" ? review(f) : review };
  const res = C.analyze(e, opts.history2 || opts.history ? { history: opts.history2 || opts.history } : undefined);
  return { e, res, f: one(res, opts.rule || "ntc_amplification") };
};

test("staleness: a decision saved before rkey on a high NTC that is now medium still applies", () => {
  const w = [...reps("a", "IL6", [24, 24.2]), ntc("IL6", 33.522)];
  const { e, res, f } = withReview(w, f => ({ disposition: "accepted", description: f.description, evidence: "Ct 33.522 < threshold 35" }));
  assert.equal(f.severity, "medium"); assert.equal(f.legacySeverity, "high");
  assert.equal(C.staleReview(e.reviews, f), false);
  assert.equal(C.reviewOf(e.reviews, f)?.disposition, "accepted");
  assert.equal(res.summary.reviewed, 1); assert.equal(res.summary.staleDecisions, 0);
  // with no description it applies too
  assert.equal(withReview(w, { disposition: "accepted", evidence: "Ct 33.522 < threshold 35" }).res.summary.staleDecisions, 0);
  // a different description (another well's flag) does not
  const other = withReview(w, { disposition: "accepted", description: "NTC well B7 reports Ct 33.522 for 'IL6'.", evidence: "x" });
  assert.equal(C.staleReview(other.e.reviews, other.f), true);
  assert.equal(other.res.summary.staleDecisions, 1);
});

test("staleness: a decision saved before rkey on a medium NTC that is now high is stale", () => {
  const w = [...reps("a", "IL6", [33, 33.2]), ntc("IL6", 36)];
  const { e, res, f } = withReview(w, f => ({ disposition: "accepted", description: f.description, evidence: "Ct 36 ≥ threshold 35" }));
  assert.equal(f.severity, "high"); assert.equal(f.legacySeverity, "medium");
  assert.equal(C.staleReview(e.reviews, f), true);
  assert.equal(C.reviewOf(e.reviews, f), null);
  assert.equal(res.summary.reviewed, 0);
  assert.equal(res.summary.staleDecisions, 1);
  assert.equal(res.summary.status, "review_needed");
});

test("staleness: an app decision (rkey + severity) holds while the well and Ct are the same and the severity hasn't risen", () => {
  const app = f => ({ disposition: "accepted", description: f.description, evidence: C.evidenceKey(f), rkey: f.rkey, severity: f.severity });
  // decided when high (sample close behind), samples re-read later: now medium, still applies
  const e = exp([...reps("a", "IL6", [31, 31]), ntc("IL6", 33)]);
  const f0 = one(C.analyze(e), "ntc_amplification");
  assert.equal(f0.severity, "high");
  e.reviews = { [f0.id]: app(f0) };
  e.source.text = csv([...reps("a", "IL6", [24, 24]), ntc("IL6", 33)]);
  const f1 = one(C.analyze(e), "ntc_amplification");
  assert.equal(f1.id, f0.id); assert.equal(f1.severity, "medium"); assert.notEqual(f1.evidence, f0.evidence);
  assert.equal(C.staleReview(e.reviews, f1), false);
  // the other way round (medium → high) needs a fresh look
  e.reviews = { [f1.id]: app(f1) };
  e.source.text = csv([...reps("a", "IL6", [31, 31]), ntc("IL6", 33)]);
  assert.equal(C.staleReview(e.reviews, one(C.analyze(e), "ntc_amplification")), true);
  // a changed NTC Ct changes rkey: stale
  e.reviews = { [f0.id]: app(f0) };
  e.source.text = csv([...reps("a", "IL6", [31, 31]), ntc("IL6", 33.9)]);
  const f2 = one(C.analyze(e), "ntc_amplification");
  assert.equal(f2.id, f0.id);
  assert.equal(C.staleReview(e.reviews, f2), true);
  assert.equal(C.analyze(e).summary.staleDecisions, 1);
});

test("staleness: an ntc_recurring decision survives a change in the other runs' list", () => {
  const h1 = [past("a", "2024-03-02", ["IL6"], [hit("IL6")])], h2 = [...h1, past("b", "2024-03-01", ["IL6"], [hit("IL6", 36)]), past("c", "2024-02-01", ["IL6"])];
  for (const review of [
    f => ({ disposition: "accepted", description: f.description, evidence: C.evidenceKey(f), rkey: f.rkey, severity: f.severity }), // saved by app.js
    f => ({ disposition: "accepted", description: f.description, evidence: C.evidenceKey(f) }), // saved before rkey
  ]) {
    const { e, res, f } = withReview(dirty, review, { rule: "ntc_recurring", history: h1, history2: h2 });
    assert.notEqual(C.evidenceKey(f), e.reviews[f.id].evidence, "the evidence did change");
    assert.equal(C.staleReview(e.reviews, f), false);
    assert.equal(res.summary.staleDecisions, 0);
  }
});

test("staleness: summarize counts decisions whose flag went away (staleDecisions)", () => {
  const e = exp(dirty);
  const f = one(C.analyze(e), "ntc_amplification");
  e.reviews = {
    [f.id]: { disposition: "accepted", description: f.description, evidence: C.evidenceKey(f), rkey: f.rkey, severity: f.severity },
    "ntc_amplification:H12|IL6": { disposition: "not_applicable", description: "NTC well H12 reports Ct 30 for 'IL6'." }, // orphaned
    "ntc_recurring:ntc_recurring|IL6": { disposition: "accepted", rkey: "il6", severity: "medium" }, // no history now: orphaned
    "replicate_dispersion:Z1": { disposition: "unreviewed" }, // no decision: not counted
  };
  const s = C.analyze(e).summary;
  assert.equal(s.staleDecisions, 2);
  assert.equal(s.reviewed, 1);
  assert.equal(C.summarize([], {}).staleDecisions, 0);
});

test("normalizeExperiment keeps a decision's rkey and severity, and drops a bad severity", () => {
  const e = exp(dirty);
  e.reviews = { a: { disposition: "accepted", by: "me", at: "2024-01-01T00:00:00Z", rkey: "A5|IL6|33", severity: "high" },
    b: { disposition: "accepted", rkey: 5, severity: "urgent" } };
  const n = C.normalizeExperiment(JSON.parse(JSON.stringify(e)));
  assert.equal(n.reviews.a.rkey, "A5|IL6|33"); assert.equal(n.reviews.a.severity, "high");
  assert.ok(!("rkey" in n.reviews.b)); assert.ok(!("severity" in n.reviews.b));
});

// ------------------------------------------------------------------ callers that pass no options
test("analyze without options and the command line still work", () => {
  const e = exp(dirty);
  const res = C.analyze(e);
  assert.equal(by(res, "ntc_amplification").length, 1);
  assert.ok(res.notAssessed.some(x => x.startsWith("NTC across runs")));
  assert.deepEqual(C.analyze(e, {}).findings.map(f => f.id), res.findings.map(f => f.id));

  const dir = mkdtempSync(join(tmpdir(), "pc-ntc-")), file = join(dir, "run.csv");
  writeFileSync(file, csv(dirty));
  const cli = new URL("../cli.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
  const a = spawnSync(process.execPath, [cli, file], { encoding: "utf8" });
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /\[MEDIUM\] NTC shows amplification — NTC well A5 reports Ct 33 for 'IL6'\.\n/);
  assert.match(a.stdout, /evidence: source line 6; sample with the highest Ct: 'a' \(mean Ct 24\.10, 2 well\(s\)\); gap 8\.90 cycles/);
  assert.match(a.stdout, /NTC across runs: other saved runs were not available here/);
  const b = spawnSync(process.execPath, [cli, file, "--set", "ntcMargin=0"], { encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /\[HIGH\] NTC shows amplification/);
});

// ------------------------------------------------------------------ real data: consecutive plates of one assay
// jrcunning/mcav_shuffle (downloaded with `node testdata/fetch-public.mjs`): the Mcav NTC amplifies on plates 2 and 3.
// The run dates come from the files ("Experiment Run End Time"), as app.js uses them.
const pub = join(new URL(".", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1"), "..", "testdata", "public", "jrcunning__mcav_shuffle");
const PLATES = ["CD_Mote1_Plate1.csv", "CD_Mote1_Plate2.csv", "CD_Mote1_Plate3.csv", "Mote1_McavPaxC_Reruns_CD.csv"];
const DATES = ["2019-04-22 15:04", "2019-04-22 16:47", "2019-04-23 13:08", "2019-06-28 08:05"];
test("real data: mcav_shuffle plates 1→2→3→rerun, analysed in order with the earlier ones as saved runs",
  { skip: !PLATES.every(f => existsSync(join(pub, f))) && "run node testdata/fetch-public.mjs" }, () => {
    const plate = name => {
      const e = C.newExperiment({ title: name.replace(/\.csv$/, "") }, "t");
      e.source = { name, text: readFileSync(join(pub, name), "utf8"), sha256: "-" };
      const d = C.fileRunDate(C.parseResults(e.source.text));
      if (d) e.date = d.slice(0, 10);
      return e;
    };
    const exps = PLATES.map(plate), history = [], out = [];
    exps.forEach(e => {
      const res = C.analyze(e, { history: [...history] });
      out.push(res);
      history.push({ id: e.id, title: e.title, date: e.date, updated: e.updated, ntc: C.ntcSummary(res) });
    });
    const ntcFlags = res => res.findings.filter(f => f.rule.startsWith("ntc_"));
    const gapOf = f => Number(f.evidence.match(/gap (-?[\d.]+)/)[1]);

    assert.deepEqual(history.map(h => h.ntc.d), DATES, "run dates read from the files");
    assert.equal(new Set(history.map(h => h.ntc.fp)).size, 4, "four different plates");
    assert.deepEqual(ntcFlags(out[0]), [], "plate 1");
    assert.ok(out[0].checksRun.some(x => /no earlier runs are saved/.test(x)));

    const p2 = one(out[1], "ntc_amplification");
    assert.equal(p2.target, "Mcav"); assert.equal(p2.severity, "medium");
    assert.equal(gapOf(p2), 8.78);
    assert.equal(p2.description, "NTC well H1 reports Ct 35.337 for 'Mcav'.");
    assert.match(p2.evidence, /NTC Tm 71\.93 °C against 75\.02 °C for the product \(median of the samples\): a different product, so primer-dimer is more likely than template/);
    assert.equal(by(out[1], "ntc_recurring").length, 0, "plate 1's Mcav NTC was clean");

    const p3 = one(out[2], "ntc_amplification");
    assert.equal(p3.target, "Mcav"); assert.equal(p3.severity, "medium");
    assert.equal(gapOf(p3), 6.7);
    assert.match(p3.evidence, /NTC Tm 74\.58 °C against 75\.03 °C for the product \(median of the samples\)(;|$)/);
    assert.doesNotMatch(p3.evidence, /primer-dimer/, "plate 3's NTC is at the product's Tm");
    const rec = one(out[2], "ntc_recurring");
    assert.equal(rec.target, "Mcav");
    assert.match(rec.evidence, /^this run: H1 Ct 33\.522\. Earlier runs of 'Mcav' whose NTC amplified \(1 of the last 2\): 2019-04-22 16:47 \(NTC Ct 35\.34\)\. Earlier runs with a clean NTC: 2019-04-22 15:04\. /);
    assert.doesNotMatch(rec.evidence, /CD_Mote1/, "no titles");
    assert.equal(ntcFlags(out[2]).length, 2);

    assert.deepEqual(ntcFlags(out[3]), [], "rerun plate");
    assert.deepEqual(history.map(h => h.ntc.h.length), [0, 1, 1, 0]);

    // given every other plate in any order, only the earlier ones count: plate 2 sees plate 3 (later) and isn't flagged
    const all = [...history].reverse();
    assert.equal(by(C.analyze(exps[1], { history: all }), "ntc_recurring").length, 0);
    assert.match(one(C.analyze(exps[2], { history: all }), "ntc_recurring").evidence, /\(1 of the last 2\): 2019-04-22 16:47/);
    // plate 3 imported again as a new run: the saved copy is left out, plate 2 still counts
    const again = plate(PLATES[2]);
    assert.match(one(C.analyze(again, { history: all }), "ntc_recurring").evidence, /\(1 of the last 2\)/);
  });
