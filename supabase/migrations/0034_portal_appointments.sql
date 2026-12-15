-- Module 34: Customers book their own drop-off / pick-up / courier appointment
--   Where: Track My Items, for an item that is approved (Appointment Scheduling) and whose agreement is signed.
--   What:  the same method and date/time the staff fill in under Intake -> Appointment & Fulfillment.
--   Rules: from tomorrow up to 14 days ahead; showroom hours (Mon-Sat 10:00-19:00, Sun 13:00-19:00, last start
--          one hour before closing), on the hour or half hour; at most 2 bookings in the same hour;
--          can be changed until 24 hours before the appointment. Staff can still change it in Intake.
--   Run this AFTER 0032 (and 0033).

begin;

insert into public.app_settings (key, value) values
  ('booking_days_ahead', '14'),
  ('booking_per_hour', '2')
on conflict (key) do nothing;

alter table public.consignment_items
  add column appointment_booked_via text check (appointment_booked_via in ('staff','online'));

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

create function public.portal_book_appointment(p_token text, p_phone4 text, p_reference text, p_method text, p_at timestamptz)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
  local_at timestamp := p_at at time zone 'Asia/Manila';
  today date := (now() at time zone 'Asia/Manila')::date;
  days_ahead int := coalesce((select nullif(value, '')::int from public.app_settings where key = 'booking_days_ahead'), 14);
  per_hour int := coalesce((select nullif(value, '')::int from public.app_settings where key = 'booking_per_hour'), 2);
  open_hour int;
  taken int;
begin
  select * into chk from public.portal_check_link(p_token, 'track', p_phone4);
  if chk.problem is not null then return public.portal_error(chk.problem); end if;

  select * into it from public.consignment_items
  where item_code = p_reference and consignor_id = chk.consignor_id for update;
  if not found then return public.portal_error('item_not_found'); end if;
  if it.current_stage <> 'appointment_scheduling' then return public.portal_error('booking_closed'); end if;
  if it.agreement_id is null then return public.portal_error('sign_first'); end if;
  if it.appointment_at is not null and it.appointment_at <= now() + interval '24 hours' then
    return public.portal_error('too_late_to_change');
  end if;

  if p_method not in ('walk_in','drop_off','pickup','courier') then return public.portal_error('bad_method'); end if;
  if p_at is null or local_at::date <= today or local_at::date > today + days_ahead then
    return public.portal_error('bad_date');
  end if;
  open_hour := case when extract(isodow from local_at) = 7 then 13 else 10 end;
  if extract(minute from local_at) not in (0, 30) or extract(second from local_at) <> 0
     or local_at::time < make_time(open_hour, 0, 0) or local_at::time > time '18:00' then
    return public.portal_error('outside_hours');
  end if;

  -- one booking at a time per hour, so two customers can't take the last place together
  perform pg_advisory_xact_lock(hashtext('pm-booking-' || to_char(date_trunc('hour', local_at), 'YYYY-MM-DD HH24')));
  select count(*) into taken from public.consignment_items
  where id <> it.id
    and current_stage in ('appointment_scheduling','dropoff_pickup_courier')
    and date_trunc('hour', appointment_at at time zone 'Asia/Manila') = date_trunc('hour', local_at);
  if taken >= per_hour then return public.portal_error('slot_full'); end if;

  update public.consignment_items set
    fulfillment_method = p_method,
    appointment_at = p_at,
    appointment_booked_via = 'online'
  where id = it.id;

  return jsonb_build_object('ok', true, 'method', p_method, 'appointment_at', p_at);
end;
$$;

revoke execute on function public.portal_book_appointment(text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.portal_book_appointment(text, text, text, text, timestamptz) to service_role;
revoke execute on function public.portal_track_view(text, text) from public, anon, authenticated;
grant execute on function public.portal_track_view(text, text) to service_role;

commit;
