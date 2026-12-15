-- Module 31: CRM (Customer Relationship Management)
--   Client Assignment becomes CRM. Every buyer and consignor now has one customer profile:
--   personal details, birthday, chat link (Meta Business Suite / Messenger / IG), VIP tier,
--   lifetime spend, wishlist, relationship notes, follow-up tasks, contact log and files.
--
--   Profiles are created and linked automatically:
--     - a new inquiry, consignor or recorded sale is matched to an existing customer by phone or email,
--       or a new customer is created;
--     - existing inquiries, consignors and sales are linked once when this script runs.
--   Wishlist: when a matching item is RECEIVED at the store (before it is photographed, priced and posted),
--   or a reserved item comes back on sale, the system records a match. The customer's assigned associate,
--   managers and the owner see it in the notification bell so they can tell the customer early.
--
--   Who can use the CRM: Super Admin, Manager, Sales Associate (Row Level Security below).

begin;

-- ------------------------------------------------------------ 1. Settings (VIP tiers by lifetime spend)
insert into public.app_settings (key, value) values
  ('crm_vip_silver', '500000'),
  ('crm_vip_gold', '1000000'),
  ('crm_vip_platinum', '3000000')
on conflict (key) do nothing;

-- ------------------------------------------------------------ 2. Helpers
-- Same phone rule as the website: spaces and dashes removed, +63 / 63 written as 0.
create function public.phone_key(v text) returns text
language sql immutable as $$
  select case
    when v is null or btrim(v) = '' then null
    else regexp_replace(
           regexp_replace(regexp_replace(v, '[^0-9+]', '', 'g'), '^\+?63', '0'),
           '[^0-9]', '', 'g')
  end
$$;

create function public.is_crm_user() returns boolean
language sql stable security definer set search_path = public as $$
  select public.has_role(array['super_admin','manager','sales_associate']::public.user_role[])
$$;

create function public.setting_amount(k text, fallback numeric) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((select nullif(regexp_replace(value, '[^0-9.]', '', 'g'), '')::numeric
                   from public.app_settings where key = k), fallback)
$$;

-- ------------------------------------------------------------ 3. Customers
create sequence public.customer_code_seq start 1001;

create table public.customers (
  id uuid primary key default gen_random_uuid(),
  customer_code text unique not null default ('CUS-' || nextval('public.customer_code_seq')::text),
  full_name text not null check (public.is_valid_person_name(full_name)),
  phone text check (public.is_valid_ph_mobile(phone)),
  phone_key text generated always as (public.phone_key(phone)) stored,
  email text check (public.is_valid_email(email)),
  email_key text generated always as (lower(btrim(email))) stored,
  birthday date check (birthday is null or birthday between date '1900-01-01' and date '2100-01-01'),
  address text check (address is null or length(btrim(address)) between 5 and 300),
  social_platform text check (social_platform in ('instagram','facebook','tiktok','whatsapp','other')),
  social_handle text check (social_handle is null or length(btrim(social_handle)) between 2 and 100),
  chat_link text check (chat_link is null or (chat_link ~ '^https://' and length(chat_link) <= 500)),
  whatsapp_number text check (public.is_valid_ph_mobile(whatsapp_number)),
  customer_type text not null default 'buyer' check (customer_type in ('buyer','consignor','both')),
  vip_tier_override text check (vip_tier_override in ('Regular','Silver','Gold','Platinum')),
  assigned_associate_id uuid references public.profiles(id),
  consignor_id uuid unique references public.consignors(id),
  source_channel text,
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index customers_phone_key_idx on public.customers (phone_key);
create index customers_email_key_idx on public.customers (email_key);
create index customers_associate_idx on public.customers (assigned_associate_id);

alter table public.customers enable row level security;

create policy "CRM users can view customers" on public.customers for select using (public.is_crm_user());
create policy "CRM users can add customers" on public.customers for insert with check (public.is_crm_user());
create policy "CRM users can update customers" on public.customers for update using (public.is_crm_user());

create function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger customers_touch before update on public.customers
  for each row execute function public.touch_updated_at();

-- Links to the records that already exist
alter table public.inquiries add column customer_id uuid references public.customers(id);
alter table public.sales_transactions add column customer_id uuid references public.customers(id);
create index inquiries_customer_idx on public.inquiries (customer_id);
create index sales_customer_idx on public.sales_transactions (customer_id);
create index if not exists consignment_items_consignor_idx on public.consignment_items (consignor_id);

-- ------------------------------------------------------------ 4. Find or create a customer (used by the triggers)
-- Matches by phone first, then email. Never blocks the original save: if the details can't make a
-- valid customer (for example an unusual name from an online order), it simply returns null.
create function public.find_or_create_customer(
  p_name text, p_phone text, p_email text, p_type text,
  p_associate uuid default null, p_channel text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  found_id uuid;
  found_type text;
begin
  if public.phone_key(p_phone) is not null then
    select id, customer_type into found_id, found_type from public.customers
    where phone_key = public.phone_key(p_phone) order by created_at limit 1;
  end if;
  if found_id is null and nullif(lower(btrim(p_email)), '') is not null then
    select id, customer_type into found_id, found_type from public.customers
    where email_key = lower(btrim(p_email)) order by created_at limit 1;
  end if;

  if found_id is not null then
    update public.customers set
      customer_type = case when found_type = p_type or found_type = 'both' then found_type else 'both' end,
      phone = coalesce(phone, nullif(btrim(p_phone), '')),
      email = coalesce(email, nullif(btrim(p_email), '')),
      assigned_associate_id = coalesce(assigned_associate_id, p_associate)
    where id = found_id;
    return found_id;
  end if;

  if p_name is null or btrim(p_name) = '' then return null; end if;

  begin
    insert into public.customers (full_name, phone, email, customer_type, assigned_associate_id, source_channel, created_by)
    values (btrim(p_name), nullif(btrim(p_phone), ''), nullif(btrim(p_email), ''), p_type, p_associate, p_channel, auth.uid())
    returning id into found_id;
  exception when check_violation or unique_violation then
    -- Details that don't pass the customer rules: keep the original record, just don't link it.
    begin
      insert into public.customers (full_name, customer_type, assigned_associate_id, source_channel, created_by)
      values (btrim(p_name), p_type, p_associate, p_channel, auth.uid())
      returning id into found_id;
    exception when others then
      return null;
    end;
  end;
  return found_id;
end;
$$;

revoke execute on function public.find_or_create_customer(text, text, text, text, uuid, text) from public, anon, authenticated;

-- New inquiry -> customer. Named so it runs after prepare_inquiry_trigger (which picks the associate).
create function public.set_inquiry_customer() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.customer_id is null then
    new.customer_id := public.find_or_create_customer(
      new.client_name, new.client_phone, new.client_email, new.client_role,
      new.assigned_associate_id, new.inquiry_channel);
  end if;
  return new;
end;
$$;

create trigger set_inquiry_customer_trigger
  before insert on public.inquiries
  for each row execute function public.set_inquiry_customer();

-- New or edited consignor -> customer (one customer per consignor record)
create function public.link_consignor_customer() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cid uuid;
begin
  if exists (select 1 from public.customers where consignor_id = new.id) then
    return new;
  end if;
  cid := public.find_or_create_customer(new.full_name, new.phone, new.email, 'consignor');
  if cid is not null then
    update public.customers set consignor_id = new.id
    where id = cid and consignor_id is null;
  end if;
  return new;
end;
$$;

create trigger link_consignor_customer_trigger
  after insert or update of phone, email on public.consignors
  for each row execute function public.link_consignor_customer();

-- Recorded sale -> buyer's customer profile (feeds lifetime spend and orders)
create function public.set_sale_customer() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.customer_id is null and new.buyer_name is not null then
    new.customer_id := public.find_or_create_customer(new.buyer_name, new.buyer_phone, null, 'buyer', new.sales_associate_id, new.sale_channel);
  end if;
  return new;
end;
$$;

create trigger set_sale_customer_trigger
  before insert on public.sales_transactions
  for each row execute function public.set_sale_customer();

-- ------------------------------------------------------------ 5. Wishlist
create table public.customer_wishlist (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  inquiry_id uuid references public.inquiries(id),
  brand text not null check (public.is_valid_item_text(brand)),
  model text check (public.is_valid_item_text(model)),
  color text check (public.is_valid_item_text(color)),
  category text check (category is null or length(btrim(category)) between 2 and 60),
  max_budget numeric(12,2) check (public.is_valid_amount(max_budget)),
  notes text check (notes is null or length(btrim(notes)) between 2 and 500),
  status text not null default 'waiting' check (status in ('waiting','matched','notified','purchased','removed')),
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);

create index wishlist_customer_idx on public.customer_wishlist (customer_id);

alter table public.customer_wishlist enable row level security;
create policy "CRM users can view wishlists" on public.customer_wishlist for select using (public.is_crm_user());
create policy "CRM users can add wishlist items" on public.customer_wishlist for insert with check (public.is_crm_user());
create policy "CRM users can update wishlist items" on public.customer_wishlist for update using (public.is_crm_user());

create function public.prepare_wishlist() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if new.status in ('purchased','removed') and (tg_op = 'INSERT' or old.status not in ('purchased','removed')) then
    new.closed_at := now();
  elsif new.status not in ('purchased','removed') then
    new.closed_at := null;
  end if;
  return new;
end;
$$;

create trigger prepare_wishlist_trigger before insert or update on public.customer_wishlist
  for each row execute function public.prepare_wishlist();

-- One row per (wish, item) match. These are the bell alerts.
create table public.wishlist_matches (
  id uuid primary key default gen_random_uuid(),
  wishlist_id uuid not null references public.customer_wishlist(id) on delete cascade,
  item_id uuid not null references public.consignment_items(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  status text not null default 'new' check (status in ('new','notified','dismissed','expired')),
  matched_at timestamptz not null default now(),
  handled_by uuid references public.profiles(id),
  handled_at timestamptz,
  unique (wishlist_id, item_id)
);

create index wishlist_matches_new_idx on public.wishlist_matches (status, matched_at desc);

alter table public.wishlist_matches enable row level security;
create policy "CRM users can view wishlist matches" on public.wishlist_matches for select using (public.is_crm_user());
create policy "CRM users can update wishlist matches" on public.wishlist_matches for update using (public.is_crm_user());

create function public.stamp_wishlist_match() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status and new.status in ('notified','dismissed') then
    new.handled_by := auth.uid();
    new.handled_at := now();
  end if;
  return new;
end;
$$;

create trigger stamp_wishlist_match_trigger before update on public.wishlist_matches
  for each row execute function public.stamp_wishlist_match();

-- Text helpers for matching: lower case without accents (Hermès = Hermes), and "every word of the wish
-- appears in the item" (Classic Flap matches Classic Double Flap Medium).
create function public.match_text(v text) returns text
language sql immutable as $$
  select translate(lower(btrim(coalesce(v, ''))), 'àáâäãåèéêëìíîïòóôöõùúûüñç', 'aaaaaaeeeeiiiiooooouuuunc')
$$;

create function public.all_words_in(needle text, haystack text) returns boolean
language sql immutable as $$
  select not exists (
    select 1 from regexp_split_to_table(public.match_text(needle), '\s+') word
    where word <> ''
      and position(word in public.match_text(haystack)) = 0
  )
$$;

-- Does this item fit this wish? Brand must match ("Dior" also matches "Christian Dior");
-- model, color, category and budget only when given.
create function public.wish_fits_item(w public.customer_wishlist, i public.consignment_items) returns boolean
language sql stable as $$
  select (public.match_text(i.brand) = public.match_text(w.brand) or public.all_words_in(w.brand, i.brand))
    and (w.model is null or public.all_words_in(w.model, i.model))
    and (w.color is null or public.all_words_in(w.color, i.color))
    and (w.category is null or public.match_text(i.category) = public.match_text(w.category))
    and (w.max_budget is null or coalesce(i.price, i.asking_price) is null
         or coalesce(i.price, i.asking_price) <= w.max_budget)
$$;

-- Items that count as "in stock or arriving": received at the store and not sold, closed or withdrawn,
-- or listed and not reserved/sold.
create function public.item_is_matchable(i public.consignment_items) returns boolean
language sql stable security definer set search_path = public as $$
  select i.current_stage >= 'arrivals_receiving'::public.pipeline_stage
     and i.current_stage <= 'publish_item'::public.pipeline_stage
     and not exists (select 1 from public.listings l
                     where l.item_id = i.id and l.inventory_status in ('reserved','sold','archived'))
     and not exists (select 1 from public.item_withdrawals w where w.item_id = i.id)
$$;

-- Record matches for one item. p_again: a reserved item came back on sale, so alert again.
create function public.match_wishlist_for_item(p_item uuid, p_again boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare
  it public.consignment_items;
begin
  select * into it from public.consignment_items where id = p_item;
  if not found or not public.item_is_matchable(it) then return; end if;

  insert into public.wishlist_matches (wishlist_id, item_id, customer_id)
  select w.id, it.id, w.customer_id
  from public.customer_wishlist w
  where w.status in ('waiting','matched','notified') and public.wish_fits_item(w, it)
  on conflict (wishlist_id, item_id) do update
    set status = 'new', matched_at = now(), handled_by = null, handled_at = null
    where p_again and public.wishlist_matches.status <> 'new';

  update public.customer_wishlist w set status = 'matched'
  where w.status = 'waiting'
    and exists (select 1 from public.wishlist_matches m where m.wishlist_id = w.id and m.item_id = it.id);
end;
$$;

-- Record matches for one wish (when it is added or edited) against everything in stock or arriving.
create function public.match_items_for_wish(p_wish uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  w public.customer_wishlist;
begin
  select * into w from public.customer_wishlist where id = p_wish;
  if not found or w.status not in ('waiting','matched','notified') then return; end if;

  insert into public.wishlist_matches (wishlist_id, item_id, customer_id)
  select w.id, i.id, w.customer_id
  from public.consignment_items i
  where public.item_is_matchable(i) and public.wish_fits_item(w, i)
  on conflict (wishlist_id, item_id) do nothing;

  if w.status = 'waiting' and exists (select 1 from public.wishlist_matches m
                                      where m.wishlist_id = w.id and m.status = 'new') then
    update public.customer_wishlist set status = 'matched' where id = w.id;
  end if;
end;
$$;

revoke execute on function public.match_wishlist_for_item(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.match_items_for_wish(uuid) from public, anon, authenticated;

create function public.on_wishlist_saved() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' or (row(new.brand, new.model, new.color, new.category, new.max_budget)
                          is distinct from row(old.brand, old.model, old.color, old.category, old.max_budget)) then
    perform public.match_items_for_wish(new.id);
  end if;
  if new.status in ('purchased','removed') then
    update public.wishlist_matches set status = 'expired' where wishlist_id = new.id and status = 'new';
  end if;
  return null;
end;
$$;

create trigger on_wishlist_saved_trigger after insert or update on public.customer_wishlist
  for each row execute function public.on_wishlist_saved();

-- Item received at the store (restock, before posting) -> match. Sold / closed / archived -> retire alerts.
create function public.on_item_stage_for_wishlist() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.current_stage is distinct from old.current_stage then
    if new.current_stage >= 'arrivals_receiving'::public.pipeline_stage
       and new.current_stage <= 'publish_item'::public.pipeline_stage
       and old.current_stage < 'arrivals_receiving'::public.pipeline_stage then
      perform public.match_wishlist_for_item(new.id);
    elsif new.current_stage in ('sold','closed_fake','closed_rejected','archived') then
      update public.wishlist_matches set status = 'expired' where item_id = new.id and status = 'new';
    end if;
  end if;
  return null;
end;
$$;

create trigger on_item_stage_for_wishlist_trigger after update of current_stage on public.consignment_items
  for each row execute function public.on_item_stage_for_wishlist();

-- Reserved item back on sale -> alert again. Reserved / sold -> retire open alerts.
create function public.on_listing_status_for_wishlist() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.inventory_status is distinct from old.inventory_status then
    if new.inventory_status = 'published' and old.inventory_status = 'reserved' then
      perform public.match_wishlist_for_item(new.item_id, true);
    elsif new.inventory_status in ('reserved','sold','archived') then
      update public.wishlist_matches set status = 'expired' where item_id = new.item_id and status = 'new';
    end if;
  end if;
  return null;
end;
$$;

create trigger on_listing_status_for_wishlist_trigger after update of inventory_status on public.listings
  for each row execute function public.on_listing_status_for_wishlist();
  -- ------------------------------------------------------------ 6. Relationship notes (likes, preferences, observations)
create table public.customer_notes (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  category text not null default 'other'
    check (category in ('refreshments','brands','styles','habits','personal','other')),
  note text not null check (length(btrim(note)) between 2 and 1000),
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index customer_notes_customer_idx on public.customer_notes (customer_id, created_at desc);

alter table public.customer_notes enable row level security;
create policy "CRM users can view notes" on public.customer_notes for select using (public.is_crm_user());
create policy "CRM users can add notes" on public.customer_notes for insert
  with check (public.is_crm_user() and created_by = auth.uid());
create policy "Authors and the owner can edit notes" on public.customer_notes for update
  using (public.is_crm_user() and (created_by = auth.uid() or public.is_admin()));
create policy "Authors and the owner can delete notes" on public.customer_notes for delete
  using (public.is_crm_user() and (created_by = auth.uid() or public.is_admin()));

create trigger customer_notes_touch before update on public.customer_notes
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------------ 7. Follow-up tasks
create table public.customer_tasks (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  title text not null check (length(btrim(title)) between 3 and 150),
  due_date date,
  assigned_to uuid references public.profiles(id),
  status text not null default 'open' check (status in ('open','done')),
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now(),
  done_at timestamptz
);

create index customer_tasks_customer_idx on public.customer_tasks (customer_id);
create index customer_tasks_open_idx on public.customer_tasks (assigned_to, due_date) where status = 'open';

alter table public.customer_tasks enable row level security;
create policy "CRM users can view tasks" on public.customer_tasks for select using (public.is_crm_user());
create policy "CRM users can add tasks" on public.customer_tasks for insert with check (public.is_crm_user());
create policy "CRM users can update tasks" on public.customer_tasks for update using (public.is_crm_user());
create policy "Authors and the owner can delete tasks" on public.customer_tasks for delete
  using (public.is_crm_user() and (created_by = auth.uid() or public.is_admin()));

create function public.stamp_task_done() returns trigger
language plpgsql as $$
begin
  new.done_at := case when new.status = 'done' then coalesce(old.done_at, now()) else null end;
  return new;
end;
$$;

create trigger stamp_task_done_trigger before update on public.customer_tasks
  for each row execute function public.stamp_task_done();

-- ------------------------------------------------------------ 8. Contact log (WhatsApp, Messenger, calls, visits)
create table public.customer_contacts (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  channel text not null check (channel in ('whatsapp','messenger','instagram','phone','sms','email','in_person','other')),
  direction text not null default 'outgoing' check (direction in ('outgoing','incoming')),
  summary text not null check (length(btrim(summary)) between 2 and 1000),
  contacted_at timestamptz not null default now(),
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now()
);

create index customer_contacts_customer_idx on public.customer_contacts (customer_id, contacted_at desc);

alter table public.customer_contacts enable row level security;
create policy "CRM users can view contacts" on public.customer_contacts for select using (public.is_crm_user());
create policy "CRM users can log contacts" on public.customer_contacts for insert
  with check (public.is_crm_user() and created_by = auth.uid());
create policy "Authors and the owner can delete contacts" on public.customer_contacts for delete
  using (public.is_crm_user() and (created_by = auth.uid() or public.is_admin()));

-- ------------------------------------------------------------ 9. Files (private bucket)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('customer-files', 'customer-files', false, 10485760,
        array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do nothing;

create table public.customer_files (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  label text not null check (length(btrim(label)) between 2 and 120),
  storage_path text not null unique,
  content_type text,
  size_bytes bigint,
  uploaded_by uuid references public.profiles(id) default auth.uid(),
  uploaded_at timestamptz not null default now()
);

create index customer_files_customer_idx on public.customer_files (customer_id);

alter table public.customer_files enable row level security;
create policy "CRM users can view files" on public.customer_files for select using (public.is_crm_user());
create policy "CRM users can add files" on public.customer_files for insert
  with check (public.is_crm_user() and uploaded_by = auth.uid());
create policy "Uploaders and the owner can delete files" on public.customer_files for delete
  using (public.is_crm_user() and (uploaded_by = auth.uid() or public.is_admin()));

create policy "CRM users can read customer files" on storage.objects for select
  using (bucket_id = 'customer-files' and public.is_crm_user());
create policy "CRM users can upload customer files" on storage.objects for insert
  with check (bucket_id = 'customer-files' and public.is_crm_user());
create policy "CRM users can delete customer files" on storage.objects for delete
  using (bucket_id = 'customer-files' and public.is_crm_user());

-- ------------------------------------------------------------ 10. Summary view for the list and profile header
-- Lifetime spend = verified purchases as a buyer. Health score (0-100), tuned for luxury buying cycles:
--   last contact (90 days 40 · 6 months 25 · 1 year 10) · purchases + consignments (6 each, up to 30)
--   · VIP tier (Platinum 20 · Gold 15 · Silver 10 · any spend 5) · open wishlist or task 10.
--   60+ Healthy · 35-59 Needs attention · below 35 At risk.
create view public.customer_summary
with (security_invoker = true)
as
select
  c.*,
  coalesce(s.spend, 0) as lifetime_spend,
  coalesce(s.orders, 0) as total_orders,
  coalesce(k.consignments, 0) as total_consignments,
  coalesce(w.open_wishlist, 0) as open_wishlist,
  coalesce(m.new_matches, 0) as new_matches,
  coalesce(t.open_tasks, 0) as open_tasks,
  lc.last_contact,
  tier.vip_tier,
  hs.health_score,
  case when hs.health_score >= 60 then 'Healthy'
       when hs.health_score >= 35 then 'Needs attention'
       else 'At risk' end as health_label
from public.customers c
left join lateral (
  select sum(st.sale_price) as spend, count(*) as orders
  from public.sales_transactions st
  where st.customer_id = c.id and st.payment_status = 'verified'
) s on true
left join lateral (
  select count(*) as consignments from public.consignment_items ci where ci.consignor_id = c.consignor_id
) k on true
left join lateral (
  select count(*) filter (where status in ('waiting','matched','notified')) as open_wishlist
  from public.customer_wishlist cw where cw.customer_id = c.id
) w on true
left join lateral (
  select count(*) as new_matches from public.wishlist_matches wm where wm.customer_id = c.id and wm.status = 'new'
) m on true
left join lateral (
  select count(*) as open_tasks from public.customer_tasks ct where ct.customer_id = c.id and ct.status = 'open'
) t on true
left join lateral (
  select greatest(
    (select max(contacted_at) from public.customer_contacts x where x.customer_id = c.id),
    (select max(created_at) from public.inquiries x where x.customer_id = c.id),
    (select max(sold_at) from public.sales_transactions x where x.customer_id = c.id),
    (select max(created_at) from public.consignment_items x where x.consignor_id = c.consignor_id)
  ) as last_contact
) lc on true
cross join lateral (
  select coalesce(c.vip_tier_override,
    case when coalesce(s.spend, 0) >= public.setting_amount('crm_vip_platinum', 3000000) then 'Platinum'
         when coalesce(s.spend, 0) >= public.setting_amount('crm_vip_gold', 1000000) then 'Gold'
         when coalesce(s.spend, 0) >= public.setting_amount('crm_vip_silver', 500000) then 'Silver'
         else 'Regular' end) as vip_tier
) tier
cross join lateral (
  select (
    case when lc.last_contact is null then 0
         when lc.last_contact >= now() - interval '90 days' then 40
         when lc.last_contact >= now() - interval '180 days' then 25
         when lc.last_contact >= now() - interval '365 days' then 10
         else 0 end
    + least(coalesce(s.orders, 0) + coalesce(k.consignments, 0), 5) * 6
    + case tier.vip_tier when 'Platinum' then 20 when 'Gold' then 15 when 'Silver' then 10
                         else case when coalesce(s.spend, 0) > 0 then 5 else 0 end end
    + case when coalesce(w.open_wishlist, 0) > 0 or coalesce(t.open_tasks, 0) > 0 then 10 else 0 end
  )::int as health_score
) hs;

-- ------------------------------------------------------------ 11. Link everything that already exists (oldest first)
do $$
declare
  r record;
  cid uuid;
begin
  for r in select * from public.consignors order by created_at loop
    if not exists (select 1 from public.customers where consignor_id = r.id) then
      cid := public.find_or_create_customer(r.full_name, r.phone, r.email, 'consignor');
      if cid is not null then
        update public.customers set consignor_id = r.id, created_at = least(created_at, r.created_at)
        where id = cid and consignor_id is null;
      end if;
    end if;
  end loop;

  for r in select * from public.inquiries where customer_id is null order by created_at loop
    cid := public.find_or_create_customer(r.client_name, r.client_phone, r.client_email, r.client_role,
                                          r.assigned_associate_id, r.inquiry_channel);
    if cid is not null then
      update public.inquiries set customer_id = cid where id = r.id;
      update public.customers set created_at = least(created_at, r.created_at) where id = cid;
    end if;
  end loop;

  for r in select * from public.sales_transactions where customer_id is null and buyer_name is not null order by sold_at loop
    cid := public.find_or_create_customer(r.buyer_name, r.buyer_phone, null, 'buyer', r.sales_associate_id, r.sale_channel);
    if cid is not null then
      update public.sales_transactions set customer_id = cid where id = r.id;
      update public.customers set created_at = least(created_at, r.sold_at) where id = cid;
    end if;
  end loop;
end;
$$;

commit;