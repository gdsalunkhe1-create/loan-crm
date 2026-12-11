-- Motor Insurance division: separate data + roles, isolated from the loan CRM.
-- New roles: motor_manager (sub-admin for motor only), motor_agent (motor caller).
-- Loan tables' RLS lists roles explicitly (admin/manager/team_leader/agent), so the
-- two new roles get no access to loan leads; loan roles get no access to motor tables.

-- 1. Roles
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role = any (array['admin','manager','team_leader','agent','motor_manager','motor_agent']));

-- New profiles inherit the creator's org when the client doesn't send org_id
-- (the Admin Panel "Add Member" insert never sent it, leaving new users invisible under RLS).
create or replace function public.profiles_default_org()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.org_id is null then new.org_id := public.current_org_id(); end if;
  return new;
end $$;
drop trigger if exists trg_profiles_default_org on public.profiles;
create trigger trg_profiles_default_org before insert on public.profiles
  for each row execute function public.profiles_default_org();

-- Helper: admin or motor_manager. coalesce() so a NULL role fails closed.
create or replace function public.is_motor_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_user_role(), '') in ('admin','motor_manager')
$$;

-- motor_manager may add / edit motor agents only (rights limited to the motor team)
drop policy if exists motor_manager_insert_motor_agents on public.profiles;
create policy motor_manager_insert_motor_agents on public.profiles for insert
  with check (org_id = public.current_org_id()
              and coalesce(public.current_user_role(),'') = 'motor_manager'
              and role = 'motor_agent');
drop policy if exists motor_manager_update_motor_agents on public.profiles;
create policy motor_manager_update_motor_agents on public.profiles for update
  using (org_id = public.current_org_id()
         and coalesce(public.current_user_role(),'') = 'motor_manager'
         and role = 'motor_agent')
  with check (org_id = public.current_org_id() and role = 'motor_agent');

-- 2. Motor leads (one row per vehicle from the RTO/dealer sheet)
create table if not exists public.motor_leads (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null default public.current_org_id() references public.organizations(id),
  reg_no           text,
  reg_no_norm      text generated always as (upper(regexp_replace(coalesce(reg_no,''), '[^A-Za-z0-9]', '', 'g'))) stored,
  reg_date         date,
  owner_name       text,
  address          text,
  engine_no        text,
  chassis_no       text,
  make             text,
  model            text,
  variant          text,
  sale_amount      numeric,
  fuel_type        text,
  seats            integer,
  mobile           text,
  batch_name       text,
  status           text not null default 'New',
  last_disposition text,
  follow_up_at     timestamptz,
  insurer          text,
  quoted_premium   numeric,
  final_premium    numeric,
  policy_no        text,
  notes            text,
  assigned_to      uuid references public.profiles(id),
  assigned_to_name text,
  assigned_at      timestamptz,
  uploaded_by      uuid references public.profiles(id) default auth.uid(),
  last_called_at   timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
-- One row per vehicle per org (re-uploads of the same sheet skip existing vehicles)
create unique index if not exists motor_leads_org_regno_uniq
  on public.motor_leads (org_id, reg_no_norm) where reg_no_norm <> '';
create index if not exists motor_leads_assigned_idx on public.motor_leads (assigned_to, status);
create index if not exists motor_leads_regdate_idx  on public.motor_leads (org_id, reg_date);
create index if not exists motor_leads_followup_idx on public.motor_leads (assigned_to, follow_up_at);
create index if not exists motor_leads_mobile_idx   on public.motor_leads (org_id, mobile);

create or replace function public.motor_leads_touch()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' or new.assigned_to is distinct from old.assigned_to then
    new.assigned_to_name := (select full_name from public.profiles where id = new.assigned_to);
    if new.assigned_to is not null then new.assigned_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_motor_leads_touch on public.motor_leads;
create trigger trg_motor_leads_touch before insert or update on public.motor_leads
  for each row execute function public.motor_leads_touch();

alter table public.motor_leads enable row level security;
create policy motor_leads_select on public.motor_leads for select
  using (org_id = (select public.current_org_id())
         and ((select public.is_motor_admin()) or assigned_to = (select auth.uid())));
create policy motor_leads_insert on public.motor_leads for insert
  with check (org_id = (select public.current_org_id()) and (select public.is_motor_admin()));
create policy motor_leads_update on public.motor_leads for update
  using (org_id = (select public.current_org_id())
         and ((select public.is_motor_admin()) or assigned_to = (select auth.uid())))
  with check (org_id = (select public.current_org_id()));
create policy motor_leads_delete on public.motor_leads for delete
  using (org_id = (select public.current_org_id()) and (select public.is_motor_admin()));

-- Agents may only change working fields on their own leads, never reassign or edit vehicle data
create or replace function public.motor_leads_agent_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.is_motor_admin() then
    if new.assigned_to is distinct from old.assigned_to
       or new.org_id is distinct from old.org_id
       or new.reg_no is distinct from old.reg_no
       or new.mobile is distinct from old.mobile then
      raise exception 'Only the motor manager can reassign or edit vehicle details';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_motor_leads_agent_guard on public.motor_leads;
create trigger trg_motor_leads_agent_guard before update on public.motor_leads
  for each row execute function public.motor_leads_agent_guard();

-- 3. Motor call log
create table if not exists public.motor_calls (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null default public.current_org_id() references public.organizations(id),
  motor_lead_id uuid not null references public.motor_leads(id) on delete cascade,
  agent_id      uuid not null default auth.uid() references public.profiles(id),
  disposition   text not null,
  notes         text,
  follow_up_at  timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists motor_calls_lead_idx  on public.motor_calls (motor_lead_id, created_at desc);
create index if not exists motor_calls_agent_idx on public.motor_calls (agent_id, created_at desc);

alter table public.motor_calls enable row level security;
create policy motor_calls_select on public.motor_calls for select
  using (org_id = (select public.current_org_id())
         and ((select public.is_motor_admin()) or agent_id = (select auth.uid())));
create policy motor_calls_insert on public.motor_calls for insert
  with check (org_id = (select public.current_org_id())
              and agent_id = (select auth.uid())
              and coalesce((select public.current_user_role()),'') in ('admin','motor_manager','motor_agent'));
create policy motor_calls_delete on public.motor_calls for delete
  using (org_id = (select public.current_org_id()) and (select public.is_motor_admin()));

-- 4. Month-day of registration (policy renews on the registration anniversary) for renewal-window filters
alter table public.motor_leads add column if not exists reg_mmdd integer
  generated always as ((extract(month from reg_date) * 100 + extract(day from reg_date))::integer) stored;
create index if not exists motor_leads_mmdd_idx on public.motor_leads (org_id, reg_mmdd);
