-- 0036_customer_self_service.sql
-- The customer does everything from their Track My Items link (no staff-sent links needed):
--   * once the item is approved and the agreed payout is saved, the Track page shows "Fill out Consignment Agreement"
--   * the customer gets an email when the item is approved
-- Staff can still use Create Link in Inquiries & Pre-Intake as a backup.

begin;

-- 0. Website address used in the customer emails (their private Track My Items link)
insert into public.app_settings (key, value) values ('portal_url', 'https://purse-maison.vercel.app')
on conflict (key) do update set value = excluded.value;

-- 1. New email type: item approved
alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (notification_type in ('item_received','authentication_failed','item_published','item_sold','payout_released',
                               'contract_ending','item_withdrawn','inquiry_received','authentication_fee_due',
                               'item_authenticated','agreement_signed','item_approved'));

create or replace function public.queue_portal_stage_notifications() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.current_stage is distinct from old.current_stage then
    if new.current_stage = 'appointment_scheduling' and old.current_stage = 'consignment_approval' then
      perform public.queue_notification(new.id, 'item_approved');
    elsif new.current_stage = 'authentication_payment' then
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

-- Runs whenever the stage really changes (also when another trigger changed it)
drop trigger queue_portal_stage_notifications_trigger on public.consignment_items;
create trigger queue_portal_stage_notifications_trigger after update on public.consignment_items
  for each row when (old.current_stage is distinct from new.current_stage)
  execute function public.queue_portal_stage_notifications();

-- 2. Track page: can_sign tells the page to show the agreement button
create or replace function public.portal_track_view(p_token text, p_phone4 text) returns jsonb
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
          'fulfillment_method', ci.fulfillment_method,
          'appointment_at', ci.appointment_at,
          'can_sign', ci.current_stage in ('appointment_scheduling','dropoff_pickup_courier') and ci.agreement_id is null
                      and ci.agreed_payout is not null,
          'can_book', ci.current_stage = 'appointment_scheduling' and ci.agreement_id is not null
                      and (ci.appointment_at is null or ci.appointment_at > now() + interval '24 hours'),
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

-- 3. Opens the agreement from the Track page: makes a fresh one-time agreement link for that item
create function public.portal_agreement_from_track(p_token text, p_phone4 text, p_reference text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
  t text;
  days int := coalesce((select nullif(value, '')::int from public.app_settings where key = 'agreement_link_days'), 7);
begin
  select * into chk from public.portal_check_link(p_token, 'track', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;

  select * into it from public.consignment_items
  where item_code = p_reference and consignor_id = chk.consignor_id for update;
  if not found then return public.portal_error('item_not_found'); end if;
  if it.agreement_id is not null then return public.portal_error('already_signed'); end if;
  if it.current_stage not in ('appointment_scheduling','dropoff_pickup_courier') or it.agreed_payout is null then
    return public.portal_error('agreement_not_ready');
  end if;

  update public.customer_links set revoked_at = now()
  where item_id = it.id and purpose = 'agreement' and revoked_at is null and used_at is null;

  t := public.new_link_token();
  insert into public.customer_links (purpose, token_hash, consignor_id, item_id, expires_at, created_by)
  values ('agreement', public.token_hash(t), it.consignor_id, it.id, now() + make_interval(days => days), null);
  return jsonb_build_object('token', t);
end;
$$;

revoke execute on function public.portal_agreement_from_track(text, text, text) from public, anon, authenticated;
grant execute on function public.portal_agreement_from_track(text, text, text) to service_role;
revoke execute on function public.portal_track_view(text, text) from public, anon, authenticated;
grant execute on function public.portal_track_view(text, text) to service_role;

commit;
