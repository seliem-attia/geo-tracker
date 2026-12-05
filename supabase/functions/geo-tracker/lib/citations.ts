// Classifies cited URLs: own domain? the page meant to answer the question?

import type { Citation } from "./parse.ts";
import { sanitize } from "./parse.ts";

export type CitationRow = {
  url: string;
  domain: string | null;
  title: string | null;
  is_own_domain: boolean;
  is_target_page: boolean;
};

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Host + path without protocol, www, query, hash or trailing slash. */
export function normalizePage(url: string): string | null {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${path}`;
  } catch {
    return null;
  }
}

/** True for the brand domain and its subdomains. */
export function isOwnDomain(host: string | null, brandDomain: string): boolean {
  const own = brandDomain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(
    /\/.*$/,
    "",
  );
  if (!host || !own) return false;
  return host === own || host.endsWith(`.${own}`);
}

export function classifyCitations(
  citations: Citation[],
  brandDomain: string,
  targetPage: string | null,
): CitationRow[] {
  const target = targetPage ? normalizePage(targetPage) : null;
  const seen = new Set<string>();
  const rows: CitationRow[] = [];
  for (const c of citations) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    const domain = hostOf(c.url);
    rows.push({
      url: sanitize(c.url),
      domain,
      title: c.title === null ? null : sanitize(c.title),
      is_own_domain: isOwnDomain(domain, brandDomain),
      is_target_page: target !== null && normalizePage(c.url) === target,
    });
  }
  return rows;
}
