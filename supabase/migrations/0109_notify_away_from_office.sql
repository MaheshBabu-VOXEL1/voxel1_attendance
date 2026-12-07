-- When automatic attendance marks someone as away (they left the office radius while checked in),
-- notify that person only — not managers. The notification goes through the normal notifications
-- table, so it also arrives as a phone push (mobile_push_queue trigger from 0100).
-- Message: "You left the office radius at 11:05 am. Come back by 1:05 pm or you will be checked
-- out automatically." The lunch break (app_config lunchStart/lunchEnd, default 13:00-15:30) does
-- not count towards the limit (app_config autoAwayLimitMinutes, default 120), as in 0108.

create or replace function public.notify_employee_away() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.try_uuid(new.employee_id);
  cfg jsonb;
  tz text;
  limit_min int;
  away_local timestamp;
  ls timestamp;
  le timestamp;
  deadline timestamp;
  fmt_left text;
  fmt_back text;
begin
  if uid is null then return new; end if;
  cfg := coalesce(public.org_app_config(new.organization_id), '{}'::jsonb);
  tz := coalesce(nullif(cfg ->> 'timezone', ''), 'Asia/Kolkata');
  limit_min := coalesce(nullif(cfg ->> 'autoAwayLimitMinutes', '')::int, 120);
  away_local := new.away_since at time zone tz;
  ls := away_local::date + coalesce(nullif(cfg ->> 'lunchStart', '')::time, '13:00');
  le := away_local::date + coalesce(nullif(cfg ->> 'lunchEnd', '')::time, '15:30');
  deadline := away_local + make_interval(mins => limit_min);
  -- Lunch time inside [away, deadline] does not count: push the deadline past it.
  if least(deadline, le) > greatest(away_local, ls) then
    deadline := deadline + (le - greatest(away_local, ls));
  end if;
  fmt_left := to_char(away_local, 'FMHH12:MI') || ' ' || lower(to_char(away_local, 'AM'));
  fmt_back := to_char(deadline, 'FMHH12:MI') || ' ' || lower(to_char(deadline, 'AM'));

  insert into notifications (organization_id, user_id, type, title, message,
                             reference_id, reference_type, action_url, priority)
  values (new.organization_id, uid, 'ATTENDANCE', 'You are out of the office radius',
          'You left the office radius at ' || fmt_left || '. Come back by ' || fmt_back
            || ' or you will be checked out automatically.',
          new.id::text, 'attendance', 'dashboard', 'HIGH');
  return new;
exception when others then
  -- Never block the attendance update because of a notification problem.
  return new;
end $$;
revoke all on function public.notify_employee_away() from public, anon, authenticated;

drop trigger if exists attendance_notify_away on public.attendance;
create trigger attendance_notify_away
  after update of away_since on public.attendance
  for each row
  when (old.away_since is null and new.away_since is not null and new.check_out is null)
  execute function public.notify_employee_away();
