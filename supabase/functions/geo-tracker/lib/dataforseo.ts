// Minimal DataForSEO client with timeout and retries.

const API = "https://api.dataforseo.com/v3";

// One call is aborted after 45 s. Without a timeout a single hanging request
// blocks the whole run; the slowest call measured so far took about 27 s.
export const DFS_TIMEOUT_MS = 45_000;

// deno-lint-ignore no-explicit-any
export type DfsResult = { result: any; cost: number };

export type DfsOptions = {
  /** Absolute time (ms) after which no retry is started. */
  deadline: number;
  /** Time kept free before the deadline. */
  reserveMs: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * POSTs one task. Retries only transient failures: network errors, HTTP 5xx
 * and 429, task codes >= 50000, and 40101 (a search engine hiccup). Any other
 * 4xx fails at once. Task 40102 ("No Search Results") is not an error: it
 * returns `result: null`, and the caller decides what that means for its
 * engine. Task 40501 ("Invalid Field") is an error: the request was rejected
 * and nothing was measured, so it must never be read as an empty result.
 */
export async function dfs(
  auth: string,
  path: string,
  task: Record<string, unknown>,
  opts: DfsOptions,
): Promise<DfsResult> {
  const { results, cost } = await dfsAll(auth, path, task, opts);
  return { result: results?.[0] ?? null, cost };
}

/** Like `dfs`, but returns every entry of the task's `result` array (null on 40102). */
export async function dfsAll(
  auth: string,
  path: string,
  task: Record<string, unknown>,
  opts: DfsOptions,
  attempt = 0,
  // deno-lint-ignore no-explicit-any
): Promise<{ results: any[] | null; cost: number }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  let detail = "";
  let retryable = true;
  try {
    const r = await doFetch(`${API}/${path}`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify([task]),
      signal: AbortSignal.timeout(DFS_TIMEOUT_MS),
    });
    const j = await r.json().catch(() => null);
    const t = j?.tasks?.[0];
    if (r.ok && t && t.status_code < 40000) return { results: t.result ?? null, cost: j?.cost ?? 0 };
    if (t?.status_code === 40102) return { results: null, cost: j?.cost ?? 0 };
    retryable = r.status >= 500 || r.status === 429 || (t?.status_code ?? 0) >= 50000 ||
      t?.status_code === 40101;
    detail = `http=${r.status} task=${t?.status_code} ${t?.status_message ?? ""}`.trim();
  } catch (e) {
    detail = `fetch: ${e}`;
  }
  if (retryable && attempt < 3 && opts.deadline - Date.now() > opts.reserveMs) {
    await sleep(1500 * 2 ** attempt);
    return dfsAll(auth, path, task, opts, attempt + 1);
  }
  throw new Error(`DataForSEO ${path}: ${detail}`);
}

// The Goto URL Converter takes up to 100 links in one task.
const GOTO_BATCH = 100;

/**
 * Resolves Google redirect links (`google.com/goto?url=<token>`) to their
 * destination with the Goto URL Converter ($0.001 per task of up to 100
 * links; 10 links took 1 to 4 s in our tests, links five weeks old still
 * resolved). A link Google no longer resolves is missing from the map.
 */
export async function resolveGotoUrls(
  auth: string,
  urls: string[],
  opts: DfsOptions,
): Promise<{ resolved: Map<string, string>; cost: number }> {
  const resolved = new Map<string, string>();
  const unique = [...new Set(urls)];
  let cost = 0;
  for (let i = 0; i < unique.length; i += GOTO_BATCH) {
    const r = await dfsAll(auth, "appendix/goto_url_converter", {
      goto_urls: unique.slice(i, i + GOTO_BATCH),
    }, opts);
    cost += r.cost;
    for (const row of r.results ?? []) {
      if (row?.goto && row?.url) resolved.set(String(row.goto), String(row.url));
    }
  }
  return { resolved, cost };
}
