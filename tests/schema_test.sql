-- SQL tests for the queue and the visibility view. Runs in one transaction
-- and rolls back. Fictional data only.
begin;

set local role service_role;

insert into public.geo_entities (name, domain, is_brand, variants)
values ('Velowerk', 'velowerk.example', true, '{"velowerk.example"}'),
       ('Radhaus Nord', 'radhaus.example', false, '{}');
insert into public.geo_questions (question, page_url)
values ('Welches E-Bike für Pendler?', 'https://velowerk.example/ratgeber/pendler');

-- Only one running run at a time.
do $$
declare a uuid; b uuid;
begin
  a := public.geo_run_start();
  b := public.geo_run_start();
  assert a is not null, 'first run should start';
  assert b is null, 'second run must not start while one is running';
end $$;

-- Queue: claim, retry, give up after max attempts, finalize as failed.
do $$
declare run uuid; j1 uuid; j2 uuid; st text; claimed int;
begin
  select id into run from public.geo_runs where status = 'running';
  insert into public.geo_queue (run_id, ran_on, question, engine)
  values (run, current_date, 'Welches E-Bike für Pendler?', 'chatgpt') returning id into j1;
  insert into public.geo_queue (run_id, ran_on, question, engine)
  values (run, current_date, 'Welches E-Bike für Pendler?', 'claude') returning id into j2;

  select count(*) into claimed from public.geo_queue_claim(10);
  assert claimed = 2, 'both jobs should be claimed';
  select count(*) into claimed from public.geo_queue_claim(10);
  assert claimed = 0, 'running jobs must not be claimed twice';

  st := public.geo_queue_finish(j1, 'done', 0.01);
  assert st = 'done';
  st := public.geo_queue_finish(j2, 'error', 0, 'boom', 1);
  assert st = 'error', 'attempt limit reached -> error';

  assert public.geo_run_finalize(run) = 'failed', 'a run with a failed job ends as failed';
  assert public.geo_run_finalize(run) = 'already finished';
end $$;

-- Visibility: an answer without web search is not counted in the rate.
do $$
declare r1 uuid := gen_random_uuid(); r2 uuid := gen_random_uuid(); r3 uuid := gen_random_uuid();
        v record;
begin
  insert into public.geo_responses (id, ran_on, question, engine, searched, content)
  values (r1, '2026-12-03', 'Frage A', 'chatgpt', true,  'Velowerk ist gut'),
         (r2, '2026-12-03', 'Frage B', 'chatgpt', true,  'Radhaus Nord'),
         (r3, '2026-12-03', 'Frage C', 'chatgpt', false, 'ohne Suche');
  insert into public.geo_mentions (response_id, name, is_brand, mentioned, position)
  values (r1, 'Velowerk', true, true, 1),
         (r2, 'Velowerk', true, false, 0),
         (r3, 'Velowerk', true, false, 0);
  select * into v from public.geo_visibility where ran_on = '2026-12-03' and engine = 'chatgpt';
  assert v.answers = 3, 'three answers';
  assert v.answers_without_search = 1, 'one answer without search';
  assert v.valid_answers = 2, 'two valid answers';
  assert v.brand_rate_pct = 50.0, format('rate over valid answers should be 50, got %s', v.brand_rate_pct);
end $$;

-- Question class and repeats: two runs of the same question that disagree are
-- not stable; the class split counts branded and unbranded separately.
do $$
declare a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid();
        st record; cls record; stab record;
begin
  insert into public.geo_responses (id, ran_on, question, engine, run_no, branded, searched, content)
  values (a1, '2026-12-10', 'Bestes E-Bike?', 'perplexity', 1, false, true, 'Velowerk'),
         (a2, '2026-12-10', 'Bestes E-Bike?', 'perplexity', 2, false, true, 'Radhaus Nord'),
         (b1, '2026-12-10', 'Was ist Velowerk?', 'perplexity', 1, true, true, 'Velowerk');
  insert into public.geo_mentions (response_id, name, is_brand, mentioned, position)
  values (a1, 'Velowerk', true, true, 1),
         (a2, 'Velowerk', true, false, 0),
         (b1, 'Velowerk', true, true, 1);

  select * into st from public.geo_question_status where question = 'Bestes E-Bike?' and engine = 'perplexity';
  assert st.runs = 2 and st.brand_mentioned_runs = 1, 'two runs, one with the brand';
  assert st.stable = false, 'disagreeing runs are not stable';

  select * into cls from public.geo_visibility_by_class
   where ran_on = '2026-12-10' and engine = 'perplexity' and query_class = 'unbranded';
  assert cls.valid_answers = 2 and cls.brand_rate_pct = 50.0, 'unbranded: 1 of 2';
  select * into cls from public.geo_visibility_by_class
   where ran_on = '2026-12-10' and engine = 'perplexity' and query_class = 'branded';
  assert cls.brand_rate_pct = 100.0, 'branded: 1 of 1';

  select * into stab from public.geo_stability where ran_on = '2026-12-10' and engine = 'perplexity';
  assert stab.pairs_with_repeats = 1 and stab.stable_pairs = 0, 'one repeated pair, not stable';
end $$;

-- Reviewer fixes: stale run releases its jobs, reclaim caps attempts, an empty
-- LLM answer is not counted, no valid run means stability unknown.
do $$
declare old uuid; j uuid; n int; r1 uuid := gen_random_uuid(); r2 uuid := gen_random_uuid(); st record; v record;
begin
  insert into public.geo_runs (status, started_at) values ('running', now() - interval '2 hours') returning id into old;
  insert into public.geo_queue (run_id, ran_on, question, engine) values (old, current_date, 'Alt', 'chatgpt');
  assert public.geo_run_start() is not null, 'stale run is released, new one starts';
  select count(*) into n from public.geo_queue where run_id = old and status = 'pending';
  assert n = 0, 'open jobs of the stale run are closed';

  insert into public.geo_queue (run_id, ran_on, question, engine, status, attempts, claimed_at)
  values ((select id from public.geo_runs where status = 'running'), current_date, 'Hängt', 'claude', 'running', 3,
          now() - interval '1 hour') returning id into j;
  perform public.geo_queue_reclaim(8, 3);
  assert (select status from public.geo_queue where id = j) = 'error', 'job out of attempts ends as error';

  insert into public.geo_responses (id, ran_on, question, engine, searched, has_answer, content)
  values (r1, '2026-12-20', 'Leer', 'chatgpt', true, false, ''),
         (r2, '2026-12-20', 'Ohne Suche', 'chatgpt', false, true, 'Velowerk');
  select * into v from public.geo_visibility where ran_on = '2026-12-20' and engine = 'chatgpt';
  assert v.valid_answers = 0, 'empty answer and answer without search are both not valid';
  select * into st from public.geo_question_status where question = 'Ohne Suche';
  assert st.stable is null and st.valid_runs = 0, 'no valid run -> stability unknown';
end $$;

-- anon must not read anything.
reset role;
do $$ begin
  assert not has_table_privilege('anon', 'public.geo_responses', 'select'), 'anon must not read responses';
  assert not has_function_privilege('anon', 'public.geo_queue_claim(integer)', 'execute'), 'anon must not claim jobs';
end $$;

rollback;
