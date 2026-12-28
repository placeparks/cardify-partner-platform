-- psql -X -v partner_id=... -v key_id=... -f scripts/apply-pricing-channel.sql
-- Default is a rollback. Supply -v publish=on only for an approved release.
\set ON_ERROR_STOP on
\if :{?publish}
\else
  \set publish off
\endif
begin;
set local tcgp.mcp_partner_id = :'partner_id';
set local tcgp.mcp_key_id = :'key_id';
\ir ../supabase/migrations/20261228170000_bind_mcp_pricing.sql
select pricing_channel, count(*) from public.partner_carts group by 1;
\if :publish
  commit;
\else
  rollback;
\endif
