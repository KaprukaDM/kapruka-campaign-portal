-- Scout partner leads — shops the Codex product scout discovers while exploring.
-- Run once in Supabase → SQL Editor. Safe to re-run.
--
-- Each row is one website: its address and contact details, so the team can
-- approach it as a supplier / partner. Shown on Hot Products → 🤝 Partners.

create table if not exists scout_partner_leads (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz,
  site_host      text not null unique,          -- e.g. omini.lk (no www)
  site_url       text not null,
  business_name  text,
  contact_phone  text,
  contact_email  text,
  notes          text,                          -- what they sell / why they look interesting
  status         text not null default 'new'    -- new · contacted · partner · declined
);

create index if not exists idx_scout_partner_leads_status on scout_partner_leads (status, created_at desc);

-- Same access model as hot_products (the portal talks to it with the anon key).
alter table scout_partner_leads disable row level security;
grant select, insert, update, delete on scout_partner_leads to anon, authenticated;
