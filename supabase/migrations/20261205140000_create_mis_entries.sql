-- MIS register (applied to live project pvnzeueldfmxhesmoetc on 2026-12-05)
create table public.mis_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default current_org_id() references public.organizations(id),
  mis_month date not null, entry_date date, location text, app_id text, name text, mobile text, dob date,
  salary numeric, company_name text, company_cat text, source text, salary_account text, tme text,
  agent_id uuid references public.profiles(id) on delete set null, tl text, bank text, field text,
  login_amt numeric, disb_amt numeric, personal_email text, revenue numeric, dsa text, remark text,
  import_sheet text, created_by uuid default auth.uid(),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index mis_entries_org_month_idx on public.mis_entries(org_id, mis_month desc);
create index mis_entries_agent_idx on public.mis_entries(agent_id, mis_month desc);
create or replace function public.mis_touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
create trigger trg_mis_touch before update on public.mis_entries for each row execute function public.mis_touch_updated_at();
alter table public.mis_entries enable row level security;
create policy mis_admin_select on public.mis_entries for select to authenticated
  using (org_id = current_org_id() and coalesce(current_user_role(),'') in ('admin','manager'));
create policy mis_admin_insert on public.mis_entries for insert to authenticated
  with check (org_id = current_org_id() and coalesce(current_user_role(),'') in ('admin','manager'));
create policy mis_admin_update on public.mis_entries for update to authenticated
  using (org_id = current_org_id() and coalesce(current_user_role(),'') in ('admin','manager'))
  with check (org_id = current_org_id() and coalesce(current_user_role(),'') in ('admin','manager'));
create policy mis_admin_delete on public.mis_entries for delete to authenticated
  using (org_id = current_org_id() and coalesce(current_user_role(),'') in ('admin','manager'));
create or replace function public.get_my_mis()
returns table (id uuid, mis_month date, entry_date date, app_id text, name text, mobile text, dob date,
  salary numeric, company_name text, tme text, tl text, bank text, field text, login_amt numeric, disb_amt numeric)
language sql stable security definer set search_path = public as $$
  select m.id, m.mis_month, m.entry_date, m.app_id, m.name, m.mobile, m.dob, m.salary, m.company_name,
         m.tme, m.tl, m.bank, m.field, m.login_amt, m.disb_amt
  from public.mis_entries m
  where auth.uid() is not null and m.agent_id = auth.uid() and m.org_id = current_org_id()
  order by m.mis_month desc, m.entry_date desc nulls last;
$$;
revoke all on function public.get_my_mis() from public, anon;
grant execute on function public.get_my_mis() to authenticated;
