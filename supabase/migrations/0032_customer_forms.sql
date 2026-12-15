-- Module 32: Customer-facing forms
--   1. "Consign With Us"  public inquiry form (replaces the Google Form). The customer gets a reference number
--      (the Item ID) and a Track My Items link. Optional bank / e-wallet details for payouts.
--   2. Agreement link     a private link per item that staff send after approval. The customer checks the item,
--      fills in address, IG/FB and payout details, uploads an ID photo (TIN ID accepted), reads the terms and signs.
--   3. Track My Items     a private link per consignor: status, contract days, payouts, authentication certificate,
--      and upload of the proof of payment for the authentication fee.
--
-- Security
--   - The public never reads or writes tables directly. The customer-portal Edge Function (service role) calls the
--     portal_* functions below, which are not executable by anon or authenticated users.
--   - Links are long random codes. Agreement links are stored only as a SHA-256 hash, expire, work once, and lock
--     after 5 wrong phone checks. Track links are kept (they are re-sent by email and copied by staff) in a table
--     with no access rules at all, so only the server and the staff functions below can read them.
--   - Every link asks for the last 4 digits of the consignor's phone before showing anything.
--   - Public submissions are rate limited (portal_hit). A signed agreement cannot be changed.

begin;

-- ------------------------------------------------------------ 1. Settings
insert into public.app_settings (key, value) values
  ('agreement_link_days', '7'),
  ('agreement_terms_version', '2026-11'),
  ('agreement_president', 'Jay-Ann Claire Ballesteros Bincal'),
  ('agreement_terms', $terms$[
"That the Consignor acknowledges the condition of the Products as are received by the Consignee who shall provide detailed pictures for reference.",
"That the Consignee shall be allowed by the Consignor to make thorough inspection of the Products for any signs of counterfeit and any other flaws.",
"The Consignee reserves the right to refuse the consignment of any product that, in its sole judgment, is determined or suspected to be counterfeit.",
"The Consignee reserves the right to refuse the consignment of any product that is determined to be not authentic or counterfeit by a recognized third-party authenticator.",
"In such cases, the Consignee may immediately discontinue the consignment process and decline acceptance of the item.",
"The Consignor shall refund any payment received from the Consignee if the item is proven to be counterfeit, regardless of whether it has already been sold.",
"That the Consignee shall not be liable for any damages or ruin caused by force majeure, acts of nature or any other calamity of disaster beyond control or without any fault of the same.",
"The Consignee shall not also be liable for any civil, contractual, or criminal liability if the Goods are found to be illegal, stolen, or otherwise unauthorized, or if the Goods cannot be sold or returned due to illegality, fraud, or criminal acts.",
"That the Price of the consigned items may be changed from time to time as may be agreed upon by parties.",
"A non-refundable mandatory authentication fee is required for all consigned items. Php 1,800 (Entrupy) for standard non-premium items and Php 1,100 (Legitgrails) applies to footwears and all standard non-premium items with existing Entrupy authentication issued by another sellers, and 1800 for premium items such as Chanel & Hermes.",
"Pull out fee of PHP 2,500 is charged if an item is withdrawn from consignment within 2 months (60 days) from the date of product posting.",
"The consignor certifies that the consigned item(s) are authentic and legally owned and affirms they are not stolen. The Consignor indemnifies Purse Maison from claims arising due to misrepresentation of ownership.",
"Title to the items shall remain with the Consignor until they are sold to a customer. Accordingly, any taxes arising from the sale of the items, including but not limited to VAT and income tax, shall be the sole responsibility of the Consignor.",
"That the Consignor shall shoulder shipping fees (if necessary) including shipping fees in the event that the consignor wishes to terminate the consignment agreement. Items will be consigned for a maximum period of 60 days. If unsold by the end of this period, the consignment shall be automatically renewed unless terminated in writing by any parties.",
"The Consignor may require the return of unsold Goods on or before the expiration of the sixty (60)-day period. The Consignee shall not acquire ownership of the Goods by reason of the Goods not being returned within such period. Continuation of the consignment arrangement after the sixty (60)-day period shall not affect the ownership of the Goods or the terms of this agreement.",
"The parties agree that any dispute, claim, or legal action arising out of or in connection with this Agreement shall be filed exclusively in the proper courts of Makati City, Philippines, to the exclusion of all other courts.",
"If any provision of this Agreement is held to be invalid, illegal, or unenforceable under applicable law, such invalidity, illegality, or unenforceability shall not affect the validity, legality, or enforceability of the remaining provisions, which shall continue in full force and effect."
]$terms$)
on conflict (key) do nothing;

-- ------------------------------------------------------------ 2. Consignor details from the agreement form
alter table public.consignors
  add column address text check (address is null or length(btrim(address)) between 5 and 300),
  add column social_platform text check (social_platform in ('instagram','facebook','tiktok','other')),
  add column social_handle text check (social_handle is null or length(btrim(social_handle)) between 2 and 100);

-- The TIN ID is accepted as a valid ID (no separate TIN field)
alter table public.consignors drop constraint consignors_id_type_check;
alter table public.consignors add constraint consignors_id_type_check
  check (id_type in ('passport','drivers_license','umid','prc_id','philsys_id','tin_id'));

-- Payout account: kept apart from the consignor record so only intake and management can see it.
create table public.consignor_payout_accounts (
  consignor_id uuid primary key references public.consignors(id) on delete cascade,
  method text not null check (method in ('bank','gcash','maya')),
  bank_name text check (bank_name is null or length(btrim(bank_name)) between 2 and 80),
  account_name text not null check (length(btrim(account_name)) between 2 and 120),
  account_number text not null check (regexp_replace(account_number, '[ -]', '', 'g') ~ '^[0-9]{6,20}$'),
  updated_via text not null default 'staff' check (updated_via in ('staff','online')),
  updated_at timestamptz not null default now(),
  check (method <> 'bank' or bank_name is not null)
);

alter table public.consignor_payout_accounts enable row level security;
create policy "Intake and management can view payout accounts" on public.consignor_payout_accounts for select
  using (public.has_role(array['consignment_team','manager','super_admin']::public.user_role[]));
create policy "Intake and management can add payout accounts" on public.consignor_payout_accounts for insert
  with check (public.has_role(array['consignment_team','manager','super_admin']::public.user_role[]));
create policy "Intake and management can update payout accounts" on public.consignor_payout_accounts for update
  using (public.has_role(array['consignment_team','manager','super_admin']::public.user_role[]));

create trigger payout_accounts_touch before update on public.consignor_payout_accounts
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------------ 3. Items submitted online
alter table public.consignment_items
  add column submitted_via text not null default 'staff' check (submitted_via in ('staff','online')),
  add column item_condition text check (item_condition in ('brand_new','unused','like_new','excellent','very_good','good','fair'));

-- ------------------------------------------------------------ 4. Agreement numbers and online signing
create sequence public.agreement_no_seq start 1;

alter table public.consignment_agreements
  add column agreement_no text unique,
  add column signed_via text not null default 'staff' check (signed_via in ('staff','online')),
  add column terms_version text,
  add column terms_hash text,
  add column signer_name text,
  add column user_agent text check (user_agent is null or length(user_agent) <= 400),
  add column item_snapshot jsonb;

alter table public.consignment_agreements drop constraint consignment_agreements_signature_method_check;
alter table public.consignment_agreements add constraint consignment_agreements_signature_method_check
  check (signature_method in ('drawn','uploaded','online'));

create function public.set_agreement_no() returns trigger
language plpgsql as $$
begin
  if new.agreement_no is null then
    new.agreement_no := 'PMC-CONS-' || to_char(coalesce(new.signed_at, now()) at time zone 'Asia/Manila', 'YYYY')
                        || '-' || lpad(nextval('public.agreement_no_seq')::text, 5, '0');
  end if;
  return new;
end;
$$;

create trigger set_agreement_no_trigger before insert on public.consignment_agreements
  for each row execute function public.set_agreement_no();

-- A signed agreement is a legal record: nobody can change it afterwards.
create function public.lock_signed_agreement() returns trigger
language plpgsql as $$
begin
  raise exception 'A signed consignment agreement cannot be changed or deleted. Record a new agreement instead.';
end;
$$;

create trigger lock_signed_agreement_trigger before update or delete on public.consignment_agreements
  for each row when (current_user not in ('postgres', 'supabase_admin'))
  execute function public.lock_signed_agreement();

-- Number the agreements that already exist (oldest first)
update public.consignment_agreements a set agreement_no = n.no
from (
  select id, 'PMC-CONS-' || to_char(coalesce(signed_at, created_at) at time zone 'Asia/Manila', 'YYYY') || '-'
         || lpad(nextval('public.agreement_no_seq')::text, 5, '0') as no
  from (select id, signed_at, created_at from public.consignment_agreements order by coalesce(signed_at, created_at), id) s
) n
where a.id = n.id;
-- To continue the paper numbering instead (e.g. the next agreement is 00631), run once:
--   select setval('public.agreement_no_seq', 630);

-- ------------------------------------------------------------ 5. Proof of payment for the authentication fee
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('payment-proofs', 'payment-proofs', false, 5242880, array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do nothing;

create policy "Intake and management can view payment proofs" on storage.objects for select to authenticated
  using (bucket_id = 'payment-proofs' and public.has_role(array['consignment_team','manager','super_admin','authenticator']::public.user_role[]));
create policy "Intake can upload payment proofs" on storage.objects for insert to authenticated
  with check (bucket_id = 'payment-proofs' and public.has_role(array['consignment_team','super_admin']::public.user_role[]));

alter table public.authentication_records
  add column proof_path text,
  add column proof_uploaded_at timestamptz,
  add column proof_uploaded_via text check (proof_uploaded_via in ('staff','online'));

-- Payment can only be confirmed once a proof of payment (receipt or screenshot) is on file.
create function public.require_payment_proof() returns trigger
language plpgsql as $$
begin
  if new.payment_status = 'confirmed' and old.payment_status is distinct from 'confirmed' and new.proof_path is null then
    raise exception 'Upload the proof of payment (receipt or screenshot) before confirming the authentication payment';
  end if;
  if new.proof_path is distinct from old.proof_path and new.proof_path is not null then
    new.proof_uploaded_at := now();
    new.proof_uploaded_via := coalesce(new.proof_uploaded_via, 'staff');
  end if;
  return new;
end;
$$;

create trigger require_payment_proof_trigger before update on public.authentication_records
  for each row execute function public.require_payment_proof();

-- ------------------------------------------------------------ 6. New consignor emails
alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (notification_type in ('item_received','authentication_failed','item_published','item_sold','payout_released',
                               'contract_ending','item_withdrawn','inquiry_received','authentication_fee_due',
                               'item_authenticated','agreement_signed'));

create function public.queue_portal_stage_notifications() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.current_stage is distinct from old.current_stage then
    if new.current_stage = 'authentication_payment' then
      perform public.queue_notification(new.id, 'authentication_fee_due',
        (select jsonb_build_object('fee', fee) from public.authentication_records where item_id = new.id));
    elsif new.current_stage = 'photography'
          and old.current_stage in ('authentication_service','authentication_process','authentication_certificate') then
      perform public.queue_notification(new.id, 'item_authenticated');
    end if;
  end if;
  return new;
end;
$$;

create trigger queue_portal_stage_notifications_trigger after update of current_stage on public.consignment_items
  for each row execute function public.queue_portal_stage_notifications();

-- Emails that are about a consignor rather than one item (the "email me my link" request)
create table public.portal_emails (
  id uuid primary key default gen_random_uuid(),
  consignor_id uuid not null references public.consignors(id) on delete cascade,
  kind text not null check (kind in ('track_link')),
  status text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  attempts int not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table public.portal_emails enable row level security;   -- no rules: server only

-- ------------------------------------------------------------ 7. Private links
create table public.customer_links (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (purpose in ('agreement','track')),
  token_hash text not null unique,
  token_plain text,                       -- track links only (re-sent by email and copied by staff)
  consignor_id uuid not null references public.consignors(id) on delete cascade,
  item_id uuid references public.consignment_items(id) on delete cascade,
  expires_at timestamptz,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  opened_at timestamptz,
  used_at timestamptz,
  revoked_at timestamptz,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  check (purpose = 'track' or (item_id is not null and token_plain is null)),
  check (purpose = 'agreement' or token_plain is not null)
);
create index customer_links_item_idx on public.customer_links (item_id) where purpose = 'agreement';
create unique index one_active_track_link on public.customer_links (consignor_id)
  where purpose = 'track' and revoked_at is null;

alter table public.customer_links enable row level security;  -- no rules on purpose: nobody reads it directly

create function public.token_hash(t text) returns text
language sql immutable as $$ select encode(sha256(convert_to(coalesce(t, ''), 'UTF8')), 'hex') $$;

create function public.new_link_token() returns text
language sql volatile as $$
  select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')   -- 244 random bits
$$;

-- Track link for a consignor: reuse the active one, or make one.
create function public.ensure_track_link(p_consignor uuid, p_new boolean default false) returns text
language plpgsql security definer set search_path = public as $$
declare
  t text;
begin
  if p_new then
    update public.customer_links set revoked_at = now()
    where consignor_id = p_consignor and purpose = 'track' and revoked_at is null;
  else
    select token_plain into t from public.customer_links
    where consignor_id = p_consignor and purpose = 'track' and revoked_at is null;
    if t is not null then return t; end if;
  end if;
  t := public.new_link_token();
  insert into public.customer_links (purpose, token_hash, token_plain, consignor_id, created_by)
  values ('track', public.token_hash(t), t, p_consignor, auth.uid());
  return t;
end;
$$;
revoke execute on function public.ensure_track_link(uuid, boolean) from public, anon, authenticated;
grant execute on function public.ensure_track_link(uuid, boolean) to service_role;

-- Staff: copy or reissue a consignor's Track My Items link
create function public.staff_track_link(p_consignor uuid, p_reissue boolean default false) returns text
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_role(array['consignment_team','sales_associate','manager','super_admin']::public.user_role[]) then
    raise exception 'Your role cannot share tracking links';
  end if;
  if not exists (select 1 from public.consignors where id = p_consignor) then
    raise exception 'Consignor not found';
  end if;
  return public.ensure_track_link(p_consignor, p_reissue);
end;
$$;

-- Staff: create an agreement link for an approved item (cancels the previous one). Returns the code once.
create function public.staff_create_agreement_link(p_item uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  it public.consignment_items;
  t text;
  days int := coalesce((select nullif(value, '')::int from public.app_settings where key = 'agreement_link_days'), 7);
begin
  if not public.has_role(array['consignment_team','manager','super_admin']::public.user_role[]) then
    raise exception 'Your role cannot send agreement links';
  end if;
  select * into it from public.consignment_items where id = p_item;
  if not found then raise exception 'Item not found'; end if;
  if it.agreement_id is not null then raise exception 'Item % already has a signed agreement', it.item_code; end if;
  if it.current_stage not in ('appointment_scheduling','dropoff_pickup_courier') then
    raise exception 'Agreement links can be sent once item % is approved and before it is received', it.item_code;
  end if;
  if it.agreed_payout is null then
    raise exception 'Record the agreed payout for item % before sending the agreement', it.item_code;
  end if;

  update public.customer_links set revoked_at = now()
  where item_id = p_item and purpose = 'agreement' and revoked_at is null and used_at is null;

  t := public.new_link_token();
  insert into public.customer_links (purpose, token_hash, consignor_id, item_id, expires_at, created_by)
  values ('agreement', public.token_hash(t), it.consignor_id, it.id, now() + make_interval(days => days), auth.uid());
  return t;
end;
$$;

create function public.staff_cancel_agreement_link(p_item uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_role(array['consignment_team','manager','super_admin']::public.user_role[]) then
    raise exception 'Your role cannot cancel agreement links';
  end if;
  update public.customer_links set revoked_at = now()
  where item_id = p_item and purpose = 'agreement' and revoked_at is null and used_at is null;
end;
$$;

-- Staff: status of the latest agreement link for an item (never the code itself)
create function public.staff_agreement_link_status(p_item uuid)
returns table (created_at timestamptz, expires_at timestamptz, opened_at timestamptz, used_at timestamptz,
               revoked_at timestamptz, locked boolean, created_by_name text)
language sql stable security definer set search_path = public as $$
  select l.created_at, l.expires_at, l.opened_at, l.used_at, l.revoked_at,
         l.failed_attempts >= 5, p.full_name
  from public.customer_links l left join public.profiles p on p.id = l.created_by
  where l.item_id = p_item and l.purpose = 'agreement'
    and public.has_role(array['consignment_team','manager','super_admin']::public.user_role[])
  order by l.created_at desc limit 1
$$;

-- ------------------------------------------------------------ 8. Rate limiting for the public pages
create table public.portal_hits (
  id bigint generated always as identity primary key,
  kind text not null,
  key_hash text not null,
  created_at timestamptz not null default now()
);
create index portal_hits_idx on public.portal_hits (kind, key_hash, created_at desc);
alter table public.portal_hits enable row level security;  -- no rules: server only

-- Records one attempt and says whether it is within the limit.
create function public.portal_hit(p_kind text, p_key text, p_limit int, p_minutes int) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  delete from public.portal_hits where created_at < now() - interval '2 days';
  select count(*) into n from public.portal_hits
  where kind = p_kind and key_hash = public.token_hash(p_key) and created_at > now() - make_interval(mins => p_minutes);
  if n >= p_limit then return false; end if;
  insert into public.portal_hits (kind, key_hash) values (p_kind, public.token_hash(p_key));
  return true;
end;
$$;

-- ------------------------------------------------------------ 9. Portal functions (called only by the Edge Function)
create function public.portal_error(code text) returns jsonb language sql immutable as $$ select jsonb_build_object('error', code) $$;

-- Finds a link by its code and checks the phone digits. Counts wrong tries and locks after 5.
create function public.portal_check_link(p_token text, p_purpose text, p_phone4 text)
returns table (link_id uuid, consignor_id uuid, item_id uuid, problem text)
language plpgsql security definer set search_path = public as $$
declare
  l public.customer_links;
  v_phone text;
begin
  select * into l from public.customer_links where token_hash = public.token_hash(p_token) and purpose = p_purpose;
  if not found then return query select null::uuid, null::uuid, null::uuid, 'invalid_link'; return; end if;
  if l.revoked_at is not null then return query select l.id, null::uuid, null::uuid, 'link_cancelled'; return; end if;
  if l.purpose = 'agreement' and l.used_at is not null then return query select l.id, null::uuid, null::uuid, 'already_signed'; return; end if;
  if l.expires_at is not null and l.expires_at < now() then return query select l.id, null::uuid, null::uuid, 'link_expired'; return; end if;
  if l.purpose = 'agreement' and l.failed_attempts >= 5 then return query select l.id, null::uuid, null::uuid, 'link_locked'; return; end if;
  if l.locked_until is not null and l.locked_until > now() then return query select l.id, null::uuid, null::uuid, 'try_later'; return; end if;

  select public.phone_key(c.phone) into v_phone from public.consignors c where c.id = l.consignor_id;
  if v_phone is null or length(coalesce(p_phone4, '')) <> 4 or right(v_phone, 4) <> p_phone4 then
    update public.customer_links set
      failed_attempts = failed_attempts + 1,
      locked_until = case when purpose = 'track' and failed_attempts + 1 >= 5 then now() + interval '30 minutes' end
    where id = l.id;
    return query select l.id, null::uuid, null::uuid, 'wrong_phone';
    return;
  end if;

  update public.customer_links set opened_at = coalesce(opened_at, now()),
         failed_attempts = case when purpose = 'track' then 0 else failed_attempts end, locked_until = null
  where id = l.id;
  return query select l.id, l.consignor_id, l.item_id, null::text;
end;
$$;

-- Saves or replaces payout details (only when the customer proved who they are, or for a brand-new consignor).
create function public.portal_save_payout(p_consignor uuid, p jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if nullif(btrim(p->>'payout_method'), '') is null then return; end if;
  insert into public.consignor_payout_accounts (consignor_id, method, bank_name, account_name, account_number, updated_via)
  values (p_consignor, p->>'payout_method', nullif(btrim(p->>'bank_name'), ''), btrim(p->>'account_name'),
          regexp_replace(p->>'account_number', '[ -]', '', 'g'), 'online')
  on conflict (consignor_id) do update set
    method = excluded.method, bank_name = excluded.bank_name, account_name = excluded.account_name,
    account_number = excluded.account_number, updated_via = 'online';
end;
$$;

-- "Consign With Us": creates the item at the inquiry stage.
-- A returning consignor is matched only when BOTH phone and email match the record; their tracking link is then
-- emailed (never shown on screen), so typing someone else's phone number reveals nothing.
create function public.portal_submit_inquiry(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c_id uuid;
  is_new boolean := false;
  it public.consignment_items;
  v_phone text := regexp_replace(coalesce(p->>'phone', ''), '[ -]', '', 'g');
  v_email text := lower(btrim(coalesce(p->>'email', '')));
  t text;
begin
  if coalesce((p->>'consent')::boolean, false) is not true then return public.portal_error('consent_required'); end if;
  if v_phone = '' or v_email = '' then return public.portal_error('contact_required'); end if;

  select id into c_id from public.consignors
  where public.phone_key(consignors.phone) = public.phone_key(v_phone) and lower(btrim(consignors.email)) = v_email
  order by created_at limit 1;

  begin
    if c_id is null then
      insert into public.consignors (full_name, phone, email, social_platform, social_handle)
      values (btrim(p->>'name'), v_phone, v_email, nullif(p->>'social_platform', ''), nullif(btrim(p->>'social_handle'), ''))
      returning id into c_id;
      is_new := true;
      perform public.portal_save_payout(c_id, p);
    else
      update public.consignors set
        social_platform = coalesce(social_platform, nullif(p->>'social_platform', '')),
        social_handle = coalesce(social_handle, nullif(btrim(p->>'social_handle'), ''))
      where id = c_id;
      if not exists (select 1 from public.consignor_payout_accounts where consignor_id = c_id) then
        perform public.portal_save_payout(c_id, p);
      end if;
    end if;

    insert into public.consignment_items (consignor_id, brand, model, color, category, item_condition,
                                          accessories_included, asking_price, inquiry_channel, inquiry_notes, submitted_via)
    values (c_id, btrim(p->>'brand'), nullif(btrim(p->>'model'), ''), nullif(btrim(p->>'color'), ''),
            nullif(p->>'category', ''), nullif(p->>'condition', ''), nullif(btrim(p->>'inclusions'), ''),
            nullif(p->>'asking_price', '')::numeric, coalesce(nullif(p->>'source', ''), 'website'),
            nullif(btrim(p->>'notes'), ''), 'online')
    returning * into it;
  exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
    return public.portal_error('invalid_details');
  end;

  perform public.queue_notification(it.id, 'inquiry_received');
  if is_new then
    t := public.ensure_track_link(c_id);
  else
    perform public.ensure_track_link(c_id);
    insert into public.portal_emails (consignor_id, kind) values (c_id, 'track_link');
  end if;

  return jsonb_build_object('item_id', it.id, 'reference', it.item_code, 'track_token', t, 'returning', not is_new);
end;
$$;

-- Registers a photo the customer uploaded for their new inquiry (the Edge Function checks the file first).
create function public.portal_add_inquiry_photo(p_item uuid, p_path text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.consignment_items where id = p_item and submitted_via = 'online'
                 and current_stage in ('customer_inquiry','lead_qualification') and created_at > now() - interval '2 hours') then
    return public.portal_error('upload_closed');
  end if;
  if p_path not like 'online/' || p_item::text || '/%' then return public.portal_error('bad_path'); end if;
  if (select count(*) from public.item_photos where item_id = p_item) >= 10 then return public.portal_error('too_many_photos'); end if;
  if not exists (select 1 from storage.objects where bucket_id = 'intake-photos' and name = p_path) then
    return public.portal_error('file_missing');
  end if;
  insert into public.item_photos (item_id, photo_type, storage_path) values (p_item, 'extra', p_path);
  return jsonb_build_object('ok', true);
end;
$$;

-- What the agreement page shows, after the phone check.
create function public.portal_agreement_view(p_token text, p_phone4 text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
  c public.consignors;
  pay public.consignor_payout_accounts;
begin
  select * into chk from public.portal_check_link(p_token, 'agreement', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;
  select * into it from public.consignment_items where id = chk.item_id;
  select * into c from public.consignors where id = chk.consignor_id;
  select * into pay from public.consignor_payout_accounts where consignor_id = c.id;
  if it.agreement_id is not null then return public.portal_error('already_signed'); end if;
  return jsonb_build_object(
    'reference', it.item_code,
    'item', jsonb_build_object('name', concat_ws(' ', it.brand, it.model, it.color), 'brand', it.brand, 'model', it.model,
                               'color', it.color, 'condition', it.item_condition, 'condition_notes', it.condition_notes,
                               'inclusions', it.accessories_included, 'price', coalesce(it.agreed_payout, it.asking_price)),
    'consignor', jsonb_build_object('name', c.full_name, 'phone', c.phone, 'email', c.email, 'address', c.address,
                                    'social_platform', c.social_platform, 'social_handle', c.social_handle,
                                    'id_on_file', c.id_photo_path is not null,
                                    'payout_method', pay.method, 'bank_name', pay.bank_name, 'account_name', pay.account_name,
                                    'account_number_end', right(pay.account_number, 4)),
    'president', (select value from public.app_settings where key = 'agreement_president'),
    'terms', (select value::jsonb from public.app_settings where key = 'agreement_terms'),
    'terms_version', (select value from public.app_settings where key = 'agreement_terms_version'),
    'id_types', jsonb_build_object('passport','Passport','drivers_license','Driver''s License','umid','UMID',
                                   'prc_id','PRC ID','philsys_id','PhilSys National ID','tin_id','TIN ID')
  );
end;
$$;

-- Signs the agreement. Files were uploaded by the Edge Function into the item's folders first.
create function public.portal_sign_agreement(p_token text, p_phone4 text, p jsonb, p_ip text, p_user_agent text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
  c public.consignors;
  ag_id uuid;
  ag_no text;
  terms text := (select value from public.app_settings where key = 'agreement_terms');
  sig text := p->>'signature_path';
  idp text := nullif(p->>'id_path', '');
begin
  select * into chk from public.portal_check_link(p_token, 'agreement', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;
  if coalesce((p->>'agree')::boolean, false) is not true then return public.portal_error('consent_required'); end if;

  select * into it from public.consignment_items where id = chk.item_id for update;
  select * into c from public.consignors where id = chk.consignor_id;
  if it.agreement_id is not null then return public.portal_error('already_signed'); end if;
  if public.match_text(btrim(p->>'signer_name')) <> public.match_text(c.full_name) then
    return public.portal_error('name_mismatch');
  end if;
  if sig is null or sig not like c.id::text || '/' || it.id::text || '/%'
     or not exists (select 1 from storage.objects where bucket_id = 'signatures' and name = sig) then
    return public.portal_error('signature_missing');
  end if;
  if idp is not null and (idp not like c.id::text || '/online-%'
     or not exists (select 1 from storage.objects where bucket_id = 'consignor-ids' and name = idp)) then
    return public.portal_error('id_missing');
  end if;
  if idp is null and c.id_photo_path is null then return public.portal_error('id_missing'); end if;

  begin
    update public.consignors set
      address = btrim(p->>'address'),
      social_platform = coalesce(nullif(p->>'social_platform', ''), social_platform),
      social_handle = coalesce(nullif(btrim(p->>'social_handle'), ''), social_handle),
      id_type = case when idp is not null then coalesce(nullif(p->>'id_type', ''), id_type) else id_type end,
      id_photo_path = coalesce(idp, id_photo_path)
    where id = c.id;
    perform public.portal_save_payout(c.id, p);

    insert into public.consignment_agreements (consignor_id, item_id, signature_path, signature_method, signed_at, ip_address,
                                               signed_via, terms_version, terms_hash, signer_name, user_agent, item_snapshot, recorded_by)
    values (c.id, it.id, sig, 'online', now(), left(p_ip, 60), 'online',
            (select value from public.app_settings where key = 'agreement_terms_version'), public.token_hash(terms),
            btrim(p->>'signer_name'), left(p_user_agent, 400),
            jsonb_build_object('item', concat_ws(' ', it.brand, it.model, it.color), 'condition', it.item_condition,
                               'inclusions', it.accessories_included, 'price', coalesce(it.agreed_payout, it.asking_price),
                               'address', btrim(p->>'address'), 'social', concat_ws(' ', p->>'social_platform', p->>'social_handle')),
            null)
    returning id, agreement_no into ag_id, ag_no;

    update public.consignment_items set agreement_id = ag_id where id = it.id;
  exception when check_violation or not_null_violation then
    return public.portal_error('invalid_details');
  end;

  update public.customer_links set used_at = now() where id = chk.link_id;
  perform public.queue_notification(it.id, 'agreement_signed', jsonb_build_object('agreement_no', ag_no));
  return jsonb_build_object('agreement_no', ag_no, 'reference', it.item_code, 'track_token', public.ensure_track_link(c.id));
end;
$$;

-- Plain-language status for the tracking page (same wording as the email updates)
create function public.portal_track_view(p_token text, p_phone4 text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
begin
  select * into chk from public.portal_check_link(p_token, 'track', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;
  return jsonb_build_object(
    'name', (select full_name from public.consignors where id = chk.consignor_id),
    'items', coalesce((
      select jsonb_agg(x order by x->>'created_at' desc) from (
        select jsonb_build_object(
          'reference', ci.item_code,
          'name', concat_ws(' ', ci.brand, ci.model, ci.color),
          'stage', ci.current_stage,
          'status', case when l.inventory_status = 'reserved' then 'Reserved by a buyer' else public.stage_label(ci.current_stage) end,
          'created_at', ci.created_at,
          'updated_at', ci.updated_at,
          'agreement_no', ag.agreement_no,
          'listed_on', l.published_at::date,
          'contract_end', case when l.inventory_status in ('published','reserved') then l.published_at::date + l.contract_days end,
          'days_left', case when l.inventory_status in ('published','reserved') then (l.published_at::date + l.contract_days) - current_date end,
          'expected_payout', coalesce(st.consignor_payout, ci.agreed_payout),
          'payout_status', st.payout_status,
          'payout_due_by', st.payout_due_by,
          'payout_released_at', st.payout_released_at,
          'pull_out_fee', w.pull_out_fee,
          'auth_fee', ar.fee,
          'auth_payment_status', ar.payment_status,
          'proof_uploaded', ar.proof_path is not null,
          'has_certificate', ar.final_result = 'authentic' and ar.certificate_url is not null,
          'timeline', (select coalesce(jsonb_agg(jsonb_build_object('status', s.status, 'at', s.changed_at) order by s.changed_at), '[]')
                       from (select public.stage_label(sh.to_stage) as status, sh.changed_at,
                                    lag(public.stage_label(sh.to_stage)) over (order by sh.changed_at) as prev
                             from public.stage_history sh where sh.item_id = ci.id) s
                       where s.prev is distinct from s.status)
        ) as x
        from public.consignment_items ci
        left join public.listings l on l.item_id = ci.id
        left join public.consignment_agreements ag on ag.id = ci.agreement_id
        left join public.sales_transactions st on st.item_id = ci.id and st.payment_status = 'verified'
        left join public.item_withdrawals w on w.item_id = ci.id
        left join public.authentication_records ar on ar.item_id = ci.id
        where ci.consignor_id = chk.consignor_id
      ) items), '[]'::jsonb)
  );
end;
$$;

-- Proof of payment for the authentication fee, uploaded from the tracking page.
create function public.portal_add_payment_proof(p_token text, p_phone4 text, p_reference text, p_path text, p_payment_ref text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
begin
  select * into chk from public.portal_check_link(p_token, 'track', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;
  select * into it from public.consignment_items where item_code = p_reference and consignor_id = chk.consignor_id;
  if not found then return public.portal_error('item_not_found'); end if;
  if it.current_stage <> 'authentication_payment' then return public.portal_error('payment_not_requested'); end if;
  if p_path not like it.id::text || '/online-%' or not exists (select 1 from storage.objects where bucket_id = 'payment-proofs' and name = p_path) then
    return public.portal_error('file_missing');
  end if;
  if nullif(btrim(p_payment_ref), '') is not null and not public.is_valid_code(btrim(p_payment_ref)) then
    return public.portal_error('bad_reference');
  end if;
  update public.authentication_records set
    proof_path = p_path, proof_uploaded_via = 'online',
    payment_reference = coalesce(nullif(btrim(p_payment_ref), ''), payment_reference)
  where item_id = it.id and payment_status = 'pending';
  return jsonb_build_object('ok', true);
end;
$$;

-- Certificate file for the tracking page (the Edge Function turns it into a short-lived download link).
create function public.portal_certificate_path(p_token text, p_phone4 text, p_reference text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  path text;
begin
  select * into chk from public.portal_check_link(p_token, 'track', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;
  select ar.certificate_url into path
  from public.consignment_items ci join public.authentication_records ar on ar.item_id = ci.id
  where ci.item_code = p_reference and ci.consignor_id = chk.consignor_id and ar.final_result = 'authentic';
  if path is null then return public.portal_error('no_certificate'); end if;
  return jsonb_build_object('path', path);
end;
$$;

-- "Email me my link": always answers the same way so it can't be used to find out who consigns with us.
create function public.portal_request_track_email(p_email text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c_id uuid;
begin
  select id into c_id from public.consignors where lower(btrim(email)) = lower(btrim(p_email)) order by created_at limit 1;
  if c_id is not null and not exists (select 1 from public.portal_emails
                                      where consignor_id = c_id and kind = 'track_link' and created_at > now() - interval '1 hour') then
    perform public.ensure_track_link(c_id);
    insert into public.portal_emails (consignor_id, kind) values (c_id, 'track_link');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Only the server (service role) may call the portal functions.
do $$
declare
  f text;
begin
  foreach f in array array[
    'portal_error(text)', 'portal_check_link(text,text,text)', 'portal_save_payout(uuid,jsonb)',
    'portal_submit_inquiry(jsonb)', 'portal_add_inquiry_photo(uuid,text)', 'portal_agreement_view(text,text)',
    'portal_sign_agreement(text,text,jsonb,text,text)', 'portal_track_view(text,text)',
    'portal_add_payment_proof(text,text,text,text,text)', 'portal_certificate_path(text,text,text)',
    'portal_request_track_email(text)', 'portal_hit(text,text,int,int)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

commit;
