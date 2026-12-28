-- Customers may enter an affiliate code at TCGPlaytest checkout. An API partner
-- does not need to own or link a code to submit a manufacturing cart.
-- Preserve historical codes and their audit records; new carts leave this null.
alter table public.partner_carts alter column affiliate_code drop not null;
comment on column public.partner_carts.affiliate_code is
  'Legacy cart attribution. New carts leave this null; customer-entered codes are validated and recorded by the main checkout.';
