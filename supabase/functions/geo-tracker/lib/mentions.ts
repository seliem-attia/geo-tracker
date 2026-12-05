// Finds brand and competitor names in an answer.
//
// Deliberately no language model here: a fixed, Unicode-aware word match is
// cheap, repeatable and cannot invent a name that is not in the text.

import { sanitize } from "./parse.ts";

export type Entity = { name: string; domain: string | null; is_brand: boolean; variants: string[] };
export type Matcher = { re: RegExp; byNeedle: Map<string, Entity> };
export type Mention = { entity: Entity; index: number; snippet: string };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One combined regex over all names; one regex per entity is far slower on long answers. */
export function buildMatcher(entities: Entity[]): Matcher | null {
  const byNeedle = new Map<string, Entity>();
  for (const e of entities) {
    // Variants shorter than 3 characters ("TV", "AI") match far too often in
    // running text and are ignored; the main name may be as short as 2.
    const needles = [
      e.name.trim(),
      ...(e.variants ?? []).map((v) => v.trim()).filter((v) => v.length >= 3),
    ].filter((v) => v.length >= 2);
    for (const n of needles) {
      const key = n.toLocaleLowerCase("de");
      if (!byNeedle.has(key)) byNeedle.set(key, e);
    }
  }
  if (!byNeedle.size) return null;
  // Longer names first, so "Radhaus Nord" wins over "Radhaus".
  const alternation = [...byNeedle.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${alternation})(?=$|[^\\p{L}\\p{N}])`, "giu");
  return { re, byNeedle };
}

/**
 * Branded = the question itself names the brand (or a variant). An explicit
 * class set on the question wins over detection.
 */
export function isBrandedQuestion(
  question: string,
  matcher: Matcher | null,
  explicit: "branded" | "unbranded" | null = null,
): boolean {
  if (explicit) return explicit === "branded";
  return findMentions(question, matcher).some((m) => m.entity.is_brand);
}

/** First occurrence of every entity, in reading order. */
export function findMentions(content: string, matcher: Matcher | null): Mention[] {
  if (!matcher || !content) return [];
  const first = new Map<Entity, { index: number; snippet: string }>();
  for (const m of content.matchAll(matcher.re)) {
    const e = matcher.byNeedle.get(m[2].toLocaleLowerCase("de"));
    if (!e || first.has(e)) continue;
    const index = (m.index ?? 0) + m[1].length;
    const snippet = sanitize(content.slice(Math.max(0, index - 40), index + 80)).replace(/\s+/g, " ").trim();
    first.set(e, { index, snippet });
  }
  return [...first.entries()]
    .map(([entity, v]) => ({ entity, ...v }))
    .sort((a, b) => a.index - b.index);
}
