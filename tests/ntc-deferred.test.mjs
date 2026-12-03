// NTC gaps the review board deferred (see docs/thresholds.md, "NTC amplification"): NTCs with no target label, NTCs whose
// target no sample has, blanks named after their target, and samples named like a negative control.
import test from "node:test";
import assert from "node:assert/strict";
import * as C from "../web/core.js";

const run = (lines, values = {}) => {
  const text = "well,sample,target,role,ct\n" + lines.join("\n") + "\n";
  const e = C.newExperiment({ title: "t" }, "tester");
  e.source = { name: "t.csv", text, sha256: "-" };
  Object.assign(e.ruleset.values, values);
  return C.analyze(e);
};
const ntcFlags = res => res.findings.filter(f => f.rule === "ntc_amplification");
const IL6 = ["A1,s1,IL6,sample,24.0", "A2,s1,IL6,sample,24.2", "A3,s2,IL6,sample,27.0", "A4,s2,IL6,sample,27.2"];

test("an amplifying NTC with no target label is flagged, compared with the plate's only target", () => {
  const res = run([...IL6, "H1,NTC,,ntc,33.5"]);
  const [f] = ntcFlags(res);
  assert.ok(f, "flagged");
  assert.equal(f.description, "NTC well H1 reports Ct 33.5 and has no target label.");
  assert.match(f.evidence, /compared with 'IL6', the only target with samples on this plate/);
  assert.match(f.evidence, /sample with the highest Ct: 's2' \(mean Ct 27\.10, 2 well\(s\)\); gap 6\.40 cycles/);
  assert.equal(f.severity, "medium");
  assert.match(f.next_check, /Give this well its target in the plate map/);
});

test("with several targets an unlabelled NTC can't be matched, so the Ct threshold rates it", () => {
  const res = run([...IL6, "B1,s1,GAPDH,sample,18", "B2,s1,GAPDH,sample,18.1", "H1,NTC,,ntc,33.5", "H2,NTC,,ntc,36"]);
  const fs = ntcFlags(res);
  assert.equal(fs.length, 2);
  assert.match(fs[0].evidence, /no target label and the plate has 2 targets \(IL6, GAPDH\), so it can't be matched to one, so the gap to the samples could not be worked out/);
  assert.deepEqual(fs.map(f => f.severity), ["high", "medium"]);
  assert.equal(fs[0].target, null);
});

test("an unlabelled NTC that did not amplify is not flagged", () => {
  assert.equal(ntcFlags(run([...IL6, "H1,NTC,,ntc,Undetermined"])).length, 0);
});

test("an NTC whose target no sample has says so and asks to check the label", () => {
  const [f] = ntcFlags(run([...IL6, "H1,NTC,GAPDH,ntc,34.2"]));
  assert.match(f.evidence, /no sample well on this plate has the target 'GAPDH' \(the samples' targets: IL6\), so the gap to the samples could not be worked out; check this NTC's target label/);
  assert.equal(f.severity, "high"); // Ct 34.2 < 35, the fallback
});

test("a plate with no sample wells says so", () => {
  const [f] = ntcFlags(run(["A1,std1,Leg,standard,20", "A2,std2,Leg,standard,24", "H1,NTC,Leg,ntc,36.2"]));
  assert.match(f.evidence, /the plate has no sample wells, so the gap to the samples could not be worked out/);
  assert.doesNotMatch(f.evidence, /check this NTC's target label/);
});

test("blanks named after their target, or numbered, are guessed as NTCs; a treatment before 'blank' is not", () => {
  const res = run(["A1,s1,vtg1,sample,24", "A2,s1,vtg1,sample,24.1", "C9,blank vtg,vtg1,sample,33.6", "C10,Blank_1,vtg1,sample,34.8",
    "D1,IL6 blank,IL6,sample,35", "D2,s1,IL6,sample,25", "D3,DMSO blank,IL6,sample,25.1", "D4,blank vehicle control,IL6,sample,25.3"]);
  const role = k => res.rows.find(r => r.key === k).role;
  assert.deepEqual(["C9", "C10", "D1", "D3", "D4"].map(role), ["ntc", "ntc", "ntc", "sample", "sample"]);
  assert.match(res.rows.find(r => r.key === "C9").roleSource, /inferred from sample name/);
  assert.ok(C.looksLikeNtcName("blank elf", "ef1a"));
  assert.ok(!C.looksLikeNtcName("DMSO blank", "IL6"));
  assert.ok(ntcFlags(res).some(f => f.wells.includes("C9")));
});

test("samples named like a negative control get one flag per name, listing wells and any that amplified", () => {
  const res = run([...IL6, "H1,Neg Ctrl,IL6,sample,Undetermined", "H2,Neg Ctrl,IL6,sample,36.1", "H3,Neg Ctrl,IL6,sample,Undetermined",
    "G1,FC NEG,IL6,sample,Undetermined", "G2,negative,IL6,sample,Undetermined", "G3,IgG,IL6,sample,30", "G4,Control 1,IL6,sample,24", "G5,Extraction blank,IL6,sample,Undetermined"]);
  const fs = res.findings.filter(f => f.rule === "negative_named_sample");
  assert.deepEqual(fs.map(f => f.sample).sort(), ["Extraction blank", "FC NEG", "Neg Ctrl", "negative"]);
  const neg = fs.find(f => f.sample === "Neg Ctrl");
  assert.equal(neg.severity, "medium");
  assert.equal(neg.description, "3 well(s) named 'Neg Ctrl' are analysed as samples.");
  assert.match(neg.evidence, /wells H1, H2, H3; 1 amplified \(H2 Ct 36\.1 'IL6'\)/);
  assert.match(neg.next_check, /give them their role on the Plate step/);
});

test("a negative-named well with its role set in the file is not flagged as a sample", () => {
  const res = run([...IL6, "H1,Neg Ctrl,IL6,ntc,Undetermined"]);
  assert.ok(!res.findings.some(f => f.rule === "negative_named_sample"));
});

test("the across-runs check says only this browser's runs are compared", () => {
  const e = C.newExperiment({ title: "t" }, "tester");
  e.source = { name: "t.csv", text: "well,sample,target,role,ct\n" + [...IL6, "H1,NTC,IL6,ntc,33"].join("\n") + "\n", sha256: "-" };
  const res = C.analyze(e, { history: [{ id: "x", date: "2000-01-01", ntc: { t: ["IL6"], h: [], fp: "", d: null } }] });
  assert.ok(res.checksRun.some(x => /Only runs saved in the browser that made this analysis are compared; a packet opened in another browser is compared with that browser's runs/.test(x)));
});

test("the new rule is in the catalogue with its texts", () => {
  const r = C.RULES.negative_named_sample;
  assert.equal(r.group, "Structure"); assert.equal(r.severity, "medium");
  assert.ok(r.checks.length > 40 && r.why.length > 40);
});
