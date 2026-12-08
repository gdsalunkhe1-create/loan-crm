-- Customer birthday reminders for CALL-Q PRO
--  * _birthday_base(org)        : one row per customer (deduped by mobile) with a valid DOB, from MIS + leads
--  * get_birthdays(days)        : what the signed-in user may see (admin/manager: whole org, others: own customers)
--  * birthday_wishes            : "Wished" log so the same birthday is not wished twice and admin can track it
--  * create_birthday_notifications(): daily 08:30 IST bell entries (type 'birthday'), run by pg_cron
--  * notif_update_own           : agents can mark their own notifications read (was admin/manager/TL only)

-- ─── wishes log ─────────────────────────────────────────────────────────────
create table if not exists public.birthday_wishes (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null default public.current_org_id(),
  cust_key      text not null,
  customer_name text,
  mobile        text,
  birthday      date not null,               -- the birthday occurrence being wished (e.g. 2026-12-08)
  channel       text not null default 'whatsapp' check (channel in ('whatsapp','call','other')),
  wished_by     uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  created_at    timestamptz not null default now(),
  unique (org_id, cust_key, birthday)
);
create index if not exists birthday_wishes_org_bday on public.birthday_wishes (org_id, birthday);
alter table public.birthday_wishes enable row level security;

drop policy if exists bw_select on public.birthday_wishes;
create policy bw_select on public.birthday_wishes for select to authenticated
  using (org_id = public.current_org_id());
drop policy if exists bw_insert on public.birthday_wishes;
create policy bw_insert on public.birthday_wishes for insert to authenticated
  with check (org_id = public.current_org_id() and wished_by = auth.uid());
drop policy if exists bw_delete on public.birthday_wishes;
create policy bw_delete on public.birthday_wishes for delete to authenticated
  using (org_id = public.current_org_id()
         and (wished_by = auth.uid() or coalesce(public.current_user_role(),'') in ('admin','manager')));

-- agents could not mark their own bell items read (update policy was admin/manager/TL only)
drop policy if exists notif_update_own on public.notifications;
create policy notif_update_own on public.notifications for update to authenticated
  using (org_id = public.current_org_id() and agent_id = auth.uid())
  with check (org_id = public.current_org_id() and agent_id = auth.uid());

-- ─── helpers ────────────────────────────────────────────────────────────────
create or replace function public._mobile_key(m text) returns text
language sql immutable as $$
  select nullif(right(regexp_replace(coalesce(m,''), '\D', '', 'g'), 10), '')
$$;

-- next occurrence of a birthday on/after p_from (29 Feb → 28 Feb in non-leap years)
create or replace function public._next_birthday(p_dob date, p_from date) returns date
language plpgsql immutable as $$
declare y int := extract(year from p_from)::int; m int := extract(month from p_dob)::int;
        d int := extract(day from p_dob)::int; r date;
begin
  if p_dob is null then return null; end if;
  for i in 0..1 loop
    r := make_date(y + i, m, case when m = 2 and d = 29
                                   and not ((y + i) % 4 = 0 and ((y + i) % 100 <> 0 or (y + i) % 400 = 0))
                                  then 28 else d end);
    if r >= p_from then return r; end if;
  end loop;
  return r;
end $$;

-- ─── base: every customer with a valid DOB in one org ───────────────────────
create or replace function public._birthday_base(p_org uuid)
returns table (
  cust_key text, name text, mobile text, dob date,
  agent_ids uuid[], tme text,
  last_bank text, last_status text, last_login_amt numeric, last_entry_date date,
  ever_disbursed boolean, last_disb_amt numeric, last_disb_date date, last_disb_bank text,
  lead_id uuid, sources text
)
language sql stable security definer set search_path = public as $$
  with today as (select (now() at time zone 'Asia/Kolkata')::date d),
  m as (
    select coalesce(public._mobile_key(e.mobile), 'N:' || upper(btrim(e.name))) k, e.*
    from public.mis_entries e
    where e.org_id = p_org and coalesce(btrim(e.name), '') <> ''
  ),
  mis_agg as (
    select k,
      (array_agg(name order by mis_month desc, entry_date desc nulls last))[1] name,
      (array_agg(mobile order by mis_month desc, entry_date desc nulls last) filter (where mobile is not null))[1] mobile,
      (array_agg(dob order by mis_month desc, entry_date desc nulls last)
         filter (where dob between date '1940-01-01' and ((select d from today) - interval '18 years')::date))[1] dob,
      array_agg(distinct agent_id) filter (where agent_id is not null) agent_ids,
      (array_agg(tme order by mis_month desc, entry_date desc nulls last) filter (where tme is not null))[1] tme,
      (array_agg(bank order by mis_month desc, entry_date desc nulls last))[1] last_bank,
      (array_agg(field order by mis_month desc, entry_date desc nulls last))[1] last_status,
      (array_agg(login_amt order by mis_month desc, entry_date desc nulls last))[1] last_login_amt,
      max(entry_date) last_entry_date,
      bool_or(field = 'DISB') ever_disbursed,
      (array_agg(disb_amt order by entry_date desc nulls last, mis_month desc) filter (where field = 'DISB'))[1] last_disb_amt,
      max(coalesce(entry_date, mis_month)) filter (where field = 'DISB') last_disb_date,
      (array_agg(bank order by entry_date desc nulls last, mis_month desc) filter (where field = 'DISB'))[1] last_disb_bank
    from m group by k
  ),
  l as (
    select coalesce(public._mobile_key(ld.mobile), 'L:' || ld.id::text) k, ld.id, ld.full_name, ld.mobile, ld.dob,
           ld.assigned_to, ld.mirror_agents, ld.created_at
    from public.leads ld
    where ld.org_id = p_org
      -- only leads that carry a DOB themselves or are the same customer (mobile) as an MIS row
      and (ld.dob is not null or public._mobile_key(ld.mobile) in (select k from m))
  ),
  lead_agg as (
    select k,
      (array_agg(id order by created_at desc))[1] lead_id,
      (array_agg(full_name order by created_at desc))[1] name,
      (array_agg(mobile order by created_at desc))[1] mobile,
      (array_agg(dob order by created_at desc)
         filter (where dob between date '1940-01-01' and ((select d from today) - interval '18 years')::date))[1] dob,
      array(select distinct x from unnest(array_agg(assigned_to) || coalesce(array_agg(a) filter (where a is not null), '{}')) x where x is not null) agent_ids
    from l left join lateral unnest(coalesce(l.mirror_agents, '{}'::uuid[])) a on true
    group by k
  )
  select coalesce(ma.k, la.k),
         coalesce(ma.name, la.name),
         coalesce(ma.mobile, la.mobile),
         coalesce(ma.dob, la.dob),
         array(select distinct x from unnest(coalesce(ma.agent_ids, '{}') || coalesce(la.agent_ids, '{}')) x where x is not null),
         ma.tme, ma.last_bank, ma.last_status, ma.last_login_amt, ma.last_entry_date,
         coalesce(ma.ever_disbursed, false), ma.last_disb_amt, ma.last_disb_date, ma.last_disb_bank,
         la.lead_id,
         concat_ws('+', case when ma.k is not null then 'MIS' end, case when la.k is not null then 'Lead' end)
  from mis_agg ma
  full join lead_agg la on la.k = ma.k
  where coalesce(ma.dob, la.dob) is not null;
$$;
revoke all on function public._birthday_base(uuid) from public, anon, authenticated;

-- ─── what the signed-in user sees ───────────────────────────────────────────
create or replace function public.get_birthdays(p_days int default 7)
returns table (
  cust_key text, name text, mobile text, dob date, next_birthday date, days_until int, turning int,
  agent_ids uuid[], agent_names text, tme text,
  last_bank text, last_status text, last_login_amt numeric, last_entry_date date,
  ever_disbursed boolean, last_disb_amt numeric, last_disb_date date, last_disb_bank text,
  topup_eligible boolean, lead_id uuid, sources text,
  wished boolean, wished_by_name text, wished_channel text
)
language sql stable security definer set search_path = public as $$
  with me as (select auth.uid() uid, public.current_org_id() org, coalesce(public.current_user_role(), '') role),
  today as (select (now() at time zone 'Asia/Kolkata')::date d),
  b as (
    select x.*, public._next_birthday(x.dob, (select d from today)) nb
    from me, public._birthday_base(me.org) x
    where me.uid is not null and me.org is not null
      and (me.role in ('admin', 'manager') or me.uid = any(x.agent_ids))
  )
  select b.cust_key, b.name, b.mobile, b.dob, b.nb, (b.nb - (select d from today))::int,
         (extract(year from b.nb) - extract(year from b.dob))::int,
         b.agent_ids,
         (select string_agg(btrim(p.full_name), ', ' order by p.full_name) from public.profiles p where p.id = any(b.agent_ids)),
         b.tme, b.last_bank, b.last_status, b.last_login_amt, b.last_entry_date,
         b.ever_disbursed, b.last_disb_amt, b.last_disb_date, b.last_disb_bank,
         (b.last_disb_date is not null and b.last_disb_date <= (select d from today) - 365),
         b.lead_id, b.sources,
         (w.id is not null), btrim(wp.full_name), w.channel
  from b
  left join lateral (select bw.* from public.birthday_wishes bw, me
                     where bw.org_id = me.org and bw.cust_key = b.cust_key and bw.birthday = b.nb
                     order by bw.created_at limit 1) w on true
  left join public.profiles wp on wp.id = w.wished_by
  where b.nb <= (select d from today) + greatest(0, least(coalesce(p_days, 7), 366))
  order by b.nb, b.name;
$$;
revoke all on function public.get_birthdays(int) from public, anon;
grant execute on function public.get_birthdays(int) to authenticated;

-- ─── daily bell entries (08:30 IST) ─────────────────────────────────────────
create or replace function public.create_birthday_notifications()
returns int language plpgsql security definer set search_path = public as $$
declare o uuid; r record; a uuid; n int := 0; td date := (now() at time zone 'Asia/Kolkata')::date; msg text;
begin
  for o in select distinct org_id from public.profiles where org_id is not null loop
    for r in
      select x.*, (extract(year from td) - extract(year from x.dob))::int turning
      from public._birthday_base(o) x
      where public._next_birthday(x.dob, td) = td
    loop
      msg := '🎂 Birthday today: ' || r.name || ' (turning ' || r.turning || ')'
        || case when r.ever_disbursed then ' · disbursed ' || coalesce(r.last_disb_bank, '') ||
                  case when r.last_disb_date <= td - 365 then ' · top-up/BT eligible' else '' end
                else coalesce(' · last: ' || r.last_bank || ' ' || r.last_status, '') end
        || coalesce(' · ' || r.mobile, '');
      foreach a in array (case when cardinality(r.agent_ids) > 0 then r.agent_ids else array[null::uuid] end) loop
        if not exists (select 1 from public.notifications nt
                       where nt.org_id = o and nt.type = 'birthday' and nt.customer_name = r.name
                         and nt.agent_id is not distinct from a
                         and (nt.created_at at time zone 'Asia/Kolkata')::date = td) then
          insert into public.notifications (org_id, type, agent_id, agent_name, customer_name, message, amount, due_at, read)
          values (o, 'birthday', a, (select btrim(full_name) from public.profiles where id = a), r.name, msg,
                  r.last_disb_amt, (td + time '08:30') at time zone 'Asia/Kolkata', false);
          n := n + 1;
        end if;
      end loop;
    end loop;
  end loop;
  return n;
end $$;
revoke all on function public.create_birthday_notifications() from public, anon, authenticated;

-- schedule: 03:00 UTC = 08:30 IST, every day
create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'birthday-reminders';
select cron.schedule('birthday-reminders', '0 3 * * *', $$select public.create_birthday_notifications();$$);
