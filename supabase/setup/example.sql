-- Example setup for a fictional bike shop. Replace with your own brand,
-- competitors and questions. Run in the SQL editor.

update public.geo_settings
   set brand_domain  = 'velowerk.example',
       location_code = 2276,   -- Germany (2040 Austria, 2756 Switzerland)
       language_code = 'de';

insert into public.geo_entities (name, domain, is_brand, variants) values
  ('Velowerk',     'velowerk.example', true,  '{"velowerk.example"}'),
  ('Radhaus Nord', 'radhaus.example',  false, '{}'),
  ('Pedalpunkt',   'pedalpunkt.example', false, '{}');

-- Ask what your customers would ask. page_url = the page meant to answer it.
insert into public.geo_questions (question, page_url) values
  ('Welches E-Bike eignet sich für Pendler bis 30 km?', 'https://velowerk.example/ratgeber/pendler-e-bike'),
  ('Wie lange hält ein E-Bike-Akku?',                   'https://velowerk.example/ratgeber/akku-lebensdauer'),
  ('Was kostet eine Fahrrad-Inspektion?',               'https://velowerk.example/service/inspektion'),
  ('Lohnt sich Fahrrad-Leasing für Selbstständige?',    null);
