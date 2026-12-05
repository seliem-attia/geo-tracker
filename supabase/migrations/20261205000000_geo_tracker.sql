-- geo-tracker: schema for one brand.
--
-- Everything lives in `public` with a `geo_` prefix so it can sit next to an
-- existing project. Row Level Security is on and no policy is granted: only
-- the service role (the edge function, SQL editor) reads and writes. Add your
-- own policies if a dashboard should read with a user session.

-- ── Settings (exactly one row) ───────────────────────────────────────────
create table public.geo_settings (
  id               boolean primary key default true check (id),
  brand_domain     text not null default '',
  -- DataForSEO location (2276 Germany, 2040 Austria, 2756 Switzerland …)
  location_code    integer not null default 2276,
  language_code    text not null default 'de',
  engines          text[] not null default array['chatgpt','perplexity','claude','google-ai-overview'],
  chatgpt_model    text not null default 'gpt-5-mini',
  perplexity_model text not null default 'sonar',
  claude_model     text not null default 'claude-haiku-5-5',
  index_enabled    boolean not null default true,
  -- Answer engines do not answer the same question the same way twice. With
  -- more than one run per question the spread becomes a measured number
  -- (see geo_question_status.stable). Costs scale linearly.
  runs_per_question integer not null default 1 check (runs_per_question between 1 and 10),
  updated_at       timestamptz not null default now(),
  constraint geo_settings_engines_known check (
    engines <@ array['chatgpt','perplexity','claude','google-ai-overview'])
);
insert into public.geo_settings (id) values (true);

-- ── What we look for ─────────────────────────────────────────────────────
-- The brand (is_brand) and the competitors. `variants` are other spellings
-- that count as the same name ("Muster GmbH", "muster.de").
create table public.geo_entities (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  domain     text,
  is_brand   boolean not null default false,
  variants   text[] not null default '{}',
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index geo_entities_name_uq on public.geo_entities (lower(name));

-- The questions asked every run. `page_url` is the page meant to answer the
-- question; the tracker then reports whether an engine cites exactly that page.
-- `query_class`: 'branded' if the question names the brand, 'unbranded' if not.
-- Leave it NULL to have it detected from the brand name and its variants.
-- Branded questions are easy wins; unbranded ones are where buyers choose.
create table public.geo_questions (
  id          uuid primary key default gen_random_uuid(),
  question    text not null,
  page_url    text,
  query_class text check (query_class in ('branded','unbranded')),
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index geo_questions_question_uq on public.geo_questions (lower(question));

-- ── Runs and the job queue ───────────────────────────────────────────────
create table public.geo_runs (
  id          uuid primary key default gen_random_uuid(),
  ran_on      date not null default current_date,
  status      text not null default 'running'
              check (status in ('running','completed','failed')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  jobs_total  integer,
  jobs_done   integer,
  jobs_failed integer,
  cost        numeric,
  note        text
);
-- At most one running run.
create unique index geo_runs_one_running on public.geo_runs ((true)) where status = 'running';

create table public.geo_queue (
  id          uuid primary key default gen_random_uuid(),
  run_id      uuid not null references public.geo_runs (id) on delete cascade,
  ran_on      date not null,
  question_id uuid references public.geo_questions (id) on delete set null,
  question    text not null,
  engine      text not null,
  run_no      integer not null default 1,
  status      text not null default 'pending'
              check (status in ('pending','running','done','error')),
  attempts    integer not null default 0,
  cost        numeric not null default 0,
  error       text,
  claimed_at  timestamptz,
  finished_at timestamptz,
  created_at  timestamptz not null default now()
);
create index geo_queue_pending_idx on public.geo_queue (created_at) where status = 'pending';
create index geo_queue_run_idx on public.geo_queue (run_id);

-- ── Results ──────────────────────────────────────────────────────────────
-- `searched` is the validity flag: did the engine actually search the web for
-- this answer? An answer from training data alone cannot reflect new or
-- changed pages, so it is stored but not counted in the visibility rate.
-- NULL = not applicable (Google AI Overview is a search result by definition).
create table public.geo_responses (
  id           uuid primary key,
  run_id       uuid references public.geo_runs (id) on delete set null,
  ran_on       date not null,
  question_id  uuid references public.geo_questions (id) on delete set null,
  question     text not null,
  engine       text not null,
  run_no       integer not null default 1,
  branded      boolean not null default false,
  model        text,
  content      text not null default '',
  searched     boolean,
  has_answer   boolean not null default true,
  source_count integer not null default 0,
  cost         numeric,
  raw_json     jsonb,
  created_at   timestamptz not null default now()
);
create unique index geo_responses_day_uq on public.geo_responses (ran_on, lower(question), engine, run_no);
create index geo_responses_run_idx on public.geo_responses (run_id);

-- One row per entity found in an answer, plus one `mentioned = false` row for
-- the brand when it was checked and not found (so the rate has a denominator).
create table public.geo_mentions (
  id             uuid primary key default gen_random_uuid(),
  response_id    uuid not null references public.geo_responses (id) on delete cascade,
  name           text not null,
  domain         text,
  is_brand       boolean not null default false,
  mentioned      boolean not null default true,
  position       integer not null default 0,
  mentioned_text text,
  created_at     timestamptz not null default now()
);
create index geo_mentions_response_idx on public.geo_mentions (response_id);

create table public.geo_citations (
  id            uuid primary key default gen_random_uuid(),
  response_id   uuid not null references public.geo_responses (id) on delete cascade,
  url           text not null,
  domain        text,
  title         text,
  is_own_domain boolean not null default false,
  is_target_page boolean not null default false,
  created_at    timestamptz not null default now()
);
create index geo_citations_response_idx on public.geo_citations (response_id);

-- Second, independent source: the DataForSEO LLM Mentions index (a database
-- of recorded AI answers). It measures what is already indexed, not the
-- current answer to your question. Zero here means "not indexed yet", not
-- "invisible".
create table public.geo_index_snapshot (
  id               uuid primary key default gen_random_uuid(),
  ran_on           date not null,
  platform         text not null default 'google',
  target           text not null,
  mentions         integer not null default 0,
  ai_search_volume bigint not null default 0,
  created_at       timestamptz not null default now(),
  unique (ran_on, platform, target)
);

create table public.geo_index_sources (
  id               uuid primary key default gen_random_uuid(),
  ran_on           date not null,
  platform         text not null default 'google',
  domain           text not null,
  mentions         integer not null default 0,
  ai_search_volume bigint not null default 0,
  is_self          boolean not null default false,
  created_at       timestamptz not null default now(),
  unique (ran_on, platform, domain)
);

-- ── Views ────────────────────────────────────────────────────────────────
-- Visibility per run day and engine. The rate counts only valid answers:
-- the engine searched (or search is not applicable) and returned text. An
-- empty LLM answer is not a measurement. A question without an AI Overview
-- IS one ("Google shows no overview here") and counts as not visible.
-- Answers without a web search are listed separately instead of silently
-- counting as "not mentioned".
create view public.geo_visibility with (security_invoker = true) as
select r.ran_on,
       r.engine,
       count(*)::int                                                     as answers,
       count(*) filter (where r.searched is false)::int                  as answers_without_search,
       count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')))::int              as valid_answers,
       count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')) and b.hit)::int    as valid_with_brand,
       round(100.0 * count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')) and b.hit)
             / nullif(count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview'))), 0), 1) as brand_rate_pct,
       round(sum(r.cost), 4)                                             as cost
  from public.geo_responses r
  left join lateral (
    select true as hit from public.geo_mentions m
     where m.response_id = r.id and m.is_brand and m.mentioned
     limit 1) b on true
 group by r.ran_on, r.engine;

-- Same split, by question class. Compare unbranded against branded: a brand
-- that only shows up when it is named is not visible where buyers choose.
create view public.geo_visibility_by_class with (security_invoker = true) as
select r.ran_on,
       r.engine,
       case when r.branded then 'branded' else 'unbranded' end           as query_class,
       count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')))::int              as valid_answers,
       count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')) and b.hit)::int    as valid_with_brand,
       round(100.0 * count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview')) and b.hit)
             / nullif(count(*) filter (where (r.searched is not false and (r.has_answer or r.engine = 'google-ai-overview'))), 0), 1) as brand_rate_pct
  from public.geo_responses r
  left join lateral (
    select true as hit from public.geo_mentions m
     where m.response_id = r.id and m.is_brand and m.mentioned
     limit 1) b on true
 group by r.ran_on, r.engine, r.branded;

-- Latest run day per question and engine, over all repeats of that day:
-- how many runs mentioned the brand, cited the own domain, cited the target
-- page. `stable` is true when all valid runs agree on the brand mention.
create view public.geo_question_status with (security_invoker = true) as
with latest as (
  select lower(question) as qkey, engine, max(ran_on) as ran_on
    from public.geo_responses group by 1, 2
), per_run as (
  select r.*,
         exists (select 1 from public.geo_mentions m
                  where m.response_id = r.id and m.is_brand and m.mentioned) as mentioned,
         exists (select 1 from public.geo_citations c
                  where c.response_id = r.id and c.is_own_domain)          as own_cited,
         exists (select 1 from public.geo_citations c
                  where c.response_id = r.id and c.is_target_page)         as target_cited
    from public.geo_responses r
    join latest l on l.qkey = lower(r.question) and l.engine = r.engine and l.ran_on = r.ran_on
)
select min(p.question)                                              as question,
       (array_agg(q.page_url))[1]                                   as page_url,
       p.engine,
       p.ran_on,
       bool_or(p.branded)                                           as branded,
       count(*)::int                                                as runs,
       count(*) filter (where p.searched is false)::int             as runs_without_search,
       count(*) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview')))::int as valid_runs,
       count(*) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview')) and p.mentioned)::int    as brand_mentioned_runs,
       count(*) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview')) and p.own_cited)::int    as own_domain_cited_runs,
       count(*) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview')) and p.target_cited)::int as target_page_cited_runs,
       case when count(*) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview'))) = 0
            then null
            else count(distinct p.mentioned) filter (where (p.searched is not false and (p.has_answer or p.engine = 'google-ai-overview'))) <= 1
       end                                                          as stable
  from per_run p
  left join public.geo_questions q on q.id = p.question_id
 group by lower(p.question), p.engine, p.ran_on;

-- Share of question/engine pairs whose valid runs agreed. Only meaningful with
-- runs_per_question > 1.
create view public.geo_stability with (security_invoker = true) as
select ran_on, engine,
       count(*)::int                                  as pairs,
       count(*) filter (where valid_runs > 1)::int    as pairs_with_repeats,
       count(*) filter (where valid_runs > 1 and stable)::int as stable_pairs
  from public.geo_question_status
 group by ran_on, engine;

-- ── Queue functions (called by the edge function) ────────────────────────
create function public.geo_run_start(p_stale_minutes integer default 45)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  -- A run that never finished (killed worker) is released after a while,
  -- together with its open jobs: otherwise the workers of the next run would
  -- process them under the old run id.
  with stale as (
    update public.geo_runs
       set status = 'failed', finished_at = now(),
           note = coalesce(note || ' · ', '') || 'released after ' || p_stale_minutes || ' min'
     where status = 'running'
       and started_at < now() - make_interval(mins => p_stale_minutes)
    returning id)
  update public.geo_queue
     set status = 'error', error = 'run released as stale', finished_at = now()
   where run_id in (select id from stale) and status in ('pending','running');

  insert into public.geo_runs (status) values ('running')
  on conflict do nothing
  returning id into v_id;
  return v_id;
end $$;

create function public.geo_queue_claim(p_limit integer default 20)
returns setof public.geo_queue language sql security definer set search_path = '' as $$
  update public.geo_queue q
     set status = 'running', attempts = q.attempts + 1, claimed_at = now()
   where q.id in (
     select id from public.geo_queue
      where status = 'pending'
      order by created_at
      limit greatest(p_limit, 1)
      for update skip locked)
  returning q.*;
$$;

create function public.geo_queue_finish(
  p_id uuid, p_status text, p_cost numeric default 0,
  p_error text default null, p_max_attempts integer default 3)
returns text language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  if p_status = 'done' then
    v_status := 'done';
  elsif (select attempts from public.geo_queue where id = p_id) < p_max_attempts then
    v_status := 'pending';
  else
    v_status := 'error';
  end if;

  update public.geo_queue
     set status      = v_status,
         cost        = case when p_status = 'done' then p_cost else cost end,
         error       = case when p_status = 'done' then null else left(p_error, 500) end,
         claimed_at  = case when v_status = 'pending' then null else claimed_at end,
         finished_at = case when v_status in ('done','error') then now() else null end
   where id = p_id;
  return v_status;
end $$;

-- Frees jobs whose worker died. A job that has already used all attempts
-- (it keeps killing its worker) ends as 'error' instead of looping forever.
create function public.geo_queue_reclaim(p_stale_minutes integer default 8, p_max_attempts integer default 3)
returns integer language sql security definer set search_path = '' as $$
  with r as (
    update public.geo_queue
       set status      = case when attempts >= p_max_attempts then 'error' else 'pending' end,
           error       = case when attempts >= p_max_attempts then 'worker died on every attempt' else error end,
           finished_at = case when attempts >= p_max_attempts then now() else null end,
           claimed_at  = null
     where status = 'running'
       and claimed_at < now() - make_interval(mins => p_stale_minutes)
    returning 1)
  select count(*)::int from r;
$$;

-- Closes a run once its queue is drained. Race-safe: only touches a run that
-- is still running. A run with failed jobs ends as 'failed', never as
-- 'completed' with a remark somewhere in a text field.
create function public.geo_run_finalize(p_run uuid, p_note text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_pending int; v_running int; v_done int; v_failed int; v_cost numeric;
  v_status text; v_updated int;
begin
  select count(*) filter (where status = 'pending'),
         count(*) filter (where status = 'running'),
         count(*) filter (where status = 'done'),
         count(*) filter (where status = 'error'),
         coalesce(sum(cost), 0)
    into v_pending, v_running, v_done, v_failed, v_cost
    from public.geo_queue where run_id = p_run;

  if v_pending + v_running + v_done + v_failed = 0 then return 'empty'; end if;
  if v_pending + v_running > 0 then return 'open'; end if;

  v_status := case when v_failed > 0 then 'failed' else 'completed' end;
  update public.geo_runs
     set status = v_status, finished_at = now(),
         jobs_total = v_done + v_failed, jobs_done = v_done, jobs_failed = v_failed,
         cost = round(v_cost, 4), note = coalesce(p_note, note)
   where id = p_run and status = 'running';
  get diagnostics v_updated = row_count;
  return case when v_updated > 0 then v_status else 'already finished' end;
end $$;

-- ── Access ───────────────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['geo_settings','geo_entities','geo_questions','geo_runs','geo_queue',
                           'geo_responses','geo_mentions','geo_citations',
                           'geo_index_snapshot','geo_index_sources'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

revoke all on public.geo_visibility, public.geo_visibility_by_class, public.geo_question_status, public.geo_stability
  from anon, authenticated;
grant select on public.geo_visibility, public.geo_visibility_by_class, public.geo_question_status, public.geo_stability
  to service_role;

revoke execute on function
  public.geo_run_start(integer), public.geo_queue_claim(integer),
  public.geo_queue_finish(uuid, text, numeric, text, integer),
  public.geo_queue_reclaim(integer, integer), public.geo_run_finalize(uuid, text)
  from public, anon, authenticated;
grant execute on function
  public.geo_run_start(integer), public.geo_queue_claim(integer),
  public.geo_queue_finish(uuid, text, numeric, text, integer),
  public.geo_queue_reclaim(integer, integer), public.geo_run_finalize(uuid, text)
  to service_role;
