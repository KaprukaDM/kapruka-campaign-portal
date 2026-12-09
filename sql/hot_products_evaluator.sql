-- Hot Products evaluator — adds the score + review workflow columns.
-- Run once in Supabase → SQL Editor (after sql/hot_products.sql and
-- sql/hot_products_prices.sql). Idempotent.
--
-- Flow: a suggestion lands as hot_status = 'new' → the evaluator scores it
-- (0–100) → score >= 70 goes to 'review', lower goes to 'not_hot' → a person
-- approves it to 'hot' (or rejects it to 'not_hot'). Nothing is ever deleted.

alter table hot_products
  add column if not exists hot_status      text default 'new',   -- new | review | hot | not_hot
  add column if not exists eval_score      int,                  -- 0–100
  add column if not exists eval_scores     jsonb,                -- {unique, problem, innovative, wow, novelty, sourceable} each 0–10
  add column if not exists eval_reasons    jsonb,                -- same keys → one-line reason each
  add column if not exists eval_summary    text,                 -- one-line verdict
  add column if not exists eval_ordinary   boolean,              -- true when the evaluator judged it an ordinary product
  add column if not exists eval_overridden boolean default false,-- true when a person changed the AI scores
  add column if not exists image_url       text,
  add column if not exists sourcing_hint   text,                 -- e.g. "Pettah / local importer"
  add column if not exists evaluated_at    timestamptz,
  add column if not exists decided_at      timestamptz;

-- Rows that already have a Kapruka listing were effectively approved.
update hot_products set hot_status = 'hot'
 where listed = true and (hot_status is null or hot_status = 'new');

-- Everything else starts unscored.
update hot_products set hot_status = 'new' where hot_status is null;

create index if not exists hot_products_status_score_idx
  on hot_products (hot_status, eval_score desc);

-- Scheduled Daraz scan (scripts/hot-product-scan.mjs): where a row came from.
alter table hot_products
  add column if not exists source      text,     -- 'daraz_scan' for scanner finds, null for manual suggestions
  add column if not exists source_meta jsonb;    -- {sold, rating, reviews, keyword, location}
