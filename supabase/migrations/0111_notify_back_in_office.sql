-- Notify the person only (not managers) when automatic attendance sees them come back to the office:
--   * back inside the radius before the away limit -> away_since cleared on the open session
--     ("You are back in the office … your attendance continues")
--   * back after being checked out automatically   -> a new 'Auto check-in (location)' row on a day
--     that already has an earlier session ("You were checked in again …")
-- The first auto check-in of the day is not announced here.

create or replace function public.notify_employee_back() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.try_uuid(new.employee_id);
  tz text;
  at_local timestamp;
  fmt_at text;
  title_text text;
  message_text text;
begin
  if uid is null then return new; end if;
  tz := coalesce(nullif(coalesce(public.org_app_config(new.organization_id), '{}'::jsonb) ->> 'timezone', ''),
                 'Asia/Kolkata');

  if tg_op = 'UPDATE' then
    -- Came back within the limit.
    at_local := now() at time zone tz;
    fmt_at := to_char(at_local, 'FMHH12:MI') || ' ' || lower(to_char(at_local, 'AM'));
    title_text := 'You are back in the office';
    message_text := 'You came back to the office radius at ' || fmt_at
                    || '. Your attendance continues — you were not checked out.';
  else
    -- New automatic check-in: announce only when it is a return later in the day.
    if not exists (select 1 from attendance
                    where organization_id = new.organization_id and employee_id = new.employee_id
                      and date = new.date and id <> new.id and check_in is not null
                      and check_in < new.check_in) then
      return new;
    end if;
    at_local := new.check_in at time zone tz;
    fmt_at := to_char(at_local, 'FMHH12:MI') || ' ' || lower(to_char(at_local, 'AM'));
    title_text := 'You are back in the office';
    message_text := 'Welcome back. You were checked in again automatically at ' || fmt_at || '.';
  end if;

  insert into notifications (organization_id, user_id, type, title, message,
                             reference_id, reference_type, action_url)
  values (new.organization_id, uid, 'ATTENDANCE', title_text, message_text,
          new.id::text, 'attendance', 'dashboard');
  return new;
exception when others then
  -- Never block the attendance change because of a notification problem.
  return new;
end $$;
revoke all on function public.notify_employee_back() from public, anon, authenticated;

drop trigger if exists attendance_notify_back on public.attendance;
create trigger attendance_notify_back
  after update of away_since on public.attendance
  for each row
  when (old.away_since is not null and new.away_since is null and new.check_out is null)
  execute function public.notify_employee_back();

drop trigger if exists attendance_notify_back_checkin on public.attendance;
create trigger attendance_notify_back_checkin
  after insert on public.attendance
  for each row
  when (new.remarks = 'Auto check-in (location)' and new.check_in is not null)
  execute function public.notify_employee_back();
