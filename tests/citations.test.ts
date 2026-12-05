import { strict as assert } from "node:assert";
import {
  classifyCitations,
  isOwnDomain,
  normalizePage,
} from "../supabase/functions/geo-tracker/lib/citations.ts";

Deno.test("normalizePage ignores protocol, www, query, hash and trailing slash", () => {
  assert.equal(
    normalizePage("https://www.velowerk.example/ratgeber/pendler/?utm=x#top"),
    "velowerk.example/ratgeber/pendler",
  );
  assert.equal(normalizePage("not a url"), null);
});

Deno.test("isOwnDomain accepts subdomains, not look-alikes", () => {
  assert.equal(isOwnDomain("shop.velowerk.example", "velowerk.example"), true);
  assert.equal(isOwnDomain("velowerk.example", "https://www.velowerk.example/"), true);
  assert.equal(isOwnDomain("notvelowerk.example", "velowerk.example"), false);
  assert.equal(isOwnDomain(null, "velowerk.example"), false);
});

Deno.test("classifyCitations flags own domain and the target page, removes duplicates", () => {
  const rows = classifyCitations(
    [
      { url: "https://velowerk.example/ratgeber/pendler/", title: "Pendler" },
      { url: "https://velowerk.example/ratgeber/pendler/", title: "Pendler" },
      { url: "https://velowerk.example/shop", title: null },
      { url: "https://radhaus.example/blog", title: "Blog" },
    ],
    "velowerk.example",
    "https://www.velowerk.example/ratgeber/pendler",
  );
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => [r.is_own_domain, r.is_target_page]), [[true, true], [true, false], [
    false,
    false,
  ]]);
});
