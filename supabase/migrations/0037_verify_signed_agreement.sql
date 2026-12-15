-- 0037_verify_signed_agreement.sql
-- Online agreements are signed on paper at the showroom. At Intake, staff click "Verify Signed Agreement"
-- once the consignor has signed the printed copy. The item can't be received until this is done.
-- (Agreements themselves stay locked; the check is saved on the item.)

begin;

alter table public.consignment_items
  add column agreement_verified_at timestamptz,
  add column agreement_verified_by uuid references public.profiles(id);

create function public.check_agreement_verification() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Verifying: record who did it; it can't be changed or undone afterwards
  if new.agreement_verified_at is distinct from old.agreement_verified_at then
    if old.agreement_verified_at is not null then
      raise exception 'The signed agreement for item % was already verified', old.item_code;
    end if;
    if new.agreement_id is null then
      raise exception 'Item % has no consignment agreement to verify', old.item_code;
    end if;
    new.agreement_verified_at := now();
    new.agreement_verified_by := auth.uid();
  elsif new.agreement_verified_by is distinct from old.agreement_verified_by then
    new.agreement_verified_by := old.agreement_verified_by;
  end if;

  -- Receiving: an online agreement must be verified first
  if old.current_stage = 'dropoff_pickup_courier' and new.current_stage = 'arrivals_receiving'
     and new.agreement_verified_at is null
     and exists (select 1 from public.consignment_agreements a where a.id = new.agreement_id and a.signed_via = 'online') then
    raise exception 'Verify the signed agreement for item % before receiving it', old.item_code;
  end if;
  return new;
end;
$$;

create trigger check_agreement_verification_trigger before update on public.consignment_items
  for each row execute function public.check_agreement_verification();

commit;
