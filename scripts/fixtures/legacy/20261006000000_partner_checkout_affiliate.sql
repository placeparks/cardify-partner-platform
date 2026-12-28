-- Additive: no existing orders, artwork, keys, or affiliate rewards are changed.
alter table public.partnership_requests
  add column if not exists checkout_affiliate_code text,
  add column if not exists checkout_affiliate_updated_at timestamptz;

comment on column public.partnership_requests.checkout_affiliate_code is
  'Opt-in default for new API/widget carts; ownership verified by the main checkout server. NULL means disabled.';
comment on column public.partner_carts.affiliate_code is
  'Snapshot of the partner opt-in affiliate code at cart creation, or NULL. Checkout revalidates eligibility; customers may remove or replace it.';

create or replace function public.partner_set_checkout_affiliate(p_partner uuid, p_actor uuid, p_code text)
returns void language plpgsql security definer set search_path=public as $$
declare previous text;
begin
  select checkout_affiliate_code into previous from partnership_requests
    where id=p_partner and user_id=p_actor and status='approved' and api_blocked_at is null for update;
  if not found then raise exception 'Partner unavailable'; end if;
  if p_code is not null and p_code !~ '^[A-Z0-9-]{1,64}$' then raise exception 'Invalid affiliate code'; end if;
  if previous is not distinct from p_code then return; end if;
  update partnership_requests set checkout_affiliate_code=p_code, checkout_affiliate_updated_at=now() where id=p_partner;
  insert into partner_audit_events(partner_id,entity_type,entity_id,action,actor,details)
    values(p_partner,'affiliate_preference',p_partner::text,'updated',p_actor::text,
      jsonb_build_object('enabled',p_code is not null,'previous_code',previous,'code',p_code));
end $$;
revoke all on function public.partner_set_checkout_affiliate(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.partner_set_checkout_affiliate(uuid,uuid,text) to service_role;
