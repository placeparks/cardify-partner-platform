-- Run in a transaction with tcgp.mcp_partner_id and tcgp.mcp_key_id set
-- locally by the operator. Never infer a grant from a request, domain or prefix.
-- For an empty installation with no MCP history both settings may be omitted.
set local lock_timeout = '3s';
set local statement_timeout = '30s';

alter table public.partner_api_keys
  add column mcp_partner_id uuid,
  add constraint mcp_key_owner check (mcp_partner_id is null or
    (partner_id is not null and partner_id = mcp_partner_id and mode = 'live'));
alter table public.partner_carts
  add column pricing_channel text not null default 'partner',
  add constraint cart_pricing_channel check (pricing_channel in ('partner', 'mcp'));

do $grant$
declare
  owner_id uuid := nullif(current_setting('tcgp.mcp_partner_id',true),'')::uuid;
  credential uuid := nullif(current_setting('tcgp.mcp_key_id',true),'')::uuid;
begin
  if credential is null and owner_id is null then
    if exists(select 1 from public.partner_carts where customer_payment_only and idempotency_key like 'mcp:%') then
      raise exception 'Verify the existing MCP integration before migration';
    end if;
    return;
  end if;
  update public.partner_api_keys k set mcp_partner_id=owner_id
    where k.id=credential and k.partner_id=owner_id and k.mode='live' and k.revoked_at is null
      and exists (select 1 from public.partnership_requests p where p.id=owner_id
                  and p.status='approved' and p.api_blocked_at is null and p.access_revoked_at is null);
  if not found then raise exception 'Expected an approved partner and matching live credential'; end if;

  -- Abort on mixed-use keys. Review orphaned in-flight orders separately.
  if exists(select 1 from public.partner_carts c where c.api_key_id=credential and
    (c.partner_id is distinct from owner_id or c.mode is distinct from 'live'
     or c.settlement is distinct from 'hosted' or c.customer_payment_only is not true
     or c.connect_account_id is not null or c.widget_session_id is not null)) then
    raise exception 'The selected credential is not dedicated to hosted customer checkout';
  end if;
  if exists(select 1 from public.partner_carts c where c.partner_id=owner_id and c.api_key_id is distinct from credential
    and c.customer_payment_only and c.idempotency_key like 'mcp:%' and c.expires_at > now()
    and c.status in ('open','validating')) then
    raise exception 'Review unexpired preparations on other credentials before switching';
  end if;
  update public.partner_carts set pricing_channel='mcp'
    where api_key_id=credential and partner_id=owner_id;
end
$grant$;

create function public.enforce_partner_pricing_channel() returns trigger
language plpgsql security invoker set search_path = '' as $guard$
declare
  authorized_owner uuid;
begin
  if tg_op = 'UPDATE' then
    if new.pricing_channel is distinct from old.pricing_channel or
      (old.pricing_channel = 'mcp' and
       (new.partner_id is distinct from old.partner_id or new.api_key_id is distinct from old.api_key_id
       or new.mode is distinct from old.mode or new.settlement is distinct from old.settlement
       or new.customer_payment_only is not true or new.connect_account_id is not null
       or new.widget_session_id is not null)) then
      raise exception 'Cart pricing identity is immutable' using errcode='23514';
    end if;
    return new;
  end if;

  if new.api_key_id is not null then
    select k.mcp_partner_id into authorized_owner from public.partner_api_keys k
      where k.id=new.api_key_id and k.partner_id=new.partner_id and k.mode=new.mode
      and k.revoked_at is null for share;
    if not found then raise exception 'Invalid cart credential' using errcode='42501'; end if;
  end if;
  if authorized_owner is not null then
    if authorized_owner is distinct from new.partner_id or new.mode is distinct from 'live'
       or new.customer_payment_only is not true or new.settlement is distinct from 'hosted'
       or new.connect_account_id is not null or new.widget_session_id is not null then
      raise exception 'Invalid checkout mode for this integration' using errcode='42501';
    end if;
    new.pricing_channel := 'mcp';
  else
    if new.pricing_channel='mcp' then raise exception 'Missing MCP grant' using errcode='42501'; end if;
    -- jsonb_populate_record supplies explicit NULLs even for defaulted columns.
    new.pricing_channel := 'partner';
  end if;
  return new;
end
$guard$;
revoke all on function public.enforce_partner_pricing_channel() from public, anon, authenticated;
create trigger enforce_partner_pricing_channel before insert or update of
  pricing_channel, partner_id, api_key_id, mode, settlement, customer_payment_only, connect_account_id, widget_session_id
  on public.partner_carts for each row execute function public.enforce_partner_pricing_channel();
notify pgrst, 'reload schema';
