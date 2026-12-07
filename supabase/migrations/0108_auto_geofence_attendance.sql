-- Automatic check-in / check-out from the phone's location (Android app 1.0.6+).
--
-- The Android app watches the offices' radius in the background (geofences plus a check every
-- 15 minutes) and posts each location fix to public.geo_location_event. The database decides:
--
--   * Inside an office, no open session today  -> check in (Late after office start + grace, as
--     for a manual check-in). Only on working days, between the earliest check-in time and the
--     office end time, so passing an office at night or living near a site does not check anyone in.
--   * Outside the radius with an open session  -> attendance.away_since = the moment they left.
--   * Back inside before the limit             -> away_since cleared; the session simply continues.
--   * Away longer than the limit (app_config autoAwayLimitMinutes, default 120) -> checked out by
--     public.auto_checkout_away_sessions (pg_cron, every 5 minutes) with check_out = the moment they
--     left. The lunch break (app_config lunchStart/lunchEnd, default 13:00-15:30) does not count
--     towards the limit. Coming back later checks them in again as a new session.
--
-- The phone authenticates with a per-device token from register_geo_device (signed-in user);
-- only its sha256 is stored. Manual Check In / Check Out keeps working as before.

-- ---------------------------------------------------------------------------
-- Devices
-- ---------------------------------------------------------------------------
create table if not exists public.geo_devices (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  employee_id     text not null,
  token_hash      text not null unique,
  platform        text,
  revoked         boolean not null default false,
  created         timestamptz not null default now(),
  last_seen       timestamptz,
  last_event_at   timestamptz,
  last_result     text
);
create index if not exists idx_geo_devices_employee on public.geo_devices(employee_id) where not revoked;
-- No policies: reached only through the security-definer functions below.
alter table public.geo_devices enable row level security;

alter table public.attendance add column if not exists away_since timestamptz;

create or replace function public.geo_token_hash(p_token text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
$$;

-- Signed-in user: create a token for this phone (the previous phone's token stops working).
create or replace function public.register_geo_device(p_platform text default 'android')
returns text
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  org uuid;
  tok text;
begin
  if uid is null then raise exception 'NOT_SIGNED_IN' using errcode = 'P0001'; end if;
  select organization_id into org from profiles where id = uid;
  if org is null then raise exception 'NO_PROFILE' using errcode = 'P0001'; end if;
  tok := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  update geo_devices set revoked = true where employee_id = uid::text and not revoked;
  insert into geo_devices (organization_id, employee_id, token_hash, platform)
  values (org, uid::text, public.geo_token_hash(tok), left(coalesce(p_platform, 'android'), 20));
  return tok;
end $$;

-- Logout / turning auto attendance off: the phone forgets its token and revokes it here.
create or replace function public.unregister_geo_device(p_token text)
returns void
language sql security definer set search_path = public as $$
  update geo_devices set revoked = true where token_hash = public.geo_token_hash(p_token);
$$;

-- Signed-in user: is auto attendance linked, and their open session's away state (for the app card).
create or replace function public.my_auto_attendance_status()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  d geo_devices;
  away timestamptz;
begin
  if uid is null then return null; end if;
  select * into d from geo_devices where employee_id = uid::text and not revoked
  order by created desc limit 1;
  select away_since into away from attendance
   where employee_id = uid::text and check_out is null and check_in is not null
   order by check_in desc limit 1;
  return jsonb_build_object(
    'linked', d.id is not null,
    'lastSeen', d.last_seen,
    'lastResult', d.last_result,
    'awaySince', away);
end $$;

-- ---------------------------------------------------------------------------
-- Working-time rules (shift first, then app_config, then built-in defaults)
-- ---------------------------------------------------------------------------
create or replace function public.auto_attendance_rules(p_org uuid, p_employee text, p_day date)
returns table (start_t time, grace int, earliest_t time, end_t time, workday boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  cfg jsonb := coalesce(public.org_app_config(p_org), '{}'::jsonb);
  s shifts;
  days jsonb;
  dayname text := trim(to_char(p_day, 'Day'));
  dy text := upper(to_char(p_day, 'DY'));
begin
  select sh.* into s from profiles p join shifts sh on sh.id = p.shift_id
   where p.id = public.try_uuid(p_employee);
  if s.id is null then
    select * into s from shifts where organization_id = p_org and is_default limit 1;
  end if;

  start_t := coalesce(s.start_time, nullif(cfg ->> 'officeStartTime', '')::time, '10:00');
  grace := coalesce(s.late_grace_period, nullif(cfg ->> 'lateGracePeriod', '')::int, 0);
  earliest_t := coalesce(s.earliest_check_in, nullif(cfg ->> 'earliestCheckIn', '')::time,
                         start_t - interval '3 hours');
  end_t := coalesce(s.end_time, nullif(cfg ->> 'officeEndTime', '')::time, '19:00');
  -- Give people who stay late until 3 h after the office end time to be checked in.
  end_t := least(end_t + interval '3 hours', time '23:30');

  if s.working_days is not null and array_length(s.working_days, 1) > 0 then
    workday := exists (select 1 from unnest(s.working_days) w
                        where upper(left(w, 3)) = dy);
  else
    days := cfg -> 'workingDays';
    if days is null or jsonb_typeof(days) <> 'array' or jsonb_array_length(days) = 0 then
      workday := dy <> 'SUN';
    else
      workday := exists (select 1 from jsonb_array_elements_text(days) w
                          where upper(left(w, 3)) = dy or w = dayname);
    end if;
  end if;
  return next;
exception when others then
  start_t := '10:00'; grace := 0; earliest_t := '07:00'; end_t := '22:00'; workday := dy <> 'SUN';
  return next;
end $$;

-- ---------------------------------------------------------------------------
-- A location fix from the phone
-- ---------------------------------------------------------------------------
create or replace function public.geo_location_event(
  p_token text, p_lat double precision, p_lng double precision,
  p_accuracy double precision default null, p_at timestamptz default null)
returns text
language plpgsql security definer set search_path = public as $$
declare
  d geo_devices;
  prof profiles;
  cfg jsonb;
  tz text;
  at_ts timestamptz := least(coalesce(p_at, now()), now());
  local_ts timestamp;
  v_day date;
  inside boolean;
  rec attendance;
  has_open boolean;
  r record;
  result text;
  late boolean;
begin
  select * into d from geo_devices where token_hash = public.geo_token_hash(p_token) and not revoked;
  if d.id is null then return 'UNKNOWN_DEVICE'; end if;

  select * into prof from profiles where id = public.try_uuid(d.employee_id);
  if prof.id is null or coalesce(prof.status, '') = 'INACTIVE' then
    update geo_devices set revoked = true where id = d.id;
    return 'UNKNOWN_DEVICE';
  end if;

  update geo_devices set last_seen = now() where id = d.id;
  if at_ts < now() - interval '12 hours' then return 'STALE'; end if;
  if d.last_event_at is not null and at_ts <= d.last_event_at then return 'OUT_OF_ORDER'; end if;
  if p_lat is null or p_lng is null or (p_lat = 0 and p_lng = 0) then return 'NO_FIX'; end if;
  -- A very rough fix (cell towers) could flip inside/outside: ignore it.
  if p_accuracy is not null and p_accuracy > 500 then return 'LOW_ACCURACY'; end if;

  cfg := coalesce(public.org_app_config(d.organization_id), '{}'::jsonb);
  tz := coalesce(nullif(cfg ->> 'timezone', ''), 'Asia/Kolkata');
  local_ts := at_ts at time zone tz;
  v_day := local_ts::date;
  inside := public.within_office(d.organization_id, p_lat, p_lng);

  select * into rec from attendance
   where organization_id = d.organization_id and employee_id = d.employee_id and date = v_day
     and check_in is not null and check_out is null
   order by check_in desc limit 1;
  has_open := rec.id is not null;

  if inside then
    if has_open then
      if rec.away_since is not null and at_ts > rec.away_since then
        update attendance set away_since = null, updated = now() where id = rec.id;
        result := 'BACK';
      else
        result := 'IN';
      end if;
    else
      select * into r from public.auto_attendance_rules(d.organization_id, d.employee_id, v_day);
      if not r.workday then
        result := 'NOT_WORKDAY';
      elsif local_ts::time < r.earliest_t or local_ts::time > r.end_t then
        result := 'OUTSIDE_HOURS';
      elsif exists (select 1 from attendance where organization_id = d.organization_id
                      and employee_id = d.employee_id and date = v_day
                      and status in ('LEAVE', 'HOLIDAY', 'ABSENT') and check_in is null) then
        result := 'ON_LEAVE';
      else
        -- Late only for the day's first check-in (coming back after an auto check-out is not late).
        late := local_ts::time > r.start_t + make_interval(mins => r.grace)
                and not exists (select 1 from attendance where organization_id = d.organization_id
                                  and employee_id = d.employee_id and date = v_day and check_in is not null);
        insert into attendance (organization_id, employee_id, employee_name, date, check_in, status,
                                remarks, location, latitude, longitude, duty_type)
        values (d.organization_id, d.employee_id, prof.name, v_day, date_trunc('minute', at_ts),
                case when late then 'LATE' else 'PRESENT' end,
                'Auto check-in (location)', public.geo_office_name(d.organization_id, p_lat, p_lng),
                p_lat, p_lng, 'OFFICE');
        result := 'CHECKED_IN';
      end if;
    end if;
  else
    if has_open and rec.away_since is null and at_ts > rec.check_in then
      update attendance set away_since = at_ts, updated = now() where id = rec.id;
      result := 'AWAY';
    else
      result := 'OUT';
    end if;
  end if;

  update geo_devices set last_event_at = at_ts, last_result = result where id = d.id;
  return result;
end $$;

-- Name of the office containing the point (for the attendance "location" text).
create or replace function public.geo_office_name(org uuid, lat double precision, lng double precision)
returns text
language plpgsql stable security definer set search_path = public as $$
declare
  offices jsonb := public.org_app_config(org) -> 'officeLocations';
  office jsonb;
  radius double precision;
begin
  if offices is not null and jsonb_typeof(offices) = 'array' then
    for office in select * from jsonb_array_elements(offices) loop
      begin
        radius := coalesce(nullif((office ->> 'radius')::double precision, 0), 200);
        if public.distance_m(lat, lng, (office ->> 'lat')::double precision,
                             (office ->> 'lng')::double precision) <= radius then
          return coalesce(office ->> 'name', 'Office');
        end if;
      exception when others then null;
      end;
    end loop;
  end if;
  return 'Office';
end $$;

-- ---------------------------------------------------------------------------
-- Check out people who have been away longer than the limit (lunch not counted)
-- ---------------------------------------------------------------------------
create or replace function public.auto_checkout_away_sessions() returns integer
language plpgsql security definer set search_path = public as $$
declare
  a record;
  cfg jsonb;
  tz text;
  limit_min int;
  lunch_s time;
  lunch_e time;
  away_local timestamp;
  now_local timestamp;
  ls timestamp;
  le timestamp;
  lunch_overlap interval;
  n integer := 0;
begin
  for a in select * from attendance where away_since is not null and check_out is null loop
    cfg := coalesce(public.org_app_config(a.organization_id), '{}'::jsonb);
    tz := coalesce(nullif(cfg ->> 'timezone', ''), 'Asia/Kolkata');
    limit_min := coalesce(nullif(cfg ->> 'autoAwayLimitMinutes', '')::int, 120);
    lunch_s := coalesce(nullif(cfg ->> 'lunchStart', '')::time, '13:00');
    lunch_e := coalesce(nullif(cfg ->> 'lunchEnd', '')::time, '15:30');
    away_local := a.away_since at time zone tz;
    now_local := now() at time zone tz;
    ls := away_local::date + lunch_s;
    le := away_local::date + lunch_e;
    lunch_overlap := greatest(interval '0', least(now_local, le) - greatest(away_local, ls));
    if (now_local - away_local) - lunch_overlap >= make_interval(mins => limit_min) then
      update attendance
         set check_out = greatest(a.away_since, a.check_in),
             away_since = null,
             remarks = coalesce(remarks, '') || ' [System: Auto check-out — left the office]',
             updated = now()
       where id = a.id and check_out is null;
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

-- The midnight close: someone already away is checked out at the moment they left.
create or replace function public.auto_close_attendance_sessions() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
 with cfg as (
   select organization_id,
          coalesce(nullif(value::jsonb->>'timezone',''),'UTC') as tz,
          coalesce(nullif(value::jsonb->>'autoSessionCloseTime',''),'23:59') as close_time
   from settings where key = 'app_config'
 ), due as (
   select a.id,
          (a.date + coalesce(s.auto_session_close_time, c.close_time::time)) at time zone c.tz as stamp,
          a.date < (now() at time zone c.tz)::date as past
   from attendance a
   join cfg c on c.organization_id = a.organization_id
   left join profiles p on p.id = public.try_uuid(a.employee_id)
   left join shifts s on s.id = p.shift_id
   where a.check_out is null and a.check_in is not null and coalesce(a.status,'') <> 'ABSENT'
 )
 update attendance a
    set check_out = greatest(least(due.stamp, coalesce(a.away_since, due.stamp)), a.check_in),
        away_since = null,
        remarks = coalesce(a.remarks,'') || case when due.past then ' [System: Auto-Closed Past Date]' else ' [System: Max Time Reached]' end,
        updated = now()
   from due
  where a.id = due.id and due.stamp <= now();
 get diagnostics n = row_count;
 return n;
end $$;

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------
revoke all on function public.register_geo_device(text) from public, anon;
grant execute on function public.register_geo_device(text) to authenticated;
revoke all on function public.my_auto_attendance_status() from public, anon;
grant execute on function public.my_auto_attendance_status() to authenticated;
revoke all on function public.unregister_geo_device(text) from public;
grant execute on function public.unregister_geo_device(text) to anon, authenticated;
revoke all on function public.geo_location_event(text, double precision, double precision, double precision, timestamptz) from public;
grant execute on function public.geo_location_event(text, double precision, double precision, double precision, timestamptz) to anon, authenticated;
revoke all on function public.auto_attendance_rules(uuid, text, date) from public, anon, authenticated;
revoke all on function public.geo_office_name(uuid, double precision, double precision) from public, anon, authenticated;
revoke all on function public.auto_checkout_away_sessions() from public, anon, authenticated;
revoke all on function public.auto_close_attendance_sessions() from public, anon, authenticated;

-- pg_cron (UTC): every 5 minutes.
do $$
begin
  if to_regclass('cron.job') is not null then
    begin
      perform cron.unschedule(jobid) from cron.job where jobname = 'voxel1-auto-checkout-away';
      perform cron.schedule('voxel1-auto-checkout-away', '1-59/5 * * * *', 'select public.auto_checkout_away_sessions()');
    exception when others then
      raise notice 'Could not schedule auto check-out here: %', sqlerrm;
    end;
  end if;
end $$;
