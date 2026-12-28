-- Run only in a disposable, empty local DB via psql -Xv ON_ERROR_STOP=1.
begin;
create role anon;
create role authenticated;
create table public.partnership_requests (id uuid primary key, status text, api_blocked_at timestamptz, access_revoked_at timestamptz);
create table public.partner_api_keys (id uuid primary key, partner_id uuid, mode text, revoked_at timestamptz);
create table public.partner_carts (id text primary key, partner_id uuid, api_key_id uuid, mode text, settlement text,
  customer_payment_only boolean, widget_session_id uuid, connect_account_id text, idempotency_key text, status text, expires_at timestamptz);
set local tcgp.mcp_partner_id = '00000000-0000-4000-8000-000000000001';
set local tcgp.mcp_key_id = '00000000-0000-4000-8000-000000000002';
insert into partnership_requests values(current_setting('tcgp.mcp_partner_id')::uuid,'approved');
insert into partner_api_keys values
  (current_setting('tcgp.mcp_key_id')::uuid,current_setting('tcgp.mcp_partner_id')::uuid,'live'),
  ('00000000-0000-4000-8000-000000000003',current_setting('tcgp.mcp_partner_id')::uuid,'live');
insert into partner_carts select 'legacy',partner_id,id,'live','hosted',true,null,null,'old','open',now()+interval '1 day'
  from partner_api_keys where id=current_setting('tcgp.mcp_key_id')::uuid;
\ir ../supabase/migrations/20261228170000_bind_mcp_pricing.sql
do $test$
declare
  authorized partner_carts;
  ordinary partner_carts;
begin
  select * into strict authorized from partner_carts where id='legacy';
  assert authorized.pricing_channel='mcp';
  ordinary:=authorized;
  ordinary.id:='ordinary';
  ordinary.api_key_id:='00000000-0000-4000-8000-000000000003';
  ordinary.idempotency_key:='mcp:'||repeat('a',64);
  begin
    insert into partner_carts select ordinary.*;
    raise exception 'unapproved channel accepted';
  exception when insufficient_privilege then null; end;
  ordinary.pricing_channel:=null;
  insert into partner_carts select ordinary.* returning * into ordinary;
  assert ordinary.pricing_channel='partner';
  begin
    update partner_carts set pricing_channel='mcp' where id='ordinary';
    raise exception 'immutable channel changed';
  exception when check_violation then null; end;
  authorized.id:='fresh';
  authorized.pricing_channel:=null;
  insert into partner_carts select authorized.* returning * into authorized;
  assert authorized.pricing_channel='mcp';
  authorized.id:='invalid';
  authorized.customer_payment_only:=false;
  begin
    insert into partner_carts select authorized.*;
    raise exception 'unscoped funding accepted';
  exception when insufficient_privilege then null; end;
  authorized.customer_payment_only:=true;
  authorized.partner_id:=gen_random_uuid();
  begin
    insert into partner_carts select authorized.*;
    raise exception 'credential owner mismatch accepted';
  exception when insufficient_privilege then null; end;
  authorized.partner_id:=ordinary.partner_id;
  update partner_api_keys set revoked_at=now() where id=authorized.api_key_id;
  begin
    insert into partner_carts select authorized.*;
    raise exception 'revoked credential accepted';
  exception when insufficient_privilege then null; end;
  insert into partner_carts(id,pricing_channel,widget_session_id) values('widget',null,gen_random_uuid());
  assert (select pricing_channel from partner_carts where id='widget')='partner';
end
$test$;
rollback;
