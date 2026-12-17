-- Adds the four pricelens.lanka.info tools that now sit behind the portal login
-- (VPS gate, see portal-gate/). Run once in Supabase -> SQL Editor. Idempotent.
-- After this they appear in User Management so access can be granted per user.
-- admin/superadmin can open all of them without a grant.
insert into tools (key, label) values
  ('ashadi',       'Ashadi'),
  ('sithiji',      'Sithiji'),
  ('facebook-ads', 'Facebook Ads Tool'),
  ('posting',      'Social Poster')
on conflict (key) do nothing;
