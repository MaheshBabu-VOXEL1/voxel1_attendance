-- Stop false "away" marks from GPS drift indoors.
--
-- Seen live on 2026-12-08: a person auto-checked in at Madhapur (fix 10 m from the pin) was marked
-- away 19 minutes later while working at the office. Phone fixes indoors jump 100-300 m, and the
-- Madhapur radius is only 150 m, so one drifted fix was enough.
--
-- Now a fix only marks someone away when it is clearly outside: farther than the office radius plus
-- a margin of the fix's own accuracy (at least 100 m, at most 300 m). A fix in that band is 'NEAR'
-- and changes nothing. Checking in still needs a fix inside the normal radius.
--
-- Also keeps a 14-day log of location events (geo_events) so problems like this can be checked.

create table if not exists public.geo_events (
  id          bigint generated always as identity primary key,
  device_id   uuid not null references public.geo_devices(id) on delete cascade,
  employee_id text not null,
  at          timestamptz not null,
  received    timestamptz not null default now(),
  lat         double precision,
  lng         double precision,
  accuracy    double precision,
  outside_by  double precision,
  result      text not null
);
create index if not exists idx_geo_events_employee_at on public.geo_events(employee_id, at desc);
create index if not exists idx_geo_events_received on public.geo_events(received);
-- No policies: read in the SQL editor only.
alter table public.geo_events enable row level security;

-- How far the point is outside the nearest office radius, in metres (negative = inside).
-- Same sites and radii as public.within_office (0106).
create or replace function public.office_outside_by_m(lat double precision, lng double precision)
returns double precision
language sql stable security definer set search_path = public as $$
  select least(
    public.distance_m(lat, lng, 17.3975051, 78.3157152) - 800,
    public.distance_m(lat, lng, 17.4484603, 78.3828482) - 200,
    public.distance_m(lat, lng, 17.445888, 78.397484) - 150,
    public.distance_m(lat, lng, 17.4629594, 78.3380491) - 200
  );
$$;
revoke all on function public.office_outside_by_m(double precision, double precision) from public, anon, authenticated;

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
    elsif outside_by <= margin then
      -- Just outside the radius, within GPS error: do not mark away on this fix.
      result := 'NEAR';
    else
      if has_open and rec.away_since is null and at_ts > rec.check_in then
        update attendance set away_since = at_ts, updated = now() where id = rec.id;
        result := 'AWAY';
      else
        result := 'OUT';
      end if;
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
