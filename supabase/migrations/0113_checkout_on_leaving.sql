-- Plan change (2026-12-08): no 2-hour away allowance any more.
--
--   * Leaving the office radius (clearly outside: radius + GPS margin, as in 0112) while checked in
--     -> checked out at once, at the time of that location fix.
--   * Coming back inside -> checked in again as a new session (never Late after the first one).
--   * Lunch time (1:00–3:30 pm) in the gap between two sessions counts towards the day's hours;
--     the app adds it when it totals the sessions (src/utils/lunchCredit.ts).
--
-- The away/2-hour machinery (attendance.away_since, auto_checkout_away_sessions cron) is retired:
-- open rows still marked away are cleared and the cron job is removed.
-- Notifications to the person only: "checked out" (0110, new text) and "checked in again" (0111).
-- Managers: no notice for these automatic check-outs (0104) and, new here, none for automatic
-- re-check-ins later in the day — only the first check-in of the day is announced.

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
  outside_by double precision;
  margin double precision;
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

  outside_by := public.office_outside_by_m(p_lat, p_lng);

  -- A very rough fix (cell towers) could flip inside/outside: ignore it.
  if p_accuracy is not null and p_accuracy > 500 then
    result := 'LOW_ACCURACY';
  else
    cfg := coalesce(public.org_app_config(d.organization_id), '{}'::jsonb);
    tz := coalesce(nullif(cfg ->> 'timezone', ''), 'Asia/Kolkata');
    local_ts := at_ts at time zone tz;
    v_day := local_ts::date;
    inside := public.within_office(d.organization_id, p_lat, p_lng);
    margin := least(greatest(coalesce(p_accuracy, 100), 100), 300);

    select * into rec from attendance
     where organization_id = d.organization_id and employee_id = d.employee_id and date = v_day
       and check_in is not null and check_out is null
     order by check_in desc limit 1;
    has_open := rec.id is not null;

    if inside then
      if has_open then
        if rec.away_since is not null then
          update attendance set away_since = null, updated = now() where id = rec.id;
        end if;
        result := 'IN';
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
          -- Late only for the day's first check-in (coming back later in the day is not late).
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
    elsif outside_by <= margin then
      -- Just outside the radius, within GPS error: change nothing on this fix.
      result := 'NEAR';
    elsif has_open and at_ts > rec.check_in then
      -- Left the office: check out now, at the time of this fix.
      update attendance
         set check_out = greatest(date_trunc('minute', at_ts), rec.check_in),
             away_since = null,
             remarks = coalesce(remarks, '') || ' [System: Auto check-out — left the office]',
             updated = now()
       where id = rec.id and check_out is null;
      result := 'CHECKED_OUT';
    else
      result := 'OUT';
    end if;

    update geo_devices set last_event_at = at_ts, last_result = result where id = d.id;
  end if;

  insert into geo_events (device_id, employee_id, at, lat, lng, accuracy, outside_by, result)
  values (d.id, d.employee_id, at_ts, p_lat, p_lng, p_accuracy, round(outside_by::numeric, 1), result);
  if random() < 0.02 then
    delete from geo_events where received < now() - interval '14 days';
  end if;
  return result;
end $$;

revoke all on function public.geo_location_event(text, double precision, double precision, double precision, timestamptz) from public;
grant execute on function public.geo_location_event(text, double precision, double precision, double precision, timestamptz) to anon, authenticated;

-- Person-only notice when they are checked out for leaving (replaces the 2-hour wording of 0110).
create or replace function public.notify_employee_auto_checkout() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.try_uuid(new.employee_id);
  tz text;
  out_local timestamp;
  fmt_out text;
begin
  if uid is null then return new; end if;
  tz := coalesce(nullif(coalesce(public.org_app_config(new.organization_id), '{}'::jsonb) ->> 'timezone', ''),
                 'Asia/Kolkata');
  out_local := new.check_out at time zone tz;
  fmt_out := to_char(out_local, 'FMHH12:MI') || ' ' || lower(to_char(out_local, 'AM'));
  insert into notifications (organization_id, user_id, type, title, message,
                             reference_id, reference_type, action_url, priority)
  values (new.organization_id, uid, 'ATTENDANCE', 'You were checked out automatically',
          'You left the office radius at ' || fmt_out
            || ', so you were checked out. You will be checked in again when you come back.',
          new.id::text, 'attendance', 'dashboard', 'HIGH');
  return new;
exception when others then
  return new;
end $$;
revoke all on function public.notify_employee_auto_checkout() from public, anon, authenticated;

-- Managers: announce only the first check-in of the day for automatic check-ins; coming back after
-- lunch or an errand is not announced (the automatic check-out before it was not announced either).
create or replace function public.attendance_activity_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare employee text; event_text text;
begin
 if tg_op = 'INSERT' and new.check_in is not null then
   if new.remarks = 'Auto check-in (location)' and exists (
        select 1 from attendance a where a.organization_id = new.organization_id
          and a.employee_id = new.employee_id and a.date = new.date and a.id <> new.id
          and a.check_in is not null and a.check_in < new.check_in) then
     return new;
   end if;
   event_text := 'checked in';
 elsif tg_op = 'UPDATE' and old.check_in is null and new.check_in is not null then event_text := 'checked in';
 elsif tg_op = 'UPDATE' and old.check_out is null and new.check_out is not null then
   if coalesce(new.remarks,'') like '%[System:%' then return new; end if;
   event_text := 'checked out';
 else return new;
 end if;
 select name into employee from profiles where id = public.try_uuid(new.employee_id) and organization_id = new.organization_id;
 perform notify_activity_managers(new.organization_id,'Employee ' || event_text,
   coalesce(employee,'Employee') || ' ' || event_text || '.',new.id::text,'ATTENDANCE');
 return new;
end $$;

-- Retire the 2-hour away state.
update attendance set away_since = null, updated = now() where away_since is not null and check_out is null;
do $$
begin
  if to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname = 'voxel1-auto-checkout-away';
  end if;
end $$;
