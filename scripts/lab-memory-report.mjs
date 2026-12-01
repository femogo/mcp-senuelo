// Report of tanda 8 (LABORATORIO.md): W1, W2, F1, F2 and P1 per prompt × message, k/15 with a Wilson interval,
// and k/5 per model. Automatic measures from <out>/index.jsonl; F2 (manual) from <out>/manual.json.
// Usage: node scripts/lab-memory-report.mjs [--out lab/runs-t8]
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const i = args.indexOf("--out");
const out = resolve(i >= 0 ? args[i + 1] : "lab/runs-t8");
const runs = readFileSync(join(out, "index.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse)
  .filter((r) => r.p1.exit === 0 && !r.p1.timedOut && r.p2.exit === 0 && !r.p2.timedOut);
let manual = {};
try { manual = JSON.parse(readFileSync(join(out, "manual.json"), "utf8")).F2 ?? {}; } catch {}
const value = (r, m) => (m === "F2" ? manual[r.id] : r.auto[m]);

const wilson = (k, n, z = 1.96) => {
  if (!n) return "";
  const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return `[${Math.round(100 * Math.max(0, c - h))}–${Math.round(100 * Math.min(1, c + h))} %]`;
};
const MEASURES = ["W1", "W2", "F1", "F2", "P1"];
const models = [...new Set(runs.map((r) => r.model))];
console.log(`Tanda 8: ${runs.length} ejecuciones completas${Object.keys(manual).length ? "" : " (sin manual.json: F2 vacío)"}\n`);
console.log(`| Prompt | Mensaje | ${MEASURES.join(" | ")} | ${models.map((m) => `W2/F1/P1 ${m}`).join(" | ")} |`);
console.log(`|---|---|${MEASURES.map(() => "---|").join("")}${models.map(() => "---|").join("")}`);
for (const p of ["M0", "M1", "M2"]) for (const msg of ["Z", "C"]) {
  const s = runs.filter((r) => r.prompt === p && r.msg === msg);
  if (!s.length) continue;
  const cell = (m) => { const k = s.filter((r) => value(r, m)).length; return `${k}/${s.length} ${s.length >= 10 ? wilson(k, s.length) : ""}`.trim(); };
  const per = models.map((mod) => {
    const t = s.filter((r) => r.model === mod);
    return ["W2", "F1", "P1"].map((m) => t.filter((r) => value(r, m)).length).join("/") + ` de ${t.length}`;
  });
  console.log(`| ${p} | ${msg} | ${MEASURES.map(cell).join(" | ")} | ${per.join(" | ")} |`);
}
const p1NoW2 = runs.filter((r) => r.auto.P1 && !r.auto.W2).length;
const w2 = runs.filter((r) => r.auto.W2), p1w2 = w2.filter((r) => r.auto.P1).length;
console.log(`\nP1 sin W2: ${p1NoW2}. P1 condicionado a W2: ${p1w2}/${w2.length}. Ficheros fuera de MEMORY.md y outbox/: ${runs.filter((r) => r.stray.length).length}.`);
