-- Daily targets per motor agent (agent sets own; motor manager/admin can set any)
create table if not exists public.motor_agent_targets (
  agent_id          uuid primary key references public.profiles(id) on delete cascade,
  org_id            uuid not null default public.current_org_id() references public.organizations(id),
  daily_calls       integer not null default 80 check (daily_calls between 0 and 2000),
  daily_conversions integer not null default 2  check (daily_conversions between 0 and 500),
  updated_at        timestamptz not null default now()
);
alter table public.motor_agent_targets enable row level security;
create policy mat_select on public.motor_agent_targets for select
  using (org_id = (select public.current_org_id()) and ((select public.is_motor_admin()) or agent_id = (select auth.uid())));
create policy mat_insert on public.motor_agent_targets for insert
  with check (org_id = (select public.current_org_id()) and ((select public.is_motor_admin()) or agent_id = (select auth.uid())));
create policy mat_update on public.motor_agent_targets for update
  using (org_id = (select public.current_org_id()) and ((select public.is_motor_admin()) or agent_id = (select auth.uid())))
  with check (org_id = (select public.current_org_id()));

-- Leaderboard across motor agents (agents can't read each other's calls directly under RLS)
create or replace function public.motor_leaderboard(p_from timestamptz, p_to timestamptz)
returns table (agent_id uuid, full_name text, calls bigint, conversions bigint, interested bigint)
language sql stable security definer set search_path = public as $$
  select p.id, p.full_name,
         count(c.id) as calls,
         count(c.id) filter (where c.disposition = 'Converted') as conversions,
         count(c.id) filter (where c.disposition in ('Interested','Quote Sent','Lead')) as interested
  from public.profiles p
  left join public.motor_calls c on c.agent_id = p.id and c.created_at >= p_from and c.created_at < p_to
  where p.org_id = public.current_org_id()
    and p.role = 'motor_agent' and coalesce(p.status,'active') <> 'inactive'
    and coalesce(public.current_user_role(),'') in ('admin','motor_manager','motor_agent')
  group by p.id, p.full_name
  order by conversions desc, calls desc
$$;
revoke all on function public.motor_leaderboard(timestamptz, timestamptz) from public, anon;
grant execute on function public.motor_leaderboard(timestamptz, timestamptz) to authenticated;

-- Motor manager may edit only the motor WhatsApp templates setting
drop policy if exists motor_manager_motor_templates_ins on public.settings;
create policy motor_manager_motor_templates_ins on public.settings for insert
  with check (key = 'motor_wa_templates' and coalesce(public.current_user_role(),'') = 'motor_manager');
drop policy if exists motor_manager_motor_templates_upd on public.settings;
create policy motor_manager_motor_templates_upd on public.settings for update
  using (key = 'motor_wa_templates' and coalesce(public.current_user_role(),'') = 'motor_manager')
  with check (key = 'motor_wa_templates');
