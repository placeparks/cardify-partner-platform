-- Run after the existing partnership migrations. No artwork bytes are stored in JSON.
alter table public.partnership_requests
  add column if not exists affiliate_code text,
  add column if not exists terms_version text,
  add column if not exists terms_accepted_at timestamptz,
  add column if not exists api_blocked_at timestamptz,
  add column if not exists api_block_reason text;

-- Applications are written by authenticated server routes. The old policies allowed
-- a pending applicant to change approval/key fields directly through PostgREST.
drop policy if exists "Partners can insert own request" on public.partnership_requests;
drop policy if exists "Partners can update own pending request" on public.partnership_requests;

create table public.partner_api_keys (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partnership_requests(id),
  mode text not null check (mode in ('test','live')),
  key_hash text not null unique,
  key_prefix text not null,
  created_at timestamptz not null default now(), revoked_at timestamptz
);
create unique index partner_active_key on public.partner_api_keys(partner_id,mode) where revoked_at is null;
create table public.partner_api_rate_windows (
  key_id uuid not null references public.partner_api_keys(id), window_at timestamptz not null,
  requests integer not null, primary key(key_id,window_at)
);
create table public.partner_carts (
  id text primary key,
  partner_id uuid not null references public.partnership_requests(id),
  api_key_id uuid not null references public.partner_api_keys(id),
  mode text not null check (mode in ('test','live')),
  status text not null default 'open' check (status in ('open','converted','expired','blocked','cancelled')),
  external_ref text, card_count integer not null check(card_count > 0), card_stock text not null check(card_stock='standard'),
  affiliate_code text not null, return_url text,
  certification jsonb not null check(certification @> '{"client_supplied":true,"reproduction_authorized":true,"manufacturing_only":true}'::jsonb),
  certification_text jsonb not null, submitted_by uuid not null,
  idempotency_key text not null, request_hash text not null,
  checkout_token_hash text not null unique, checkout_url text not null,
  order_id text unique,
  created_at timestamptz not null default now(), expires_at timestamptz not null,
  unique(partner_id,mode,idempotency_key)
);
create table public.partner_artwork (
  id uuid primary key default gen_random_uuid(), cart_id text not null references public.partner_carts(id),
  item_index integer not null, side text not null check(side in ('front','back')), quantity integer not null,
  source_url text, source_origin text not null, client_supplied boolean not null default true check(client_supplied),
  expected_sha256 text not null, actual_sha256 text,
  storage_path text unique, state text not null default 'pending' check(state in ('pending','stored','processed','deleting','deleted','blocked')),
  received_at timestamptz, processed_at timestamptz, deleted_at timestamptz,
  delete_after timestamptz, legal_hold boolean not null default false,
  ingestion_attempts integer not null default 0, next_attempt_at timestamptz not null default now(), last_error text,
  unique(cart_id,item_index,side)
);
create table public.partner_manufacturing_orders (
  id text primary key, cart_id text not null unique references public.partner_carts(id),
  partner_id uuid not null references public.partnership_requests(id), mode text not null check(mode='live'),
  status text not null check(status in ('paid','in_production','shipped','cancelled','blocked')),
  shipment jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table public.partner_audit_events (
  id bigint generated always as identity primary key, partner_id uuid,
  entity_type text not null, entity_id text not null, action text not null,
  actor text not null, details jsonb not null default '{}', created_at timestamptz not null default now()
);
create table public.partner_content_blocks (
  sha256 text primary key check(sha256 ~ '^[a-f0-9]{64}$'), reason text not null,
  created_at timestamptz not null default now(), created_by text not null
);
create table public.partner_takedown_cases (
  id uuid primary key default gen_random_uuid(), partner_id uuid references public.partnership_requests(id),
  cart_id text references public.partner_carts(id), sha256 text,
  notice jsonb not null, counter_notice jsonb, status text not null default 'received'
    check(status in ('received','under_review','actioned','counter_notice','court_action','resolved','rejected')),
  repeat_infringement boolean not null default false, admin_notes text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table public.partner_webhook_settings (
  partner_id uuid not null references public.partnership_requests(id), mode text not null check(mode in ('test','live')),
  url text not null, secret_ciphertext text not null, primary key(partner_id,mode)
);
create table public.partner_webhook_events (
  id text primary key, partner_id uuid not null references public.partnership_requests(id), mode text not null,
  event_type text not null, payload jsonb not null,
  attempts integer not null default 0, next_attempt_at timestamptz not null default now(), delivered_at timestamptz,
  created_at timestamptz not null default now()
);

-- All manufacturing tables are service-only. Access is scoped in server handlers.
do $$ declare t text; begin
  foreach t in array array['partner_api_keys','partner_api_rate_windows','partner_carts','partner_artwork','partner_manufacturing_orders','partner_audit_events','partner_content_blocks','partner_takedown_cases','partner_webhook_settings','partner_webhook_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

create function public.partner_audit() returns trigger language plpgsql set search_path=public as $$
declare snapshot jsonb; pid uuid; eid text;
begin
  snapshot := to_jsonb(new);
  pid := nullif(snapshot->>'partner_id','')::uuid;
  eid := coalesce(snapshot->>'id',snapshot->>'sha256',snapshot->>'partner_id');
  -- Exclude secrets, file URLs and personal notice contents from long-lived audit records.
  snapshot := snapshot - array['key_hash','checkout_url','checkout_token_hash','source_url','secret_ciphertext','notice','counter_notice'];
  insert into partner_audit_events(partner_id,entity_type,entity_id,action,actor,details)
    values(pid,TG_TABLE_NAME,eid,TG_OP,coalesce(current_setting('request.jwt.claim.sub',true),'service'),snapshot);
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array array['partner_api_keys','partner_carts','partner_artwork','partner_manufacturing_orders','partner_content_blocks','partner_takedown_cases','partner_webhook_settings'] loop
    execute format('create trigger audit_changes after insert or update on public.%I for each row execute function public.partner_audit()',t);
  end loop;
end $$;
create function public.partner_audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'Audit events are append-only'; end $$;
create trigger immutable_audit before update or delete on public.partner_audit_events for each row execute function public.partner_audit_immutable();

create function public.partner_rotate_key(p_partner uuid,p_mode text,p_hash text,p_prefix text) returns void
language plpgsql security definer set search_path=public as $$
begin
  perform 1 from partnership_requests where id=p_partner and status='approved' and api_blocked_at is null for update;
  if not found then raise exception 'Partner unavailable'; end if;
  update partner_api_keys set revoked_at=now() where partner_id=p_partner and mode=p_mode and revoked_at is null;
  insert into partner_api_keys(partner_id,mode,key_hash,key_prefix) values(p_partner,p_mode,p_hash,p_prefix);
end $$;

create function public.partner_rate_limit(p_key uuid,p_limit integer) returns boolean
language plpgsql security definer set search_path=public as $$
declare n integer;
begin
  insert into partner_api_rate_windows(key_id,window_at,requests) values(p_key,date_trunc('minute',now()),1)
    on conflict(key_id,window_at) do update set requests=partner_api_rate_windows.requests+1 returning requests into n;
  return n <= greatest(1,least(p_limit,600));
end $$;

create function public.partner_create_cart(p_cart jsonb,p_files jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare existing partner_carts; item jsonb; result partner_carts;
begin
  -- Serialize retries across all instances, and key rotation/blocking against writes.
  perform 1 from partnership_requests where id=(p_cart->>'partner_id')::uuid and status='approved' and api_blocked_at is null for update;
  if not found then raise exception 'Partner unavailable'; end if;
  perform 1 from partner_api_keys where id=(p_cart->>'api_key_id')::uuid and revoked_at is null;
  if not found then raise exception 'Key revoked'; end if;
  select * into existing from partner_carts where partner_id=(p_cart->>'partner_id')::uuid and mode=p_cart->>'mode' and idempotency_key=p_cart->>'idempotency_key';
  if found then
    if existing.request_hash <> p_cart->>'request_hash' then return jsonb_build_object('conflict',true); end if;
    return to_jsonb(existing);
  end if;
  if exists(select 1 from jsonb_array_elements(p_files) f join partner_content_blocks b on b.sha256=f->>'expected_sha256') then return jsonb_build_object('blocked',true); end if;
  insert into partner_carts select * from jsonb_populate_record(null::partner_carts,p_cart) returning * into result;
  for item in select * from jsonb_array_elements(p_files) loop
    insert into partner_artwork(cart_id,item_index,side,quantity,source_url,source_origin,expected_sha256)
      values(result.id,(item->>'item_index')::integer,item->>'side',(item->>'quantity')::integer,item->>'source_url',item->>'source_origin',item->>'expected_sha256');
  end loop;
  return to_jsonb(result);
end $$;

create function public.partner_order_event(p_cart text,p_order text,p_status text,p_shipment jsonb default null) returns void
language plpgsql security definer set search_path=public as $$
declare c partner_carts; previous text; e jsonb;
begin
  select * into c from partner_carts where id=p_cart for update;
  if not found or c.mode <> 'live' then raise exception 'Live cart required'; end if;
  if c.order_id is not null and c.order_id <> p_order then raise exception 'Cart already converted'; end if;
  if p_status not in ('paid','in_production','shipped','cancelled','blocked') then raise exception 'Invalid status'; end if;
  select status into previous from partner_manufacturing_orders where cart_id=p_cart;
  if previous = p_status then return; end if;
  -- A replayed payment notification must never roll production back or retry forever
  -- after shipping/cancellation/hold. The cart-to-order identity was checked above.
  if previous is not null and p_status='paid' then return; end if;
  if p_status <> 'cancelled' and (
    c.status in ('blocked','cancelled') or exists(select 1 from partnership_requests where id=c.partner_id and api_blocked_at is not null)
    or exists(select 1 from partner_artwork where cart_id=p_cart and state='blocked')
  ) then raise exception 'Manufacturing hold'; end if;
  if previous is null and p_status <> 'paid' then raise exception 'Payment must be recorded first'; end if;
  if previous in ('shipped','cancelled') and p_status <> 'cancelled' then raise exception 'Terminal order state'; end if;
  if p_status='in_production' and exists(select 1 from partner_artwork where cart_id=p_cart and state not in ('stored','processed')) then raise exception 'Files not ready'; end if;
  if p_status='shipped' and previous <> 'in_production' then raise exception 'Production must precede shipment'; end if;
  insert into partner_manufacturing_orders(id,cart_id,partner_id,mode,status,shipment)
    values(p_order,p_cart,c.partner_id,'live',p_status,p_shipment)
    on conflict(id) do update set status=excluded.status,shipment=excluded.shipment,updated_at=now();
  update partner_carts set status=case when p_status='cancelled' then 'cancelled' else 'converted' end,order_id=p_order where id=p_cart;
  if p_status='paid' then update partner_artwork set delete_after=null where cart_id=p_cart and deleted_at is null; end if;
  if p_status='in_production' then update partner_artwork set state='processed',processed_at=now() where cart_id=p_cart; end if;
  if p_status in ('shipped','cancelled') then update partner_artwork set delete_after=now()+interval '30 days' where cart_id=p_cart; end if;
  e := jsonb_build_object('id','evt_'||replace(gen_random_uuid()::text,'-',''),'type','order.'||p_status,'created_at',now(),'data',jsonb_build_object('id',p_order,'cart_id',p_cart,'external_ref',c.external_ref,'status',p_status,'shipment',p_shipment));
  insert into partner_webhook_events(id,partner_id,mode,event_type,payload) values(e->>'id',c.partner_id,c.mode,e->>'type',e);
end $$;

-- Never allow RPC invocation with public or signed-in browser credentials.
revoke all on function public.partner_rotate_key(uuid,text,text,text) from public,anon,authenticated;
revoke all on function public.partner_rate_limit(uuid,integer) from public,anon,authenticated;
revoke all on function public.partner_create_cart(jsonb,jsonb) from public,anon,authenticated;
revoke all on function public.partner_order_event(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.partner_rotate_key(uuid,text,text,text), public.partner_rate_limit(uuid,integer), public.partner_create_cart(jsonb,jsonb), public.partner_order_event(text,text,text,jsonb) to service_role;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('partner-artwork','partner-artwork',false,20971520,array['image/png','image/jpeg']) on conflict(id) do nothing;
create index partner_artwork_cleanup on partner_artwork(delete_after) where deleted_at is null;
create index partner_events_delivery on partner_webhook_events(next_attempt_at) where delivered_at is null;
