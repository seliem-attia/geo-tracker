import { strict as assert } from "node:assert";
import {
  applyResolvedLinks,
  gotoLinks,
  parseAiOverview,
  parseChatgptWeb,
  parseLlm,
  sanitize,
  searchedFlag,
} from "../supabase/functions/geo-tracker/lib/parse.ts";

// Shapes follow DataForSEO llm_responses / SERP results. All data is fictional.
const llmResult = (webSearch: boolean | undefined) => ({
  model_name: "gpt-5-mini-2025-08-07",
  ...(webSearch === undefined ? {} : { web_search: webSearch }),
  items: [{
    type: "message",
    sections: [
      {
        text: "Für Pendler empfehlen viele Velowerk.",
        annotations: [{ url: "https://velowerk.example/a", title: "A" }],
      },
      { text: "Auch Radhaus Nord wird genannt.", annotations: [] },
    ],
  }],
});

Deno.test("parseLlm joins paragraphs and collects citations", () => {
  const p = parseLlm("chatgpt", llmResult(true));
  assert.equal(p.content, "Für Pendler empfehlen viele Velowerk.\n\nAuch Radhaus Nord wird genannt.");
  assert.deepEqual(p.citations, [{ url: "https://velowerk.example/a", title: "A" }]);
  assert.equal(p.model, "gpt-5-mini-2025-08-07");
  assert.equal(p.searched, true);
  assert.equal(p.hasAnswer, true);
});

Deno.test("parseLlm joins Claude sections without separator", () => {
  const p = parseLlm("claude", llmResult(true));
  assert.equal(p.content, "Für Pendler empfehlen viele Velowerk.Auch Radhaus Nord wird genannt.");
});

Deno.test("searchedFlag: answer without web search is marked invalid", () => {
  assert.equal(parseLlm("chatgpt", llmResult(false)).searched, false);
});

Deno.test("searchedFlag: Perplexity always searches, unknown stays null", () => {
  assert.equal(searchedFlag("perplexity", {}), true);
  assert.equal(searchedFlag("chatgpt", {}), null);
  assert.equal(parseLlm("chatgpt", llmResult(undefined)).searched, null);
});

Deno.test("parseAiOverview reads text and references", () => {
  const p = parseAiOverview({
    items: [
      { type: "organic", title: "ignored" },
      {
        type: "ai_overview",
        items: [{
          text: null,
          title: "Reichweite hängt vom Akku ab",
          references: [{ url: "https://x.example" }],
        }],
        references: [{ url: "https://y.example", title: "Y" }],
      },
    ],
  });
  assert.equal(p.content, "Reichweite hängt vom Akku ab");
  assert.equal(p.citations.length, 2);
  assert.equal(p.searched, null);
  assert.equal(p.hasAnswer, true);
});

Deno.test("parseAiOverview leaves out Google redirect links", () => {
  const p = parseAiOverview({
    items: [{
      type: "ai_overview",
      items: [{ text: "Antwort", references: [{ url: "https://google.com/goto?url=CAESZw", title: "A" }] }],
      references: [
        { url: "https://www.google.de/goto?url=CAESaw", title: "B" },
        { url: "https://y.example/seite", title: "Y" },
      ],
    }],
  });
  assert.deepEqual(p.citations, [{ url: "https://y.example/seite", title: "Y" }]);
  assert.equal(p.hasAnswer, true);
});

Deno.test("parseAiOverview: no overview is a valid empty measurement", () => {
  const p = parseAiOverview({ items: [{ type: "organic" }] });
  assert.equal(p.content, "");
  assert.equal(p.hasAnswer, false);
});

Deno.test("sanitize removes lone surrogates and NUL bytes", () => {
  assert.equal(sanitize("a\uD83Db\0c"), "abc");
  assert.equal(sanitize("ok 🚲"), "ok 🚲");
});

Deno.test("parseChatgptWeb takes the answer blocks and the cited sources", () => {
  const p = parseChatgptWeb({
    model: "gpt-6",
    markdown: "full",
    items: [
      { type: "chat_gpt_text", markdown: "Velowerk ist bekannt für Pendler-Räder." },
      { type: "chat_gpt_images", markdown: "![Bild](https://img.example/a.png)" },
      { type: "chat_gpt_table", markdown: "| Laden | Stadt |\n| Radhaus Nord | Kiel |" },
    ],
    sources: [{ url: "https://velowerk.example/pendler", title: "Pendler" }],
    search_results: [{ url: "https://velowerk.example/pendler" }, { url: "https://other.example" }],
  });
  assert.equal(
    p.content,
    "Velowerk ist bekannt für Pendler-Räder.\n\n| Laden | Stadt |\n| Radhaus Nord | Kiel |",
  );
  assert.deepEqual(p.citations, [{ url: "https://velowerk.example/pendler", title: "Pendler" }]);
  assert.equal(p.model, "gpt-6");
  assert.equal(p.searched, true);
});

Deno.test("parseChatgptWeb: no sources and no search results means no web search", () => {
  const p = parseChatgptWeb({ items: [{ type: "chat_gpt_text", markdown: "Aus dem Gedächtnis." }] });
  assert.equal(p.searched, false);
  assert.equal(p.hasAnswer, true);
});

Deno.test("gotoLinks and applyResolvedLinks put the real sources back", () => {
  const a = "https://google.com/goto?url=AAA";
  const b = "https://www.google.com/goto?url=BBB";
  const result = {
    items: [{
      type: "ai_overview",
      items: [{
        text: "Answer",
        references: [{ url: a, domain: "google.com", title: "One" }, {
          url: "https://example.org/x",
          title: "Two",
        }],
        links: [{ url: b, domain: "google.com" }],
      }],
      references: [{ url: a, domain: "google.com", title: "One" }, {
        url: b,
        domain: "google.com",
        title: "Three",
      }],
    }],
  };
  assert.deepEqual(gotoLinks(result), [a, b]);
  // b stays unresolved: it is left out of the citations.
  const n = applyResolvedLinks(result, new Map([[a, "https://www.example.com/page"]]));
  assert.equal(n, 2);
  assert.equal(result.items[0].items[0].references[0].domain, "www.example.com");
  const p = parseAiOverview(result);
  assert.deepEqual(p.citations.map((c) => c.url), [
    "https://www.example.com/page",
    "https://example.org/x",
    "https://www.example.com/page",
  ]);
  assert.deepEqual(gotoLinks(result), [b]);
});
