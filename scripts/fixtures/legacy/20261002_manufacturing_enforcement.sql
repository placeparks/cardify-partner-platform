create function public.partner_expire_carts() returns void language plpgsql security definer set search_path=public as $$
declare c partner_carts; e jsonb;
begin
  for c in update partner_carts set status='expired' where status='open' and expires_at <= now() returning * loop
    -- A Stripe session opened just before cart expiry may remain payable for 24h.
    update partner_artwork set delete_after=now()+interval '24 hours' where cart_id=c.id;
    e:=jsonb_build_object('id','evt_'||replace(gen_random_uuid()::text,'-',''),'type','cart.expired','created_at',now(),'data',jsonb_build_object('id',c.id,'external_ref',c.external_ref,'status','expired'));
    insert into partner_webhook_events(id,partner_id,mode,event_type,payload) values(e->>'id',c.partner_id,c.mode,e->>'type',e);
  end loop;
end $$;

create function public.partner_enforce(p_target text,p_id text,p_reason text,p_actor text) returns void language plpgsql security definer set search_path=public as $$
begin
  if length(trim(p_reason)) < 3 then raise exception 'Reason required'; end if;
  if p_target='partner' then
    update partnership_requests set api_blocked_at=now(),api_block_reason=p_reason where id=p_id::uuid;
    update partner_api_keys set revoked_at=now() where partner_id=p_id::uuid and revoked_at is null;
    update partner_carts set status='blocked' where partner_id=p_id::uuid and status in ('open','converted');
    update partner_manufacturing_orders set status='blocked',updated_at=now() where partner_id=p_id::uuid and status in ('paid','in_production');
    update partner_artwork set state='blocked',delete_after=now()+interval '30 days' where cart_id in(select id from partner_carts where partner_id=p_id::uuid) and state not in ('deleted','deleting');
  elsif p_target='key' then
    update partner_api_keys set revoked_at=now() where id=p_id::uuid;
  elsif p_target='cart' then
    update partner_carts set status='blocked' where id=p_id;
    update partner_manufacturing_orders set status='blocked',updated_at=now() where cart_id=p_id and status in ('paid','in_production');
    update partner_artwork set state='blocked',delete_after=now()+interval '30 days' where cart_id=p_id and state not in ('deleted','deleting');
  elsif p_target='sha256' then
    insert into partner_content_blocks(sha256,reason,created_by) values(p_id,p_reason,p_actor) on conflict(sha256) do nothing;
    update partner_artwork set state='blocked',delete_after=now()+interval '30 days' where (expected_sha256=p_id or actual_sha256=p_id) and state not in ('deleted','deleting');
    update partner_carts set status='blocked' where id in (select cart_id from partner_artwork where state='blocked') and status in ('open','converted');
    update partner_manufacturing_orders set status='blocked',updated_at=now() where cart_id in (select cart_id from partner_artwork where state='blocked') and status in ('paid','in_production');
  else raise exception 'Unsupported target'; end if;
  insert into partner_audit_events(entity_type,entity_id,action,actor,details) values(p_target,p_id,'blocked',p_actor,jsonb_build_object('reason',p_reason));
end $$;
revoke all on function public.partner_expire_carts(),public.partner_enforce(text,text,text,text) from public,anon,authenticated;
grant execute on function public.partner_expire_carts(),public.partner_enforce(text,text,text,text) to service_role;

create function public.partner_claim_cleanup() returns setof partner_artwork language sql security definer set search_path=public as $$
  update partner_artwork set state='deleting' where id in (
    select id from partner_artwork where delete_after<=now() and deleted_at is null and not legal_hold
    order by delete_after limit 50 for update skip locked
  ) returning *;
$$;
revoke all on function public.partner_claim_cleanup() from public,anon,authenticated;
grant execute on function public.partner_claim_cleanup() to service_role;
