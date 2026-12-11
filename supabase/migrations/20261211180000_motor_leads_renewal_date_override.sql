-- Actual policy expiry / renewal date entered by the agent. Overrides the
-- registration-anniversary estimate everywhere (list, filters, sorting, exports).
alter table public.motor_leads add column if not exists renewal_date date;
comment on column public.motor_leads.renewal_date is 'Actual policy expiry / renewal date entered by agent; overrides the registration-anniversary estimate';
alter table public.motor_leads add column if not exists renewal_mmdd integer
  generated always as (coalesce(
    (extract(month from renewal_date) * 100 + extract(day from renewal_date))::integer,
    (extract(month from reg_date) * 100 + extract(day from reg_date))::integer)) stored;
create index if not exists motor_leads_renewal_mmdd_idx on public.motor_leads (org_id, renewal_mmdd);
