-- Motor users must never read loan data. These three tables have org-wide SELECT policies,
-- so add a RESTRICTIVE policy that only excludes the two motor roles (loan users unaffected).
create or replace function public.is_motor_user()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.current_user_role(), '') in ('motor_manager','motor_agent')
$$;
drop policy if exists no_motor_users on public.loan_obligations;
create policy no_motor_users on public.loan_obligations as restrictive for all using (not (select public.is_motor_user()));
drop policy if exists no_motor_users on public.activity_log;
create policy no_motor_users on public.activity_log as restrictive for all using (not (select public.is_motor_user()));
drop policy if exists no_motor_users on public.tasks;
create policy no_motor_users on public.tasks as restrictive for all using (not (select public.is_motor_user()));
