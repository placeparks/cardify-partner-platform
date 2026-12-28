-- Apply AFTER 20261004000000_partner_automatic_access.sql.
-- Upgrade submitted applications without requiring another form submission.
-- Declined, revoked, and blocked accounts keep their enforcement state.
begin;

-- Keep approval and enforcement fields server-owned, including installations
-- where the original setup script was accidentally rerun.
drop policy if exists "Partners can insert own request" on public.partnership_requests;
drop policy if exists "Partners can update own pending request" on public.partnership_requests;

-- Older server deployments may still explicitly insert status='pending'.
-- Route those inserts through the same locked, audited registration function.
create or replace function public.partner_activate_submitted_application()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  perform partner_register(new.user_id,new.email,new.full_name,new.business_name,new.website_url,new.audience);
  return null;
end $$;
revoke all on function public.partner_activate_submitted_application() from public,anon,authenticated;

drop trigger if exists partner_activate_submission on public.partnership_requests;
create trigger partner_activate_submission
after insert on public.partnership_requests
for each row when (new.status='pending' and new.api_blocked_at is null and new.access_revoked_at is null)
execute function public.partner_activate_submitted_application();

do $$
declare submitted record;
begin
  for submitted in
    select user_id,email,full_name,business_name,website_url,audience from public.partnership_requests
    where status='pending' and api_blocked_at is null and access_revoked_at is null
  loop
    perform public.partner_register(submitted.user_id,submitted.email,submitted.full_name,
      submitted.business_name,submitted.website_url,submitted.audience);
  end loop;
end $$;

commit;
