-- When automatic attendance checks someone out because they stayed out of the office radius too
-- long (auto_checkout_away_sessions, 0108), notify that person only — not managers. The check-out
-- time is the moment they left; coming back to the office checks them in again.
-- Recognised by the remark that 0108 adds in the same update.

create or replace function public.notify_employee_auto_checkout() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := public.try_uuid(new.employee_id);
  cfg jsonb;
  tz text;
  limit_min int;
  out_local timestamp;
  fmt_out text;
  limit_text text;
begin
  if uid is null then return new; end if;
  cfg := coalesce(public.org_app_config(new.organization_id), '{}'::jsonb);
  tz := coalesce(nullif(cfg ->> 'timezone', ''), 'Asia/Kolkata');
  limit_min := coalesce(nullif(cfg ->> 'autoAwayLimitMinutes', '')::int, 120);
  out_local := new.check_out at time zone tz;
  fmt_out := to_char(out_local, 'FMHH12:MI') || ' ' || lower(to_char(out_local, 'AM'));
  limit_text := case when limit_min % 60 = 0
                     then (limit_min / 60)::text || case when limit_min = 60 then ' hour' else ' hours' end
                     else limit_min::text || ' minutes' end;

  insert into notifications (organization_id, user_id, type, title, message,
                             reference_id, reference_type, action_url, priority)
  values (new.organization_id, uid, 'ATTENDANCE', 'You were checked out automatically',
          'You were out of the office radius for more than ' || limit_text
            || ' (lunch not counted), so you were checked out at ' || fmt_out
            || ', when you left. Come back to the office to check in again.',
          new.id::text, 'attendance', 'dashboard', 'HIGH');
  return new;
exception when others then
  -- Never block the check-out because of a notification problem.
  return new;
end $$;
revoke all on function public.notify_employee_auto_checkout() from public, anon, authenticated;

drop trigger if exists attendance_notify_auto_checkout on public.attendance;
create trigger attendance_notify_auto_checkout
  after update of check_out on public.attendance
  for each row
  when (old.check_out is null and new.check_out is not null
        and coalesce(new.remarks, '') like '%[System: Auto check-out — left the office]%')
  execute function public.notify_employee_auto_checkout();
