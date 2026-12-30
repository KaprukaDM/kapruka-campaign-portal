-- Adds the remaining hosted staff tools (pricelens.lanka.info) to the grantable
-- tools list so they appear in admin-dashboard -> User Management (#users) and
-- can be granted per user. Run once in Supabase -> SQL Editor. Idempotent.
-- admin/superadmin can open all of them without a grant; a plain `user` needs
-- an explicit grant. The matching open-links live in functions/api/unlock-tool.js
-- and the homepage cards in index.html (added 2026-12-30).
insert into tools (key, label) values
  ('tharushi',          'Tharushi (routines tracker)'),
  ('metafix',           'SEO Fix Dashboard'),
  ('backlinks',         'Backlink Manager'),
  ('opportunity',       'Opportunity Tool'),
  ('searcheverywhere',  'Search Everywhere (rank tracker)'),
  ('pc-followup',       'Partner Follow-up'),
  ('reputation',        'Social Listening'),
  ('complaints',        'Complaints Dashboard'),
  ('fbpost',            'Post to Sales Monitor'),
  ('partnerpromotion',  'Partner Promo Tool')
on conflict (key) do nothing;
