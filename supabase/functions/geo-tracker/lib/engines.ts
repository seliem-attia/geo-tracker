// Asks one question to one engine. Only querying and parsing, no writes.

import { dfs, type DfsOptions, resolveGotoUrls } from "./dataforseo.ts";
import {
  applyResolvedLinks,
  gotoLinks,
  parseAiOverview,
  parseChatgptWeb,
  type ParsedAnswer,
  parseLlm,
} from "./parse.ts";

export const ENGINES = ["chatgpt", "perplexity", "claude", "google-ai-overview"] as const;
export type Engine = typeof ENGINES[number];

export type Settings = {
  brand_domain: string;
  location_code: number;
  language_code: string;
  engines: Engine[];
  chatgpt_model: string;
  perplexity_model: string;
  claude_model: string;
  index_enabled: boolean;
  runs_per_question: number;
  /** "web" = chatgpt.com via the LLM Scraper (default), "api" = API model with optional web search. */
  chatgpt_mode: "web" | "api";
};

// Location names the LLM Scraper expects (it takes a name, not a code).
const LOCATION_NAMES: Record<number, string> = {
  2276: "Germany",
  2040: "Austria",
  2756: "Switzerland",
  2826: "United Kingdom",
  2840: "United States",
};

// Country of the web search. Without it DataForSEO searches from a server
// outside your market, and German questions can come back in another language.
export const COUNTRY_ISO: Record<number, string> = {
  2276: "DE",
  2040: "AT",
  2756: "CH",
  2826: "GB",
  2840: "US",
};

export type Answer = ParsedAnswer & { cost: number; raw: unknown };

export async function askEngine(
  auth: string,
  engine: Engine,
  question: string,
  s: Settings,
  opts: DfsOptions,
  modelOverride?: string,
): Promise<Answer> {
  if (engine === "google-ai-overview") {
    const { result, cost } = await dfs(auth, "serp/google/organic/live/advanced", {
      keyword: question,
      location_code: s.location_code,
      language_code: s.language_code,
      depth: 10,
      device: "desktop",
      // Required: without it the SERP API answered most of these questions
      // with 40101 instead of an AI Overview in our tests.
      load_async_ai_overview: true,
    }, opts);
    // Google hands out most sources as redirect links. The converter returns
    // the real addresses; a failure fails the job instead of dropping sources.
    const links = gotoLinks(result);
    if (!links.length) return { ...parseAiOverview(result), cost, raw: result };
    const goto = await resolveGotoUrls(auth, links, opts);
    applyResolvedLinks(result, goto.resolved);
    return { ...parseAiOverview(result), cost: cost + goto.cost, raw: result };
  }

  if (engine === "chatgpt" && s.chatgpt_mode !== "api") {
    // The real chatgpt.com answer in search mode. Cheaper than the API model
    // with web search, and it is what users actually see.
    const { result, cost } = await dfs(auth, "ai_optimization/chat_gpt/llm_scraper/live/advanced", {
      keyword: question,
      location_name: LOCATION_NAMES[s.location_code] ?? "Germany",
      language_code: s.language_code,
      // Asks for a search; DataForSEO notes it does not guarantee one, so the
      // validity flag is still read from the result.
      force_web_search: true,
    }, opts);
    if (!result) throw new Error("chatgpt web: no result");
    return { ...parseChatgptWeb(result), cost, raw: result };
  }

  const model = modelOverride ??
    (engine === "chatgpt" ? s.chatgpt_model : engine === "claude" ? s.claude_model : s.perplexity_model);
  const country = COUNTRY_ISO[s.location_code] ?? "DE";
  const { result, cost } = await dfs(
    auth,
    `ai_optimization/${engine === "chatgpt" ? "chat_gpt" : engine}/llm_responses/live`,
    {
      user_prompt: question,
      model_name: model,
      web_search: true,
      ...(engine === "chatgpt" || engine === "claude" ? { web_search_country_iso_code: country } : {}),
      // Claude treats web_search as a permission and often answers without
      // searching; force_web_search makes it search. ChatGPT rejects this field.
      ...(engine === "claude" ? { force_web_search: true } : {}),
    },
    opts,
  );

  // No result from an LLM is a failed job, not "brand not mentioned".
  if (!result) throw new Error(`${engine} ${model}: no result`);
  const parsed = parseLlm(engine, result);
  return { ...parsed, model: parsed.model || model, cost, raw: result };
}
