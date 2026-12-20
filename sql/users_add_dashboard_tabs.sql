-- Per-tab access to admin-dashboard.html. Run once in Supabase -> SQL Editor.
-- Idempotent. Adds a 'custom' dashboard_view whose visible tabs are listed in
-- dashboard_tabs (keys: requests, content, studio, promos, hotproducts,
-- departments, postingcal, seo, creativestrategy).

alter table users
  add column if not exists dashboard_tabs text[] not null default '{}';

alter table users
  drop constraint if exists users_dashboard_view_check;

alter table users
  add constraint users_dashboard_view_check
  check (dashboard_view in ('none', 'studio_only', 'custom', 'full'));
