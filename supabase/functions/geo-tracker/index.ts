// geo-tracker — weekly check of how AI search engines answer your questions.
//
// Modes (POST body `{ "mode": … }`, header `x-cron-secret`):
//   dispatch  open a run, fill the queue (questions × engines), read the index,
//             start the workers. Default mode; called by pg_cron once a week.
//   worker    drain the queue in time slices and hand over to the next call.
//   resume    self-healing tick (every 10 min): free stuck jobs, restart.
//   probe     ask one engine one question and return the parsed answer
//             without writing anything (`{ mode, engine, question, model? }`).
//
// Why a queue: an edge function invocation is killed after 150 s wall clock.
// Doing all questions × engines in one call silently dropped prompts once the
// budget ran out. Now every job is a row, each result is written at once, and
// a run is only closed when its queue is empty. A job that fails three times
// makes the run end as `failed`, never as `completed` with a note.

import { classifyCitations } from "./lib/citations.ts";
import type { DfsOptions } from "./lib/dataforseo.ts";
import * as db from "./lib/db.ts";
import { askEngine, type Engine, ENGINES, type Settings } from "./lib/engines.ts";
import { fetchIndex } from "./lib/llm-index.ts";
import { buildMatcher, type Entity, findMentions, isBrandedQuestion, type Matcher } from "./lib/mentions.ts";

const DFS_AUTH = Deno.env.get("DATAFORSEO_AUTH") ?? ""; // base64("login:password")
const CRON_SECRET = Deno.env.get("GEO_CRON_SECRET") ?? "";
const SELF_URL = db.functionUrl("geo-tracker");

// Parallel DataForSEO calls per worker. DataForSEO limits live requests to
// 30 at a time per platform; 3 workers × 8 stays below that.
const CONCURRENCY = 8;
const WORKERS = 3;
const CLAIM_BATCH = 20;
// 100 s slice + 30 s reserve below the 150 s wall: from second 70 no new
// batch is claimed, the last one has until second 100, the rest is buffer for
// handing over and closing the run.
const SLICE_MS = 100_000;
const RESERVE_MS = 30_000;
// Upper bound for the self-call chain (25 × 100 s ≈ 42 min).
const CHAIN_MAX = 25;
const MAX_ATTEMPTS = 3;

const today = () => new Date().toISOString().slice(0, 10);

type Ctx = { settings: Settings; matcher: Matcher | null; brand: Entity | null };
type Job = {
  id: string;
  run_id: string;
  ran_on: string;
  question_id: string | null;
  question: string;
  engine: Engine;
  run_no: number;
};
type QuestionInfo = { page_url: string | null; query_class: "branded" | "unbranded" | null };

async function loadCtx(): Promise<Ctx> {
  const [settings] = await db.select("geo_settings?select=*");
  const entities: Entity[] = await db.select(
    "geo_entities?select=name,domain,is_brand,variants&is_active=eq.true&order=name",
  );
  return {
    settings: { ...settings, engines: (settings?.engines ?? ENGINES) as Engine[] },
    matcher: buildMatcher(entities),
    brand: entities.find((e) => e.is_brand) ?? null,
  };
}

const dfsOpts = (deadline: number): DfsOptions => ({ deadline, reserveMs: RESERVE_MS });

// ── One job: one question to one engine ──────────────────────────────────
async function runJob(job: Job, ctx: Ctx, info: QuestionInfo | null, deadline: number): Promise<number> {
  const a = await askEngine(DFS_AUTH, job.engine, job.question, ctx.settings, dfsOpts(deadline));
  const id = await db.stableId(job.ran_on, job.question.toLowerCase(), job.engine, String(job.run_no));
  const branded = isBrandedQuestion(job.question, ctx.matcher, info?.query_class ?? null);

  const found = findMentions(a.content, ctx.matcher);
  const mentions = found.map((f, i) => ({
    response_id: id,
    name: f.entity.name,
    domain: f.entity.domain,
    is_brand: f.entity.is_brand,
    mentioned: true,
    position: i + 1,
    mentioned_text: f.snippet,
  }));
  // "Checked, not found" row for the brand, so the rate has a denominator.
  if (ctx.brand && !found.some((f) => f.entity.is_brand)) {
    mentions.push({
      response_id: id,
      name: ctx.brand.name,
      domain: ctx.brand.domain,
      is_brand: true,
      mentioned: false,
      position: 0,
      mentioned_text: "",
    });
  }
  const citations = classifyCitations(a.citations, ctx.settings.brand_domain, info?.page_url ?? null)
    .map((c) => ({ response_id: id, ...c }));

  // Replace this job's previous row (the cascade removes its mentions and
  // citations) and write answer and evaluation right after each other.
  await db.remove("geo_responses", `id=eq.${id}`);
  await db.insert("geo_responses", [{
    id,
    run_id: job.run_id,
    ran_on: job.ran_on,
    question_id: job.question_id,
    question: job.question,
    engine: job.engine,
    run_no: job.run_no,
    branded,
    model: a.model,
    content: a.content,
    searched: a.searched,
    has_answer: a.hasAnswer,
    source_count: citations.length,
    cost: a.cost,
    raw_json: a.raw ?? null,
  }]);
  if (mentions.length) await db.insert("geo_mentions", mentions);
  if (citations.length) await db.insert("geo_citations", citations);
  return a.cost;
}

// ── Closing a run, summary built from the database only ──────────────────
async function summary(day: string): Promise<string> {
  const vis: {
    engine: string;
    valid_answers: number;
    valid_with_brand: number;
    answers_without_search: number;
  }[] = await db.select(
    `geo_visibility?select=engine,valid_answers,valid_with_brand,answers_without_search&ran_on=eq.${day}&order=engine`,
  );
  return vis.map((v) =>
    `${v.engine} ${v.valid_with_brand}/${v.valid_answers}` +
    (v.answers_without_search ? ` (+${v.answers_without_search} without search)` : "")
  ).join(", ").slice(0, 2000);
}

async function finalizeDrained(): Promise<unknown[]> {
  const out: unknown[] = [];
  const runs: { id: string; ran_on: string }[] = await db.select(
    "geo_runs?select=id,ran_on&status=eq.running",
  );
  for (const run of runs) {
    const status = await db.rpc("geo_run_finalize", { p_run: run.id, p_note: await summary(run.ran_on) });
    out.push({ run: run.id, status });
  }
  return out;
}

async function spawn(mode: string, depth: number) {
  try {
    await fetch(SELF_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-cron-secret": CRON_SECRET },
      body: JSON.stringify({ mode, depth }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    console.error(`spawn ${mode} depth=${depth}:`, e);
  }
}

// ── Modes ────────────────────────────────────────────────────────────────
async function dispatch(deadline: number): Promise<unknown> {
  const day = today();
  await db.rpc("geo_queue_reclaim", { p_stale_minutes: 8, p_max_attempts: MAX_ATTEMPTS }).catch(() => {});
  const runId: string | null = await db.rpc("geo_run_start");
  if (!runId) return { mode: "dispatch", skipped: "a run is already active" };

  try {
    const ctx = await loadCtx();
    const questions: { id: string; question: string }[] = await db.select(
      "geo_questions?select=id,question&is_active=eq.true&order=question",
    );
    // Replace today's results if the run is repeated on the same day.
    await db.remove("geo_responses", `ran_on=eq.${day}`);
    const runs = Math.max(1, Math.min(10, Number(ctx.settings.runs_per_question ?? 1)));
    const jobs = questions.flatMap((q) =>
      ctx.settings.engines.flatMap((engine) =>
        Array.from({ length: runs }, (_, i) => ({
          run_id: runId,
          ran_on: day,
          question_id: q.id,
          question: q.question,
          engine,
          run_no: i + 1,
        }))
      )
    );
    if (jobs.length) await db.insert("geo_queue", jobs);

    let index: unknown = "disabled";
    const domain = ctx.settings.brand_domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (ctx.settings.index_enabled && domain) {
      try {
        const r = await fetchIndex(
          DFS_AUTH,
          domain,
          ctx.settings.location_code,
          ctx.settings.language_code,
          dfsOpts(deadline),
        );
        await db.insert("geo_index_snapshot", [{
          ran_on: day,
          platform: "google",
          target: domain,
          mentions: r.snapshot.mentions,
          ai_search_volume: r.snapshot.aiSearchVolume,
        }], "ran_on,platform,target");
        if (r.sources.length) {
          await db.insert(
            "geo_index_sources",
            r.sources.map((s) => ({ ran_on: day, platform: "google", ...s })),
            "ran_on,platform,domain",
          );
        }
        index = { mentions: r.snapshot.mentions, sources: r.sources.length, cost: r.cost };
      } catch (e) {
        // The index is optional; the live measurement goes on without it.
        index = { error: String(e).slice(0, 200) };
      }
    }

    for (let i = 0; i < WORKERS; i++) await spawn("worker", 1);
    return { mode: "dispatch", day, run: runId, jobs: jobs.length, index };
  } catch (e) {
    // Take back the queue of the failed run, or workers would process jobs of
    // a run that is already marked as failed.
    await db.remove("geo_queue", `run_id=eq.${runId}`).catch(() => {});
    await db.update("geo_runs", `id=eq.${runId}`, {
      status: "failed",
      finished_at: new Date().toISOString(),
      note: `dispatch failed: ${String(e).slice(0, 400)}`,
    }).catch(() => {});
    throw e;
  }
}

async function worker(depth: number, deadline: number): Promise<unknown> {
  const ctx = await loadCtx();
  const questions = new Map<string, QuestionInfo>(
    (await db.select("geo_questions?select=id,page_url,query_class")).map((q) => [
      q.id,
      { page_url: q.page_url, query_class: q.query_class },
    ]),
  );
  let done = 0, failed = 0, claimed = 0;

  while (deadline - Date.now() > RESERVE_MS) {
    const batch: Job[] = (await db.rpc("geo_queue_claim", { p_limit: CLAIM_BATCH })) ?? [];
    if (!batch.length) break;
    claimed += batch.length;
    const queue = [...batch];
    const lane = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          const info = job.question_id ? questions.get(job.question_id) ?? null : null;
          const cost = await runJob(job, ctx, info, deadline);
          await db.rpc("geo_queue_finish", { p_id: job.id, p_status: "done", p_cost: cost });
          done++;
        } catch (e) {
          const st = await db.rpc("geo_queue_finish", {
            p_id: job.id,
            p_status: "error",
            p_error: String(e),
            p_max_attempts: MAX_ATTEMPTS,
          }).catch(() => null);
          if (st === "error") failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  }

  const pending = (await db.select("geo_queue?select=id&status=eq.pending&limit=1")).length > 0;
  if (pending && depth < CHAIN_MAX) await spawn("worker", depth + 1);
  const finalized = pending ? [] : await finalizeDrained();
  return { mode: "worker", depth, claimed, done, failed, pending, finalized };
}

async function resume(): Promise<unknown> {
  const reclaimed = await db.rpc("geo_queue_reclaim", { p_stale_minutes: 8, p_max_attempts: MAX_ATTEMPTS })
    .catch(() => 0);
  const pending = (await db.select("geo_queue?select=id&status=eq.pending&limit=1")).length > 0;
  if (pending) {
    await spawn("worker", 1);
    return { mode: "resume", reclaimed, pending, spawned: true };
  }
  return { mode: "resume", reclaimed, pending, finalized: await finalizeDrained() };
}

async function probe(body: Record<string, unknown>, deadline: number): Promise<unknown> {
  const engine = String(body.engine ?? "") as Engine;
  const question = String(body.question ?? "").trim();
  if (!ENGINES.includes(engine) || !question) {
    throw new Error(`probe needs engine (${ENGINES.join("|")}) and question`);
  }
  const ctx = await loadCtx();
  const a = await askEngine(
    DFS_AUTH,
    engine,
    question,
    ctx.settings,
    dfsOpts(deadline),
    body.model ? String(body.model) : undefined,
  );
  return {
    mode: "probe",
    engine,
    question,
    model: a.model,
    cost: a.cost,
    searched: a.searched,
    has_answer: a.hasAnswer,
    citations: a.citations.length,
    mentions: findMentions(a.content, ctx.matcher).map((m) => m.entity.name),
    content_head: a.content.slice(0, 400),
  };
}

// ── Entry ────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) {
    return new Response("unauthorized", { status: 401 });
  }
  if (!DFS_AUTH) {
    return Response.json({ ok: false, error: "DATAFORSEO_AUTH is not set" }, { status: 500 });
  }
  // The time slice belongs to this request. Warm workers can run two requests
  // on one isolate, so it is passed down instead of kept in module state.
  const deadline = Date.now() + SLICE_MS;
  const body = await req.json().catch(() => ({}));
  const mode = String(body?.mode ?? "dispatch");
  const depth = Number(body?.depth ?? 0);

  const task = () =>
    mode === "worker"
      ? worker(depth, deadline)
      : mode === "resume"
      ? resume()
      : mode === "probe"
      ? probe(body, deadline)
      : dispatch(deadline);

  try {
    // Answer 202 at once and keep working in the background, except for
    // probes and explicit `sync: true` calls, which return the full report.
    // deno-lint-ignore no-explicit-any
    const er = (globalThis as any).EdgeRuntime;
    if (er?.waitUntil && mode !== "probe" && body?.sync !== true) {
      er.waitUntil(task().catch((e: unknown) => console.error(`geo-tracker ${mode}:`, e)));
      return Response.json({ ok: true, started: true, mode, depth }, { status: 202 });
    }
    return Response.json({ ok: true, report: await task() });
  } catch (e) {
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
