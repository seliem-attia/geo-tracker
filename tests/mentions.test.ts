import { strict as assert } from "node:assert";
import {
  buildMatcher,
  type Entity,
  findMentions,
  isBrandedQuestion,
} from "../supabase/functions/geo-tracker/lib/mentions.ts";

const brand: Entity = {
  name: "Velowerk",
  domain: "velowerk.example",
  is_brand: true,
  variants: ["velowerk.example"],
};
const rival: Entity = { name: "Radhaus Nord", domain: null, is_brand: false, variants: [] };
const short: Entity = { name: "Radhaus", domain: null, is_brand: false, variants: [] };

Deno.test("finds names in reading order, first occurrence only", () => {
  const m = buildMatcher([brand, rival]);
  const found = findMentions("Radhaus Nord ist bekannt. Velowerk auch. Velowerk!", m);
  assert.deepEqual(found.map((f) => f.entity.name), ["Radhaus Nord", "Velowerk"]);
});

Deno.test("respects word boundaries, also next to umlauts", () => {
  const m = buildMatcher([brand]);
  assert.equal(findMentions("Velowerkstatt in Köln", m).length, 0);
  assert.equal(findMentions("Ärger mit Velowerk? Nein.", m).length, 1);
  assert.equal(findMentions("ÜberVelowerk", m).length, 0);
});

Deno.test("matches case-insensitively and via variants", () => {
  const m = buildMatcher([brand]);
  assert.equal(findMentions("laut VELOWERK", m).length, 1);
  assert.equal(findMentions("siehe velowerk.example/ratgeber", m).length, 1);
});

Deno.test("longer name wins over a shorter prefix", () => {
  const m = buildMatcher([short, rival]);
  const found = findMentions("Wir mögen Radhaus Nord.", m);
  assert.equal(found.length, 1);
  assert.equal(found[0].entity.name, "Radhaus Nord");
});

Deno.test("no entities or no content gives no mentions", () => {
  assert.equal(buildMatcher([]), null);
  assert.deepEqual(findMentions("Velowerk", null), []);
  assert.deepEqual(findMentions("", buildMatcher([brand])), []);
});

Deno.test("isBrandedQuestion detects the brand in the question, explicit class wins", () => {
  const m = buildMatcher([brand, rival]);
  assert.equal(isBrandedQuestion("Was kostet ein Velowerk-Rad?", m), true);
  assert.equal(isBrandedQuestion("Welches E-Bike für Pendler?", m), false);
  assert.equal(isBrandedQuestion("Ist Radhaus Nord gut?", m), false, "a competitor name is not branded");
  assert.equal(isBrandedQuestion("Welches E-Bike für Pendler?", m, "branded"), true);
});

Deno.test("variants shorter than 3 characters are ignored", () => {
  const m = buildMatcher([{ name: "Velowerk", domain: null, is_brand: true, variants: ["VW"] }]);
  assert.equal(findMentions("Ein VW ist kein Fahrrad.", m).length, 0);
});
