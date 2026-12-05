# geo-tracker

[![Ergebnisansicht mit Beispieldaten: Erwähnungsrate je Engine mit und ohne Markennamen, Wochenverlauf, Rangliste gegen Wettbewerber, meistzitierte Seiten und Stand je Frage](docs/screenshot.png)](docs/screenshot.png)

<sub>**Beispieldaten** für die erfundene Marke Velowerk. Das Bild zeigt, wie sich die Zahlen aus den `geo_`-Views
darstellen lassen. Eine Oberfläche gehört nicht zum Tracker; die Vorlage liegt in
[`docs/screenshot.html`](docs/screenshot.html).</sub>

Misst jede Woche, ob ChatGPT, Perplexity, Claude und Google AI Overviews deine Marke nennen und deine Seiten
zitieren, wenn jemand die Fragen deiner Kunden stellt. Läuft komplett auf Supabase (Edge Function + Postgres +
pg_cron), ohne eigenen Server. Die Abfragen laufen über [DataForSEO](https://dataforseo.com/).

_English summary below._

## Was dieser Tracker anders macht

Es gibt inzwischen einige Open-Source-Tracker für KI-Sichtbarkeit. Dieser hier ist aus der Arbeit für Kunden
im deutschsprachigen Raum entstanden und legt den Schwerpunkt auf **saubere Messung**:

1. **Antworten ohne Websuche zählen nicht.** Über die API darf ChatGPT im Web suchen, muss aber nicht. In einem
   echten Wochenlauf mit 81 Fragen (Dezember 2026) hat ChatGPT bei 48 nicht gesucht und nur aus Trainingsdaten
   geantwortet.
   Solche Antworten können neue oder geänderte Seiten gar nicht kennen. Der Tracker speichert sie, markiert sie
   (`searched = false`) und rechnet sie **nicht** in die Erwähnungsrate ein, statt sie still als „nicht genannt“
   zu zählen. Deshalb fragt der Tracker ChatGPT standardmäßig über die echte Oberfläche ab (siehe unten), Claude
   wird zur Suche gezwungen (`force_web_search`), Perplexity sucht immer. Leere Antworten
   zählen ebenfalls nicht. Zeigt Google zu einer Frage keinen AI Overview, ist das dagegen eine Messung: Die Marke
   ist dort nicht sichtbar.
2. **Index und Live-Messung bleiben getrennt.** Die Live-Abfrage beantwortet deine Fragen jede Woche neu. Der
   DataForSEO-LLM-Mentions-Index ist ein Archiv aufgezeichneter Antworten, das sich etwa monatlich erneuert.
   „0 im Index“ heißt „noch nicht im Index“, nicht „unsichtbar“.
3. **Jede Frage gehört zu einer Seite.** Zu jeder Frage kannst du die Seite hinterlegen, die sie beantworten
   soll. Der Tracker zeigt dann, ob eine Engine genau diese Seite zitiert, nicht nur irgendeine Seite deiner
   Domain.
4. **Markenerkennung ohne Sprachmodell.** Namen werden per Wortvergleich gefunden (Unicode-fest, also auch neben
   Umlauten). Das ist billig, bei jedem Lauf gleich und erfindet keine Treffer.
5. **Läufe enden ehrlich.** Jede Abfrage ist ein Job in einer Warteschlange. Schlägt ein Job dreimal fehl, endet
   der Lauf als `failed`, nicht als `completed` mit einer Fußnote.
6. **Fragen mit und ohne Markennamen getrennt.** „Was ist Velowerk?“ gewinnt eine Marke fast immer, „Welches
   E-Bike für Pendler?“ ist die Frage, bei der Käufer entscheiden. Der Tracker erkennt Fragen mit Markennamen
   selbst (`branded`) und wertet beide Gruppen getrennt aus, damit leichte Treffer die Quote nicht schönen.
7. **Schwankung wird gemessen statt ignoriert.** Dieselbe Frage bekommt nicht zweimal dieselbe Antwort. In einem
   eigenen Audit (12 Fragen, je 5 gleiche Läufe) ging bei 8 von 12 Fragen das Ergebnis mal so, mal so aus. Mit
   `runs_per_question` stellst du jede Frage mehrfach und siehst je Frage, wie oft die Marke genannt wurde und ob
   die Läufe übereinstimmen.
8. **Für DACH gebaut.** Standort und Sprache stellst du ein (Deutschland, Österreich, Schweiz). Ohne Land sucht
   die API von einem Server außerhalb deines Markts, und deutsche Fragen kommen teils in anderer Sprache zurück.

## So wird gemessen

| Engine             | Abfrage über DataForSEO                                           | Websuche          | ≈ Kosten je Frage¹ |
| ------------------ | ----------------------------------------------------------------- | ----------------- | ------------------ |
| ChatGPT            | `chat_gpt/llm_scraper/live/advanced`: chatgpt.com im Suchmodus    | angefordert       | $0,003             |
| Perplexity         | `perplexity/llm_responses/live`, Modell `sonar`                   | immer             | $0,006             |
| Claude             | `claude/llm_responses/live`, Modell `claude-haiku-5-5`            | erzwungen         | $0,013             |
| Google AI Overview | `serp/google/organic/live/advanced` mit `load_async_ai_overview` | –                 | $0,003             |
| Index (optional)   | `llm_mentions/target_metrics/live`, einmal pro Lauf               | –                 | ≈ $0,10            |

¹ Gemessen im Dezember 2026. DataForSEO-Preise können sich ändern. Alle vier Engines zusammen kosten ≈ $0,025 je
Frage. Rechenbeispiel: 80 Fragen ≈ $2,00 pro Woche.

**ChatGPT: Oberfläche statt API.** Standardmäßig (`chatgpt_mode = 'web'`) holt der Tracker die Antwort, die
chatgpt.com im Suchmodus zeigt, mit dem Modell, das dort gerade läuft, und den Quellen, auf die sich die Antwort
stützt. Das ist näher an dem, was Käufer sehen, und günstiger als das API-Modell mit Websuche (≈ $0,015). Mit
`chatgpt_mode = 'api'` fragt er stattdessen das API-Modell `chatgpt_model` ab, etwa zum Vergleich. Mit `runs_per_question = 3` entsprechend das Dreifache. Supabase selbst bleibt dabei im Gratis-Tarif.

## Aufbau

```
supabase/
  migrations/…_geo_tracker.sql   Tabellen, Views, Warteschlangen-Funktionen (alles mit Präfix geo_)
  functions/geo-tracker/         Edge Function (Deno)
    lib/engines.ts               eine Frage an eine Engine
    lib/dataforseo.ts            DataForSEO-Client mit Timeout und Wiederholung
    lib/db.ts                    Zugriff auf die Datenbank (Service Role)
    lib/parse.ts                 Antworten, Quellen, Gültigkeit (searched)
    lib/mentions.ts              Marken und Wettbewerber finden
    lib/citations.ts             eigene Domain, Zielseite
    lib/llm-index.ts             zweite Quelle: LLM-Mentions-Index
  setup/cron.sql                 wöchentlicher Lauf und Selbstheilung (einmalig ausführen)
  setup/example.sql              Beispiel mit einer erfundenen Firma
tests/                           Deno-Tests und SQL-Tests
scripts/check-private.sh         Schutz gegen versehentlich veröffentlichte Daten
```

Ein Lauf: `dispatch` legt für jede Frage × Engine einen Job an und liest den Index. Drei `worker` arbeiten die
Warteschlange in Zeitscheiben ab (eine Edge-Function-Ausführung wird nach 150 s beendet) und übergeben an den
nächsten Aufruf. `resume` läuft alle 10 Minuten, gibt hängende Jobs frei und schließt fertige Läufe ab.

## Einrichten

Voraussetzungen: ein Supabase-Projekt, die [Supabase CLI](https://supabase.com/docs/guides/cli) und ein
DataForSEO-Konto.

```bash
git clone https://github.com/seliem-attia/geo-tracker && cd geo-tracker
supabase init                                       # legt supabase/config.toml an, Migrationen bleiben
supabase link --project-ref <project-ref>
supabase db push                                    # Tabellen und Funktionen anlegen

cp supabase/functions/.env.example supabase/functions/.env   # Werte eintragen
supabase secrets set --env-file supabase/functions/.env
supabase functions deploy geo-tracker --no-verify-jwt        # Zugriff nur mit x-cron-secret
```

Danach im SQL-Editor:

1. `supabase/setup/example.sql` als Vorlage nehmen: Domain, Marke, Wettbewerber und Fragen eintragen.
2. `supabase/setup/cron.sql` mit deinen Werten ausführen (Extensions `pg_cron` und `pg_net` aktivieren).

Erst einmal testen, ohne etwas zu schreiben:

```bash
curl -s -X POST "https://<project-ref>.supabase.co/functions/v1/geo-tracker" \
  -H "x-cron-secret: $GEO_CRON_SECRET" -H "Content-Type: application/json" \
  -d '{"mode":"probe","engine":"chatgpt","question":"Welches E-Bike eignet sich für Pendler?"}'
```

Die Antwort zeigt Modell, Kosten, `searched`, Anzahl Quellen und gefundene Namen. Einen echten Lauf startest du
mit `{"mode":"dispatch"}`.

## Auswerten

[![Mögliche Produktansicht mit Beispieldaten: Kennzahl-Kacheln, Nennungsrate je Assistent mit 95-%-Bereich, Wochenverlauf, Rangliste gegen Wettbewerber, meistzitierte eigene Seiten und Stand je Frage](docs/dashboard.png)](docs/dashboard.png)

<sub>**Beispieldaten**, erfundene Marke Velowerk. So kann eine helle Produktansicht auf denselben Tabellen aussehen:
nur gültige Antworten zählen, Antworten ohne Websuche stehen getrennt daneben. Vorlage:
[`docs/dashboard.html`](docs/dashboard.html).</sub>

Erwähnungsrate je Engine und Lauf, nur gültige Antworten:

```sql
select ran_on, engine, valid_with_brand, valid_answers, brand_rate_pct, answers_without_search, cost
  from geo_visibility order by ran_on desc, engine;
```

Stand je Frage: genannt, eigene Domain zitiert, Zielseite zitiert?

```sql
select question, engine, branded, runs, brand_mentioned_runs, own_domain_cited_runs,
       target_page_cited_runs, runs_without_search, stable
  from geo_question_status order by question, engine;
```

Fragen ohne Markennamen gegen Fragen mit Markennamen:

```sql
select ran_on, engine, query_class, valid_with_brand, valid_answers, brand_rate_pct
  from geo_visibility_by_class order by ran_on desc, engine, query_class;
```

Wie stabil sind die Antworten (nur mit `runs_per_question` > 1)?

```sql
select ran_on, engine, stable_pairs, pairs_with_repeats from geo_stability order by ran_on desc, engine;
```

Welche Domains zitieren die Engines statt deiner?

```sql
select c.domain, count(*) as citations
  from geo_citations c join geo_responses r on r.id = c.response_id
 where r.ran_on = (select max(ran_on) from geo_responses) and not c.is_own_domain
 group by 1 order by 2 desc limit 20;
```

Alle Tabellen haben Row Level Security ohne Freigaben: Lesen und Schreiben geht nur mit dem Service-Role-Key.
Für ein Dashboard mit Nutzer-Login legst du eigene Policies an.

## Bekannte Grenzen

- **Ein Lauf ist eine Stichprobe.** Antworten schwanken von Lauf zu Lauf, mit Websuche zusätzlich, weil jedes
  Mal andere Seiten gefunden werden können. Bei einem Lauf pro Woche ist eine einzelne Woche kein Trend. Für
  belastbare Aussagen `runs_per_question` erhöhen; die Kosten steigen im selben Verhältnis.

- **Perplexity und Claude über die API.** ChatGPT und Google AI Overview sind die echten Oberflächen. Perplexity
  und Claude werden über ihre APIs abgefragt; was ein Nutzer in deren Apps sieht, kann abweichen.
- Gemini, Copilot und Google AI Mode fehlen noch.
- Wettbewerber werden nur erkannt, wenn sie in `geo_entities` stehen.
- Keine Stimmungsauswertung (positiv/negativ).
- Der LLM-Mentions-Index deckt für deutsche Standorte nur Google AI Overviews ab.

## Geplant

- Gemini über den DataForSEO LLM Scraper (echte Oberfläche), und für ChatGPT der direkte Vergleich API gegen
  Oberfläche je Frage.
- Ein schlankes Dashboard.
- Wettbewerber aus den Antworten vorschlagen statt nur vorgegebene zu suchen.

## Entwickeln

```bash
deno fmt --check && deno lint && deno test --allow-read
./scripts/test-schema.sh postgresql://postgres@localhost:5432/postgres   # leere Test-Datenbank
./scripts/install-hooks.sh   # Pre-Push-Prüfung auf private Daten (Sperrliste außerhalb des Repos)
```

## Lizenz und Autor

[AGPL-3.0](LICENSE). Du darfst den Tracker nutzen, ändern und weitergeben. Wer ihn als Dienst für andere
betreibt, muss seine Änderungen ebenfalls offenlegen.

Gebaut von Seliem Attia: SEO und Sichtbarkeit in KI-Suchen.

---

## English summary

`geo-tracker` checks every week whether ChatGPT, Perplexity, Claude and Google AI Overviews mention your brand
and cite your pages for the questions your customers ask. It runs entirely on Supabase (Edge Function, Postgres,
pg_cron) with DataForSEO as data source, no server of your own. The image at the top uses sample data for a
fictional brand and shows one way to present what the `geo_` views return; the tracker itself ships no UI.

What sets it apart: answers given without a web search are flagged and excluded from the visibility rate instead
of counting as "not mentioned"; the live measurement and the LLM Mentions index are kept apart; every question
can be tied to the page meant to answer it; brand detection is a deterministic word match, no LLM; runs with
failed jobs end as `failed`; location and language are configurable for German-speaking markets.

Setup: `supabase db push`, set `DATAFORSEO_AUTH` and `GEO_CRON_SECRET`, deploy the function, then run
`supabase/setup/example.sql` (adapted) and `supabase/setup/cron.sql`. License: AGPL-3.0.
