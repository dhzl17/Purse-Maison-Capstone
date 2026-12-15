-- 0035_agreement_signed_in_person.sql
-- The online Consignment Agreement no longer asks for a drawn signature.
-- The customer still fills in the details, payout account and ID, ticks the declaration and types their name,
-- and the agreement is still saved and numbered (so booking and the rest of the flow work the same).
-- The consignor signs the printed agreement in person at the showroom.

begin;

-- 1. Online agreements may be saved without a signature image
alter table public.consignment_agreements drop constraint agreement_has_signature;
alter table public.consignment_agreements add constraint agreement_has_signature
  check (signature_data is not null or signature_path is not null or signed_via = 'online');

-- 2. Signing function: the signature is optional
create or replace function public.portal_sign_agreement(p_token text, p_phone4 text, p jsonb, p_ip text, p_user_agent text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  chk record;
  it public.consignment_items;
  c public.consignors;
  ag_id uuid;
  ag_no text;
  terms text := (select value from public.app_settings where key = 'agreement_terms');
  sig text := nullif(p->>'signature_path', '');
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
  -- No drawn signature online: the consignor signs the printed agreement in person.
  if sig is not null and (sig not like c.id::text || '/' || it.id::text || '/%'
     or not exists (select 1 from storage.objects where bucket_id = 'signatures' and name = sig)) then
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

commit;
