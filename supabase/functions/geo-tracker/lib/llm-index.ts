// Second source: the DataForSEO LLM Mentions index.
//
// It answers "how often does the index already list this domain?" for recorded
// Google AI Overview answers. It is updated about monthly and knows nothing
// about your own questions, so it complements the live measurement and never
// replaces it. For German locations the index only covers platform "google".

import { dfs, type DfsOptions } from "./dataforseo.ts";
import { sanitize } from "./parse.ts";

const LOCATION_NAMES: Record<number, string> = {
  2276: "Germany",
  2040: "Austria",
  2756: "Switzerland",
  2826: "United Kingdom",
  2840: "United States",
};

export type IndexSnapshot = { mentions: number; aiSearchVolume: number };
export type IndexSource = { domain: string; mentions: number; ai_search_volume: number; is_self: boolean };

// deno-lint-ignore no-explicit-any
export function readAggregated(result: any, platform: string): IndexSnapshot & { sources: any[] } {
  const agm = result?.aggregated_metrics ?? result?.items?.[0]?.total ?? result?.total ?? null;
  // deno-lint-ignore no-explicit-any
  const rows: any[] = Array.isArray(agm?.platform) ? agm.platform : [];
  const row = rows.find((x) => String(x?.key) === platform) ?? rows[0] ?? null;
  return {
    mentions: Number(row?.mentions ?? agm?.total?.mentions ?? 0),
    aiSearchVolume: Number(row?.ai_search_volume ?? agm?.total?.ai_search_volume ?? 0),
    sources: Array.isArray(agm?.sources_domain) ? agm.sources_domain : [],
  };
}

export async function fetchIndex(
  auth: string,
  domain: string,
  locationCode: number,
  languageCode: string,
  opts: DfsOptions,
): Promise<{ snapshot: IndexSnapshot; sources: IndexSource[]; cost: number }> {
  const platform = "google";
  const { result, cost } = await dfs(auth, "ai_optimization/llm_mentions/target_metrics/live", {
    location_name: LOCATION_NAMES[locationCode] ?? "Germany",
    language_code: languageCode,
    platform,
    target: [{ domain }],
  }, opts);
  const agg = readAggregated(result, platform);
  const self = domain.replace(/^www\./, "");
  const sources: IndexSource[] = agg.sources
    .map((s) => ({
      domain: sanitize(String(s?.key ?? "")),
      mentions: Number(s?.mentions ?? 0),
      ai_search_volume: Number(s?.ai_search_volume ?? 0),
      is_self: String(s?.key ?? "").replace(/^www\./, "") === self,
    }))
    .filter((s) => s.domain);
  return { snapshot: { mentions: agg.mentions, aiSearchVolume: agg.aiSearchVolume }, sources, cost };
}
