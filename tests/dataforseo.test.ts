import { strict as assert } from "node:assert";
import { dfs, resolveGotoUrls } from "../supabase/functions/geo-tracker/lib/dataforseo.ts";

const reply = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
const opts = (fetchImpl: typeof fetch) => ({
  deadline: Date.now() + 60_000,
  reserveMs: 0,
  fetchImpl,
  sleep: () => Promise.resolve(),
});

Deno.test("returns the first result and the cost", async () => {
  const r = await dfs(
    "x",
    "p",
    {},
    opts(() => reply(200, { cost: 0.01, tasks: [{ status_code: 20000, result: [{ a: 1 }] }] })),
  );
  assert.deepEqual(r, { result: { a: 1 }, cost: 0.01 });
});

Deno.test("40102 means no results, not an error", async () => {
  const r = await dfs("x", "p", {}, opts(() => reply(200, { cost: 0.002, tasks: [{ status_code: 40102 }] })));
  assert.deepEqual(r, { result: null, cost: 0.002 });
});

Deno.test("40501 (invalid field) is an error and is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    dfs(
      "x",
      "p",
      {},
      opts(() => {
        calls++;
        return reply(200, { tasks: [{ status_code: 40501, status_message: "Invalid Field: 'x'." }] });
      }),
    ),
    /40501 Invalid Field/,
  );
  assert.equal(calls, 1);
});

Deno.test("retries transient errors, then succeeds", async () => {
  let calls = 0;
  const r = await dfs(
    "x",
    "p",
    {},
    opts(() => {
      calls++;
      return calls < 3
        ? reply(500, {})
        : reply(200, { cost: 0, tasks: [{ status_code: 20000, result: [{ ok: true }] }] });
    }),
  );
  assert.equal(calls, 3);
  assert.deepEqual(r.result, { ok: true });
});

Deno.test("does not retry a client error", async () => {
  let calls = 0;
  await assert.rejects(
    dfs(
      "x",
      "p",
      {},
      opts(() => {
        calls++;
        return reply(200, { tasks: [{ status_code: 40200, status_message: "Payment Required" }] });
      }),
    ),
    /40200/,
  );
  assert.equal(calls, 1);
});

Deno.test("resolveGotoUrls sends 100 links per task and maps the resolved ones", async () => {
  const urls = Array.from({ length: 150 }, (_, i) => `https://google.com/goto?url=${i}`);
  const sizes: number[] = [];
  const fetchImpl: typeof fetch = (_url, init) => {
    const sent: string[] = JSON.parse(String(init?.body))[0].goto_urls;
    sizes.push(sent.length);
    // The last link of every task cannot be resolved.
    const result = sent.map((goto, i) => ({
      goto,
      url: i === sent.length - 1 ? null : `https://example.com/${goto.slice(-3)}`,
    }));
    return reply(200, { cost: 0.001, tasks: [{ status_code: 20000, result }] });
  };
  const r = await resolveGotoUrls("x", [...urls, urls[0]], opts(fetchImpl));
  assert.deepEqual(sizes, [100, 50]);
  assert.equal(r.resolved.size, 148);
  assert.equal(r.resolved.has(urls[99]), false);
  assert.equal(r.cost, 0.002);
});
