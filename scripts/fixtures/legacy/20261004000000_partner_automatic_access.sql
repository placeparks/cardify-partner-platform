-- Additive migration: retain existing applications, artwork, financial terms and audit history.
alter table public.partnership_requests
  add column if not exists auto_approved_at timestamptz,
  add column if not exists access_revoked_at timestamptz,
  add column if not exists access_revoked_by text,
  add column if not exists welcome_email_sent_at timestamptz,
  add column if not exists welcome_email_attempts integer not null default 0,
  add column if not exists welcome_email_next_attempt_at timestamptz,
  add column if not exists welcome_email_claim_until timestamptz,
  add column if not exists welcome_email_claim_token uuid,
  add column if not exists welcome_email_last_error text;

create or replace function public.partner_register(
  p_user uuid, p_email text, p_full_name text, p_business_name text, p_website_url text, p_audience text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare partner partnership_requests;
begin
  -- Serialize initial signup retries as well as changes to an existing account.
  perform pg_advisory_xact_lock(hashtextextended('partner-signup:'||p_user::text,0));
  select * into partner from partnership_requests where user_id=p_user for update;
  if found then
    if partner.api_blocked_at is not null or partner.access_revoked_at is not null or partner.status='declined' then
      return jsonb_build_object('blocked',true);
    end if;
    if partner.status='approved' then return jsonb_build_object('partner',to_jsonb(partner),'created',false); end if;
    update partnership_requests set email=p_email, full_name=p_full_name, business_name=p_business_name,
      website_url=p_website_url, audience=p_audience, status='approved',
      widget_partner_key=coalesce(widget_partner_key,'partner_'||replace(gen_random_uuid()::text,'-','')),
      auto_approved_at=now(), reviewed_at=now(), reviewed_by='automatic signup', updated_at=now(),
      welcome_email_next_attempt_at=now()
      where id=partner.id returning * into partner;
  else
    insert into partnership_requests(user_id,email,full_name,business_name,website_url,audience,proposed_percentage,
      status,widget_partner_key,auto_approved_at,reviewed_at,reviewed_by,welcome_email_next_attempt_at)
      values(p_user,p_email,p_full_name,p_business_name,p_website_url,p_audience,0,
        'approved','partner_'||replace(gen_random_uuid()::text,'-',''),now(),now(),'automatic signup',now())
      returning * into partner;
  end if;
  insert into partner_audit_events(partner_id,entity_type,entity_id,action,actor,details)
    values(partner.id,'partnership',partner.id::text,'automatically_approved',p_user::text,
      jsonb_build_object('source','application','artwork_rights_verified',false));
  return jsonb_build_object('partner',to_jsonb(partner),'created',true);
end $$;

create or replace function public.partner_revoke_access(p_partner uuid,p_revision timestamptz,p_reason text,p_actor text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare partner partnership_requests;
begin
  if length(trim(p_reason)) < 3 or length(p_reason)>2000 then raise exception 'Reason required'; end if;
  select * into partner from partnership_requests where id=p_partner for update;
  if not found then return jsonb_build_object('missing',true); end if;
  if p_revision is null or partner.updated_at is distinct from p_revision then return jsonb_build_object('conflict',true); end if;
  if partner.api_blocked_at is not null then return jsonb_build_object('partner',to_jsonb(partner),'already_revoked',true); end if;
  -- Existing enforcement atomically revokes keys and holds carts, artwork and unshipped work.
  perform partner_enforce('partner',p_partner::text,trim(p_reason),p_actor);
  update partnership_requests set access_revoked_at=now(),access_revoked_by=p_actor,updated_at=now(),
    welcome_email_next_attempt_at=null, welcome_email_claim_until=null, welcome_email_claim_token=null
    where id=p_partner returning * into partner;
  insert into partner_audit_events(partner_id,entity_type,entity_id,action,actor,details)
    values(p_partner,'partnership',p_partner::text,'access_revoked',p_actor,jsonb_build_object('reason',trim(p_reason)));
  return jsonb_build_object('partner',to_jsonb(partner));
end $$;

create or replace function public.partner_claim_welcome_email(p_partner uuid default null)
returns setof partnership_requests language sql security definer set search_path=public as $$
  update partnership_requests set welcome_email_attempts=welcome_email_attempts+1,
    welcome_email_claim_until=now()+interval '5 minutes', welcome_email_claim_token=gen_random_uuid()
  where id in (
    select id from partnership_requests
    where (p_partner is null or id=p_partner) and status='approved' and api_blocked_at is null
      and access_revoked_at is null and welcome_email_sent_at is null and welcome_email_next_attempt_at<=now()
      and (welcome_email_claim_until is null or welcome_email_claim_until<now())
    order by welcome_email_next_attempt_at limit 1 for update skip locked
  ) returning *;
$$;

revoke all on function public.partner_register(uuid,text,text,text,text,text),
  public.partner_revoke_access(uuid,timestamptz,text,text),public.partner_claim_welcome_email(uuid) from public,anon,authenticated;
grant execute on function public.partner_register(uuid,text,text,text,text,text),
  public.partner_revoke_access(uuid,timestamptz,text,text),public.partner_claim_welcome_email(uuid) to service_role;
