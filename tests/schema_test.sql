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

-- anon must not read anything.
reset role;
do $$ begin
  assert not has_table_privilege('anon', 'public.geo_responses', 'select'), 'anon must not read responses';
  assert not has_function_privilege('anon', 'public.geo_queue_claim(integer)', 'execute'), 'anon must not claim jobs';
end $$;

rollback;
