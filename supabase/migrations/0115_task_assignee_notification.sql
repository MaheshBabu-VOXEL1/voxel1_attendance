-- The person a task is given to gets their own notification (and phone push), worded for them:
--   title   "New task from Ravi"
--   message "Ravi assigned you a task: Draw the first floor plan · Project: Tower B · Due 10 Dec"
-- Before this, the assignee got the manager-feed text ("Ravi assigned a task to Amala: ...").
-- The manager feed is unchanged, except the assignee is no longer in it for their own task,
-- so a manager who is given a task gets one notification, not two.
-- New task = an insert that is not self-made; given = employee_id changed on an existing task
-- (assigning an unassigned task, edit, or reassign). On a reassign the name shown is the
-- person who moved it.
begin;

create or replace function public.task_activity_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare title_text text; message_text text; to_assignee boolean; assigner text; details text;
begin
 if new.employee_id is null then return new; end if;
 if tg_op = 'INSERT' then
   title_text := case when new.self_created then 'Employee created a task' else 'Task assigned' end;
   message_text := case when new.self_created then new.employee_name || ' created a task: '
     else new.manager_name || ' assigned a task to ' || new.employee_name || ': ' end || left(new.description,300);
 elsif new.employee_id is distinct from old.employee_id then
   title_text := 'Task reassigned';
   message_text := new.manager_name || ' assigned a task to ' || new.employee_name || ': ' || left(new.description,300);
 elsif new.status is distinct from old.status then
   title_text := 'Task ' || case new.status when 'START' then 'started' when 'PROGRESS' then 'in progress'
     when 'STUCK' then 'stuck' when 'END' then 'done' else 'updated' end;
   message_text := new.employee_name || ': ' || title_text || ' — ' || left(new.description,300);
 else return new;
 end if;

 to_assignee := (tg_op = 'INSERT' and not new.self_created)
   or (tg_op = 'UPDATE' and new.employee_id is distinct from old.employee_id);

 -- Manager feed (everyone but the assignee when the assignee gets their own notification).
 insert into notifications(organization_id,user_id,type,title,message,reference_id,reference_type,action_url)
 select new.organization_id, p.id, 'TASK', title_text, message_text, new.id::text, 'task', 'dashboard'
   from profiles p
  where p.organization_id = new.organization_id and p.role in ('MANAGER','ADMIN') and p.status <> 'INACTIVE'
    and not (to_assignee and p.id = new.employee_id);

 if to_assignee then
   assigner := case when tg_op = 'UPDATE'
                    then (select name from profiles where id = auth.uid() and id <> new.employee_id) end;
   assigner := coalesce(nullif(trim(assigner), ''), nullif(trim(new.manager_name), ''), 'Your manager');
   details := coalesce(' · Project: ' || nullif(trim(new.project_name), ''), '')
           || coalesce(' · Due ' || to_char(new.due_date, 'FMDD Mon'), '');
   insert into notifications(organization_id,user_id,type,title,message,priority,reference_id,reference_type,action_url,metadata)
   values(new.organization_id, new.employee_id, 'TASK', 'New task from ' || assigner,
          assigner || ' assigned you a task: ' || left(new.description,300) || details,
          case when new.priority = 'HIGH' then 'HIGH' else 'NORMAL' end,
          new.id::text, 'task', 'dashboard',
          jsonb_build_object('assigned_by', assigner, 'due_date', new.due_date));
 end if;
 return new;
end $$;
revoke all on function public.task_activity_notify() from public, anon, authenticated;

commit;
notify pgrst, 'reload schema';
