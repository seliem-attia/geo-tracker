// Turns DataForSEO responses into plain text, citations and a validity flag.

export type Citation = { url: string; title: string | null };

export type ParsedAnswer = {
  content: string;
  citations: Citation[];
  model: string;
  /** Did the engine search the web? null = not applicable (AI Overview). */
  searched: boolean | null;
  /** false when the engine returned nothing to measure (e.g. no AI Overview shown). */
  hasAnswer: boolean;
};

// Lone surrogate halves (from cutting text inside an emoji) and NUL bytes make
// PostgREST reject the whole JSON body. Remove both before writing.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function sanitize(s: string): string {
  return s.replace(LONE_SURROGATE, "").replace(/\0/g, "");
}

// deno-lint-ignore no-explicit-any
type Any = any;

/**
 * LLM answer (ChatGPT, Perplexity, Claude) from `llm_responses/live`.
 *
 * Claude returns one running text that DataForSEO cuts into sections at every
 * citation, so its sections are joined without a separator; other engines use
 * real paragraphs.
 */
export function parseLlm(engine: string, result: Any): ParsedAnswer {
  const joiner = engine === "claude" ? "" : "\n\n";
  const hasMessages = (o: Any) => Array.isArray(o?.items) && o.items.some((i: Any) => i?.type === "message");
  const r0 = hasMessages(result) ? result : (result?.items?.[0] ?? result);
  const out: string[] = [];
  const citations: Citation[] = [];
  for (const item of r0?.items ?? []) {
    if (item?.type !== "message") continue;
    for (const sec of item.sections ?? []) {
      if (sec?.text) out.push(String(sec.text));
      for (const a of sec?.annotations ?? []) {
        if (a?.url) citations.push({ url: String(a.url), title: a.title ? String(a.title) : null });
      }
    }
  }
  const content = sanitize(out.join(joiner));
  return {
    content,
    citations,
    model: String(r0?.model_name ?? result?.model_name ?? ""),
    searched: searchedFlag(engine, result ?? r0),
    hasAnswer: content.length > 0,
  };
}

/**
 * Whether an LLM answer is backed by a web search.
 *
 * - Perplexity (Sonar) always searches.
 * - ChatGPT and Claude report `web_search` in the result. `web_search: true`
 *   in the request only allows a search; the model may still answer from
 *   training data. Claude can be forced, ChatGPT cannot.
 * - A missing flag is treated as "unknown" and kept as valid (null).
 */
export function searchedFlag(engine: string, result: Any): boolean | null {
  if (engine === "perplexity") return true;
  const v = result?.web_search ?? result?.items?.[0]?.web_search;
  return typeof v === "boolean" ? v : null;
}

/**
 * ChatGPT as users see it, from the DataForSEO LLM Scraper
 * (`chat_gpt/llm_scraper/live/advanced`): the answer of chatgpt.com in search
 * mode, not an API model. Text comes from the answer blocks (images and ads
 * are left out), citations from `sources`, the list the answer relied on.
 * `search_results` also holds pages that were fetched but not used, so it
 * only counts for the validity flag: no results and no sources means the
 * answer came without a web search.
 */
export function parseChatgptWeb(result: Any): ParsedAnswer {
  const TEXT_TYPES = new Set([
    "chat_gpt_text",
    "chat_gpt_table",
    "chat_gpt_navigation_list",
    "chat_gpt_local_businesses",
    "chat_gpt_products",
  ]);
  const out: string[] = [];
  for (const item of result?.items ?? []) {
    if (TEXT_TYPES.has(item?.type) && item?.markdown) out.push(String(item.markdown).trim());
  }
  if (!out.length && result?.markdown) out.push(String(result.markdown));
  const citations: Citation[] = [];
  for (const s of result?.sources ?? []) {
    if (s?.url) citations.push({ url: String(s.url), title: s.title ? String(s.title) : null });
  }
  const searched = (result?.sources?.length ?? 0) > 0 || (result?.search_results?.length ?? 0) > 0;
  const content = sanitize(out.join("\n\n"));
  return {
    content,
    citations,
    model: String(result?.model ?? "chatgpt-web"),
    searched,
    hasAnswer: content.length > 0,
  };
}

// Google hands scrapers redirect links (google.com/goto?url=<token>) in place
// of the real address. The token cannot be turned back into the source, so
// such a link would count as a citation of google.com.
/** A Google redirect link (`google.com/goto?url=<token>`) instead of the real address. */
export const GOTO_URL = /^https?:\/\/(www\.)?google\.[a-z.]+\/goto\?/i;

// Every reference and inline link of the AI Overview in a SERP result.
function* overviewLinks(result: Any): Generator<Any> {
  for (const item of result?.items ?? []) {
    if (item?.type !== "ai_overview") continue;
    for (const el of item.items ?? []) {
      yield* el?.references ?? [];
      yield* el?.links ?? [];
    }
    yield* item.references ?? [];
  }
}

/** The Google redirect links among the sources of the AI Overview, each once. */
export function gotoLinks(result: Any): string[] {
  const out = new Set<string>();
  for (const ref of overviewLinks(result)) {
    if (ref?.url && GOTO_URL.test(String(ref.url))) out.add(String(ref.url));
  }
  return [...out];
}

/**
 * Writes resolved addresses back into the SERP result (`url` and `domain` of
 * each source), so the parsed citations and the stored raw answer both carry
 * the real source. Returns how many links were replaced.
 */
export function applyResolvedLinks(result: Any, resolved: Map<string, string>): number {
  let n = 0;
  for (const ref of overviewLinks(result)) {
    const real = ref?.url ? resolved.get(String(ref.url)) : undefined;
    if (!real) continue;
    ref.url = real;
    try {
      ref.domain = new URL(real).hostname;
    } catch { /* keep the old value */ }
    n++;
  }
  return n;
}

/**
 * Google AI Overview from a SERP result. No overview is a valid measurement
 * ("not shown for this question"), not an error.
 *
 * Google hands out most sources as redirect links. Resolve them first
 * (`gotoLinks`, `resolveGotoUrls`, `applyResolvedLinks`); a reference that is
 * still a redirect link is left out, because its real source is unknown.
 */
export function parseAiOverview(result: Any): ParsedAnswer {
  const out: string[] = [];
  const citations: Citation[] = [];
  const add = (ref: Any) => {
    if (!ref?.url || GOTO_URL.test(String(ref.url))) return;
    citations.push({ url: String(ref.url), title: ref.title ? String(ref.title) : null });
  };
  for (const item of result?.items ?? []) {
    if (item?.type !== "ai_overview") continue;
    for (const el of item.items ?? []) {
      if (el?.text) out.push(String(el.text));
      else if (el?.title) out.push(String(el.title));
      for (const ref of el?.references ?? []) add(ref);
    }
    for (const ref of item.references ?? []) add(ref);
  }
  const content = sanitize(out.join("\n\n"));
  return { content, citations, model: "google-ai-overview", searched: null, hasAnswer: content.length > 0 };
}
