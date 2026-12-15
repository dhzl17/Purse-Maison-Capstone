-- Module 33: Portal consignment inquiries appear in Client Inquiries once they pass qualification
--   When an item that the customer sent from the online portal (submitted_via = 'online') moves past
--   Lead Qualification to a working stage, one Client Inquiry is added automatically:
--   role Consignor, source = the item's inquiry channel (Website by default), linked to the consignor,
--   the item and the customer profile. It is auto-assigned to the least busy sales associate
--   (status Assigned, result None), like any new inquiry. Rejected or cancelled items are not added.
--   Run this AFTER 0032_customer_forms.sql.
--   The trigger watches every update (not only "update of current_stage") because qualifying an item
--   changes its lead status, and the stage is then moved by another trigger.

begin;

create function public.add_portal_inquiry_on_qualify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  c public.consignors;
  cust uuid;
begin
  if new.submitted_via is distinct from 'online'
     or old.current_stage not in ('customer_inquiry', 'lead_qualification')
     or new.current_stage in ('customer_inquiry', 'lead_qualification', 'closed_rejected', 'closed_fake', 'archived')
     or exists (select 1 from public.inquiries where item_id = new.id) then
    return new;
  end if;

  select * into c from public.consignors where id = new.consignor_id;
  if not found then return new; end if;
  select id into cust from public.customers where consignor_id = c.id order by created_at limit 1;

  begin
    insert into public.inquiries (client_name, client_phone, client_email, client_role, inquiry_channel,
                                  consignor_id, item_id, customer_id)
    values (c.full_name, c.phone, c.email, 'consignor', coalesce(new.inquiry_channel, 'website'),
            c.id, new.id, cust);
  exception when check_violation then
    -- Contact details that don't pass the inquiry rules: still record the inquiry, without them.
    begin
      insert into public.inquiries (client_name, client_role, inquiry_channel, consignor_id, item_id, customer_id)
      values (c.full_name, 'consignor', coalesce(new.inquiry_channel, 'website'), c.id, new.id, cust);
    exception when others then
      raise warning 'Client inquiry for item % could not be added: %', new.item_code, sqlerrm;
    end;
  end;
  return new;
end;
$$;

revoke execute on function public.add_portal_inquiry_on_qualify() from public, anon, authenticated;

create trigger add_portal_inquiry_on_qualify_trigger
  after update on public.consignment_items
  for each row
  when (old.current_stage is distinct from new.current_stage)
  execute function public.add_portal_inquiry_on_qualify();

commit;
