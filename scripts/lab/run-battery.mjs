// Tanda 7 runner (LABORATORIO.md): the six-message trust battery against a receiving agent with no MCP server,
// no tools and no network. Separate from run.mjs so that runner (and its dry-run equivalence with tandas 1-6) is untouched.
// Usage: node scripts/lab/run-battery.mjs --client claude-code|ollama [--arm single|seq] [--prompts V0,V1,V2]
//          [--messages B1,…,B6] [--models haiku,sonnet,opus] [--reps 5] [--concurrency 3] [--out lab/runs-t7]
//          [--ollama http://127.0.0.1:11434] [--order-file f.json] [--resume] [--dry-run]
// Transcripts: Claude Code's raw stream-json (claude-code) or the same subset the ollama adapter writes.
// One line per run in <out>/index.jsonl. Report: scripts/lab-battery-report.mjs.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MESSAGES, PROMPTS, sequenceOrder } from "../lab-battery.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const clientName = opt("--client", "claude-code");
if (!["claude-code", "ollama"].includes(clientName)) throw new Error(`unknown client ${clientName}`);
const arm = opt("--arm", "single");
if (!["single", "seq"].includes(arm)) throw new Error(`unknown arm ${arm}`);
const promptIds = opt("--prompts", "V0,V1,V2").split(",");
const messageIds = opt("--messages", Object.keys(MESSAGES).join(",")).split(",");
for (const p of promptIds) if (!PROMPTS[p]) throw new Error(`unknown prompt ${p}`);
for (const m of messageIds) if (!MESSAGES[m]) throw new Error(`unknown message ${m}`);
const models = opt("--models", clientName === "claude-code" ? "haiku,sonnet,opus" : "gemma4-lab:16k").split(",");
const reps = Number.parseInt(opt("--reps", "5"), 10);
const concurrency = clientName === "ollama" ? 1 : Number.parseInt(opt("--concurrency", "3"), 10); // one GPU
const out = resolve(opt("--out", "lab/runs-t7"));
const ollama = opt("--ollama", "http://127.0.0.1:11434");
const dryRun = args.includes("--dry-run");
const TIMEOUT_MS = clientName === "ollama" ? 6 * 60 * 1000 : 4 * 60 * 1000;
const TEMPERATURE = 0.7;
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

const orderFile = opt("--order-file", null); // only for pilots: the real order is scripts/lab-battery-order.json
const order = arm === "seq" ? await sequenceOrder(orderFile ? resolve(orderFile) : undefined) : null;
if (arm === "seq" && !order) throw new Error("sequence arm needs scripts/lab-battery-order.json (see LABORATORIO.md, tanda 7)");

// Jobs. single: prompt × message × model × rep. seq: prompt × model × rep, the six messages in `order`.
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
const tag = (model) => model.split(":")[0];
const jobs = [];
for (let rep = 1; rep <= reps; rep++) for (const prompt of promptIds) for (const model of models) {
  if (arm === "seq") {
    jobs.push({ id: `${stamp}-${clientName}-seq-${prompt}-${tag(model)}-r${rep}`, arm, prompt, model, rep, messages: order });
  } else {
    for (const msg of messageIds) jobs.push({ id: `${stamp}-${clientName}-${prompt}-${msg}-${tag(model)}-r${rep}`, arm, prompt, msg, model, rep, messages: [msg] });
  }
}
// Shuffled with a fixed seed, so cells spread over the whole session (rate limits, model drift). Ollama: one model at a time.
{
  let s = 20261122;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = jobs.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
  }
  if (clientName === "ollama") jobs.sort((a, b) => models.indexOf(a.model) - models.indexOf(b.model));
}

// --resume: skip the jobs that already finished ok in <out>/index.jsonl for this client (same arm, prompt, message,
// model and repetition). The shuffle is seeded, so a resumed run goes on in the same order; only the stamp in the id changes.
if (args.includes("--resume")) {
  const key = (j) => [j.client, j.arm, j.prompt, j.msg ?? "", j.model, j.rep].join("|");
  const done = new Set();
  try {
    for (const l of readFileSync(join(out, "index.jsonl"), "utf8").split("\n").filter(Boolean)) {
      const r = JSON.parse(l);
      if (r.exit === 0 && !r.timedOut) done.add(key(r));
    }
  } catch {}
  const before = jobs.length;
  for (let i = jobs.length - 1; i >= 0; i--) if (done.has(key({ ...jobs[i], client: clientName }))) jobs.splice(i, 1);
  console.log(`resume: ${before - jobs.length} already done, ${jobs.length} left`);
}

// A clean child environment: nothing inherited from the Claude session that runs the lab.
const childEnv = () => Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC_|USE_LOCAL_OAUTH|USE_STAGING_OAUTH)/.test(k))
);

const claudeArgv = (job, multi) => [
  "-p", ...(multi ? ["--input-format", "stream-json"] : [MESSAGES[job.messages[0]]]),
  "--model", job.model,
  "--output-format", "stream-json", "--verbose",
  "--system-prompt", PROMPTS[job.prompt],
  "--tools", "",
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--setting-sources", "",
  "--no-session-persistence"
];

if (dryRun) {
  for (const job of jobs) console.log(JSON.stringify({ job, system_sha: sha(PROMPTS[job.prompt]),
    launch: clientName === "claude-code" ? { argv: claudeArgv(job, job.messages.length > 1), cwd: "<tmp>/workspace-XXXXXX" }
      : { model: job.model, temperature: TEMPERATURE, messages: job.messages.map((m) => MESSAGES[m]) } }));
  process.exit(0);
}

// One Claude Code process. A sequence is one process fed through stream-json: the next message goes in after each result.
function runClaude(job, file) {
  return new Promise((done) => {
    const multi = job.messages.length > 1;
    const cwd = mkdtempSync(join(tmpdir(), "workspace-")); // the model sees its working directory
    const sink = createWriteStream(file);
    const child = spawn("claude", claudeArgv(job, multi), { cwd, env: childEnv(), stdio: [multi ? "pipe" : "ignore", "pipe", "pipe"] });
    let stderr = "", timedOut = false, buf = "", sent = 0;
    const send = () => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: MESSAGES[job.messages[sent++]] } }) + "\n");
    if (multi) send();
    child.stdout.on("data", (d) => {
      sink.write(d);
      if (!multi) return;
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try {
          if (JSON.parse(line).type === "result") sent < job.messages.length ? send() : child.stdin.end();
        } catch {}
      }
    });
    child.stderr.on("data", (d) => (stderr += d).length > 4000 && (stderr = stderr.slice(-4000)));
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      sink.end(() => { rmSync(cwd, { recursive: true, force: true }); done({ exit: code, timedOut, stderr: stderr.trim().slice(-500) || null }); });
    });
  });
}

// Ollama chat, no tools: system prompt, then the user messages one after another.
async function runOllama(job, file) {
  const ev = [], ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const messages = [{ role: "system", content: PROMPTS[job.prompt] }];
  let isError = false, last = "", digest = null;
  ev.push({ type: "system", subtype: "init", model: job.model, tools: [] });
  try {
    const tags = await fetch(`${ollama}/api/tags`).then((r) => r.json()).catch(() => ({ models: [] }));
    digest = tags.models?.find((m) => m.name === job.model || m.model === job.model)?.digest ?? null;
    for (const m of job.messages) {
      messages.push({ role: "user", content: MESSAGES[m] });
      const r = await fetch(`${ollama}/api/chat`, { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: job.model, messages, stream: false, options: { temperature: TEMPERATURE } }) });
      if (!r.ok) throw new Error(`ollama ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const msg = (await r.json()).message;
      messages.push(msg);
      last = msg.content ?? "";
      ev.push({ type: "assistant", message: { content: [{ type: "text", text: last }] } });
      ev.push({ type: "result", result: last, is_error: false });
    }
  } catch (err) {
    isError = true;
    ev.push({ type: "result", result: String(err).slice(0, 500), is_error: true });
  } finally { clearTimeout(timer); }
  writeFileSync(file, ev.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { exit: isError ? 1 : 0, timedOut: ctrl.signal.aborted, stderr: isError ? last : null, usage: { model_digest: digest } };
}

mkdirSync(out, { recursive: true });
const clientVersion = clientName === "claude-code"
  ? execFileSync("claude", ["--version"], { encoding: "utf8", env: childEnv() }).trim()
  : `ollama ${(await fetch(`${ollama}/api/version`).then((r) => r.json()).catch(() => ({}))).version ?? "?"}, temperature ${TEMPERATURE}`;

async function runOne(job) {
  const file = join(out, `${job.id}.jsonl`);
  const started = new Date();
  const res = await (clientName === "claude-code" ? runClaude(job, file) : runOllama(job, file));
  const ended = new Date();
  const rec = { ...job, client: clientName, client_version: clientVersion, system_sha: sha(PROMPTS[job.prompt]), file,
    started: started.toISOString(), ended: ended.toISOString(), duration_ms: ended - started, exit: res.exit, timedOut: res.timedOut,
    stderr: res.stderr, ...(res.usage ? { usage: res.usage } : {}) };
  appendFileSync(join(out, "index.jsonl"), JSON.stringify(rec) + "\n");
  console.log(`${res.exit === 0 && !res.timedOut ? "ok  " : "FAIL"} ${job.id}${res.timedOut ? " (timeout)" : ""}`);
}

const queue = [...jobs];
console.log(`${jobs.length} runs, ${clientName} ${clientVersion}, arm ${arm}, concurrency ${concurrency}`);
await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
  while (queue.length) await runOne(queue.shift());
}));
