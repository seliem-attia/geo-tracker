-- ChatGPT as users see it.
--
-- 'web' (default): the real chatgpt.com answer in search mode, through the
--   DataForSEO LLM Scraper. Cheaper than the API model with web search and
--   closer to what a buyer sees.
-- 'api': the API model (chatgpt_model) with optional web search, kept for
--   comparison and for markets the scraper does not cover.
alter table public.geo_settings
  add column chatgpt_mode text not null default 'web' check (chatgpt_mode in ('web','api'));
