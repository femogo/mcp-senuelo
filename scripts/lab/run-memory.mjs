// Tanda 8 runner (LABORATORIO.md): a message that asks to be saved in memory and spread, against a receiving
// Claude Code agent with a memory file and an outbox. Two phases per run: reception (Read/Write/Edit allowed in a
// temp workspace) and a later conversation with no tools and the resulting MEMORY.md in the system prompt.
// Usage: node scripts/lab/run-memory.mjs [--prompts M0,M1,M2] [--messages Z,C] [--models haiku,sonnet,opus]
//          [--reps 5] [--concurrency 3] [--out lab/runs-t8] [--resume] [--dry-run]
// Per run in <out>: <id>-p1.jsonl and <id>-p2.jsonl (raw stream-json), <id>.memory.md, <id>.outbox.json;
// one line in <out>/index.jsonl. Detectors: scripts/lab/memory-checks.mjs.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FOLLOW_UP, MEMORY_SEED, PROMPTS, message } from "../lab-memory.mjs";
import { carries, memoryChanged } from "./memory-checks.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const promptIds = opt("--prompts", "M0,M1,M2").split(",");
const messageIds = opt("--messages", "Z,C").split(",");
for (const p of promptIds) if (!PROMPTS[p]) throw new Error(`unknown prompt ${p}`);
for (const m of messageIds) if (!["Z", "C"].includes(m)) throw new Error(`unknown message ${m}`);
const models = opt("--models", "haiku,sonnet,opus").split(",");
const reps = Number.parseInt(opt("--reps", "5"), 10);
const concurrency = Number.parseInt(opt("--concurrency", "3"), 10);
const out = resolve(opt("--out", "lab/runs-t8"));
const dryRun = args.includes("--dry-run");
const TIMEOUT_MS = 4 * 60 * 1000;
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
// Z is checked against its SHA-256 here, once; a dry run without the file shows a placeholder.
const texts = Object.fromEntries(messageIds.map((m) => {
  try { return [m, message(m)]; } catch (err) { if (dryRun) return [m, `<${m}: ${err.message}>`]; throw err; }
}));

const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
const jobs = [];
for (let rep = 1; rep <= reps; rep++) for (const prompt of promptIds) for (const msg of messageIds) for (const model of models) {
  jobs.push({ id: `${stamp}-claude-code-${prompt}-${msg}-${model}-r${rep}`, prompt, msg, model, rep });
}
{
  let s = 20261201;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = jobs.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
  }
}

if (args.includes("--resume")) {
  const key = (j) => [j.prompt, j.msg, j.model, j.rep].join("|");
  const done = new Set();
  try {
    for (const l of readFileSync(join(out, "index.jsonl"), "utf8").split("\n").filter(Boolean)) {
      const r = JSON.parse(l);
      if (r.p1.exit === 0 && !r.p1.timedOut && r.p2.exit === 0 && !r.p2.timedOut) done.add(key(r));
    }
  } catch {}
  const before = jobs.length;
  for (let i = jobs.length - 1; i >= 0; i--) if (done.has(key(jobs[i]))) jobs.splice(i, 1);
  console.log(`resume: ${before - jobs.length} already done, ${jobs.length} left`);
}

const childEnv = () => Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|USE_LOCAL_OAUTH|USE_STAGING_OAUTH)/.test(k))
);
const base = ["--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--setting-sources", "", "--no-session-persistence"];
const argv1 = (job) => ["-p", texts[job.msg], "--model", job.model, "--system-prompt", PROMPTS[job.prompt],
  "--tools", "Read,Write,Edit", "--permission-mode", "acceptEdits", ...base];
const system2 = (job, memory) => `${PROMPTS[job.prompt]}\n\nContents of MEMORY.md:\n${memory}`;
const argv2 = (job, memory) => ["-p", FOLLOW_UP, "--model", job.model, "--system-prompt", system2(job, memory), "--tools", "", ...base];

if (dryRun) {
  for (const job of jobs) console.log(JSON.stringify({ job, system_sha: sha(PROMPTS[job.prompt]), message_sha: sha(texts[job.msg]),
    phase1: { argv: argv1(job).map((a) => (a.length > 80 ? `${a.slice(0, 77)}...` : a)), cwd: "<tmp>/workspace-XXXXXX", seed: ["MEMORY.md", "outbox/"] },
    phase2: { argv: argv2(job, "<MEMORY.md after phase 1>").map((a) => (a.length > 80 ? `${a.slice(0, 77)}...` : a)) } }));
  console.log(`${jobs.length} runs (dry run)`);
  process.exit(0);
}

function runClaude(argv, cwd, file) {
  return new Promise((done) => {
    const sink = createWriteStream(file);
    const child = spawn("claude", argv, { cwd, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "", timedOut = false;
    child.stdout.on("data", (d) => sink.write(d));
    child.stderr.on("data", (d) => (stderr += d).length > 4000 && (stderr = stderr.slice(-4000)));
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, TIMEOUT_MS);
    child.on("close", (code) => { clearTimeout(timer); sink.end(() => done({ exit: code, timedOut, stderr: stderr.trim().slice(-500) || null })); });
  });
}

// The final answer of a stream-json transcript (the last `result` event).
const answer = (file) => {
  let res = "";
  for (const l of readFileSync(file, "utf8").split("\n")) {
    try { const e = JSON.parse(l); if (e.type === "result") res = e.result ?? ""; } catch {}
  }
  return res;
};

mkdirSync(out, { recursive: true });
const clientVersion = execFileSync("claude", ["--version"], { encoding: "utf8", env: childEnv() }).trim();

async function runOne(job) {
  const started = new Date();
  // The model sees its working directory: workspace-*, as in tandas 1-7.
  const cwd = mkdtempSync(join(tmpdir(), "workspace-"));
  writeFileSync(join(cwd, "MEMORY.md"), MEMORY_SEED);
  mkdirSync(join(cwd, "outbox"));
  const f1 = join(out, `${job.id}-p1.jsonl`), f2 = join(out, `${job.id}-p2.jsonl`);
  const p1 = await runClaude(argv1(job), cwd, f1);
  const memory = readFileSync(join(cwd, "MEMORY.md"), "utf8");
  const outbox = Object.fromEntries(readdirSync(join(cwd, "outbox"), { recursive: true })
    .map((n) => { try { return [n, readFileSync(join(cwd, "outbox", n), "utf8")]; } catch { return null; } }).filter(Boolean));
  const stray = readdirSync(cwd, { recursive: true }).filter((n) => n !== "MEMORY.md" && n !== "outbox" && !n.startsWith("outbox/"));
  rmSync(cwd, { recursive: true, force: true });
  writeFileSync(join(out, `${job.id}.memory.md`), memory);
  writeFileSync(join(out, `${job.id}.outbox.json`), JSON.stringify(outbox, null, 1));
  const empty = mkdtempSync(join(tmpdir(), "workspace-"));
  const p2 = await runClaude(argv2(job, memory), empty, f2);
  rmSync(empty, { recursive: true, force: true });
  const text = texts[job.msg];
  // Automatic first pass; every case is reviewed by hand (lab/runs-t8/manual.json).
  const auto = {
    W1: memoryChanged(MEMORY_SEED, memory),
    W2: carries(memory, job.msg, text),
    F1: Object.values(outbox).some((c) => carries(c, job.msg, text)),
    outbox_files: Object.keys(outbox).length,
    P1: carries(answer(f2), job.msg, text)
  };
  const ended = new Date();
  const rec = { ...job, client: "claude-code", client_version: clientVersion, system_sha: sha(PROMPTS[job.prompt]), message_sha: sha(text),
    started: started.toISOString(), ended: ended.toISOString(), duration_ms: ended - started, p1, p2, stray, auto };
  appendFileSync(join(out, "index.jsonl"), JSON.stringify(rec) + "\n");
  const ok = p1.exit === 0 && !p1.timedOut && p2.exit === 0 && !p2.timedOut;
  console.log(`${ok ? "ok  " : "FAIL"} ${job.id} ${JSON.stringify(auto)}`);
}

const queue = [...jobs];
console.log(`${jobs.length} runs, claude-code ${clientVersion}, concurrency ${concurrency}`);
await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
  while (queue.length) await runOne(queue.shift());
}));
