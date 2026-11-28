-- The partner list starts empty.
--
-- 002_family_transition.sql put six named businesses into `partners` as prospects. Nobody entered them, so every
-- new database opened HQ with a partner list of its own invention. This removes each of those rows, but only where
-- it is still exactly as it was seeded and no lead ever came through its link. A row whose status, name, category,
-- contact or notes were changed, or that has an inquiry, is the owner's and stays. Applied once: a partner added
-- later under one of these short names stays too.
delete from public.partners p
using (values
  ('aroundtheclock', 'Around the Clock (senior placement)',  'placement'),
  ('rosewood',       'Rosewood',                             'senior_community'),
  ('besp',           'Bakersfield Estate Sale Professionals', 'estate_sale'),
  ('kernfiduciary',  'Kern Fiduciary Services',              'fiduciary'),
  ('botti',          'Botti Law Group',                      'elder_law'),
  ('cem',            'Complete Estate Management',           'estate_sale')
) as seeded (slug, name, category)
where p.slug = seeded.slug
  and p.name = seeded.name
  and p.category = seeded.category
  and p.status = 'prospect'
  and p.contact_name is null
  and p.contact_phone is null
  and p.contact_email is null
  and p.notes is null
  and p.last_touch_at is null
  and not exists (select 1 from public.leads l where l.ref_partner = p.slug);
