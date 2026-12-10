-- 2026-12-10: no check-out from a rough location fix while the person is still in the office.
--
-- Phones indoors often report a Wi-Fi / mobile-tower location (accuracy ~100 m) that is hundreds of
-- metres off, sometimes the same wrong spot repeatedly (seen at Madhapur, radius 150 m: Mohd Ali
-- "252 m out" x3, Dharani out 10:13 / in 10:17, Akshaya out 17:51 / in 17:56). One such fix used to
-- check the person out. Now (geo_location_event, outside the margin):
--   * sharp fix (accuracy < 50 m)                    -> checked out (as before);
--   * rough fix more than 1 km outside               -> checked out;
--   * other rough fix                                -> 'UNSURE': remembered (near_since / near_out),
--     checked out only if another fix >= 10 min later at a different spot (>= 25 m apart) still says
--     outside, or a sharp fix confirms; any inside fix clears it.
-- Check-out time is the first time they were seen outside, if within the last 60 minutes (was 30).

alter table public.geo_devices add column if not exists near_out double precision;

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
  sure boolean;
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
    -- GPS margin: a sharp fix (under 45 m) gets a small margin (30 m at best), a rough one keeps
    -- the 0112 margin of 100–300 m. The step is continuous at 45 m (2*45+10 = 100).
    if p_accuracy is not null and p_accuracy < 45 then
      margin := greatest(p_accuracy * 2 + 10, 30);
    else
      margin := least(greatest(coalesce(p_accuracy, 100), 100), 300);
    end if;

    select * into rec from attendance
     where organization_id = d.organization_id and employee_id = d.employee_id and date = v_day
       and check_in is not null and check_out is null
     order by check_in desc limit 1;
    has_open := rec.id is not null;

    if inside then
      if d.near_since is not null then
        update geo_devices set near_since = null, near_out = null where id = d.id;
      end if;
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
      -- Remember when they were first seen at the edge: if the next fix confirms they left,
      -- the check-out uses this time (Android reports the exit at the edge, the confirming fix can
      -- come up to 15 minutes later).
      if has_open and d.near_since is null and at_ts > rec.check_in then
        update geo_devices set near_since = at_ts where id = d.id;
      end if;
    elsif has_open and at_ts > rec.check_in then
      -- Outside. A rough fix (no GPS: Wi-Fi / mobile towers, accuracy 50 m or worse, or unknown) can
      -- put someone sitting in the office hundreds of metres away, often at the same wrong spot again
      -- and again. It checks out only when it is clearly far (over 1 km out), or when a second rough
      -- fix at least 10 minutes after the first, at a different spot, says they are still outside.
      -- A sharp GPS fix (under 50 m) outside the margin is trusted at once.
      sure := (p_accuracy is not null and p_accuracy < 50)
              or outside_by > 1000
              or (d.near_since is not null and d.near_out is not null
                  and at_ts >= d.near_since + interval '10 minutes'
                  and abs(outside_by - d.near_out) >= 25);
      if not sure then
        result := 'UNSURE';
        if d.near_out is null then
          update geo_devices set near_since = coalesce(near_since, at_ts), near_out = outside_by where id = d.id;
        end if;
      else
      -- Left the office: check out, at the time they were first seen outside (if within the hour).
      update attendance
         set check_out = greatest(date_trunc('minute',
               case when d.near_since is not null and d.near_since > rec.check_in
                         and d.near_since >= at_ts - interval '60 minutes'
                    then d.near_since else at_ts end), rec.check_in),
             away_since = null,
             remarks = coalesce(remarks, '') || ' [System: Auto check-out — left the office]',
             updated = now()
       where id = rec.id and check_out is null;
      result := 'CHECKED_OUT';
      update geo_devices set near_since = null, near_out = null where id = d.id;
      end if;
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
