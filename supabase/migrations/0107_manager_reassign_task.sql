-- Any active manager or admin can move a task to another person (the AI assistant uses this).
-- manager_update_task only works on tasks the same manager created; this works on any task in the
-- organization, except tasks an employee made for themselves. Status, due date and priority stay as they are.
begin;
create or replace function public.manager_reassign_task(p_task_id uuid, p_employee_id uuid)
returns public.assigned_tasks
language plpgsql security definer set search_path = public as $$
declare actor public.profiles; employee public.profiles; t public.assigned_tasks; result public.assigned_tasks;
begin
  select * into actor from public.profiles where id = auth.uid();
  if actor.id is null or actor.role not in ('MANAGER','ADMIN') or actor.status = 'INACTIVE' then
    raise exception 'Only active managers and admins can reassign tasks' using errcode = '42501';
  end if;
  select * into t from public.assigned_tasks where id = p_task_id for update;
  if t.id is null or t.organization_id is distinct from actor.organization_id or t.self_created then
    raise exception 'Task not found' using errcode = '42501';
  end if;
  select * into employee from public.profiles where id = p_employee_id;
  if employee.id is null or not public.can_receive_tasks(employee) or employee.status = 'INACTIVE'
     or employee.organization_id is distinct from actor.organization_id then
    raise exception 'Choose an active employee from your organization' using errcode = '42501';
  end if;
  update public.assigned_tasks set employee_id = employee.id, employee_name = coalesce(employee.name, 'Employee'), updated = now()
  where id = t.id returning * into result;
  return result;
end;
$$;
revoke all on function public.manager_reassign_task(uuid, uuid) from public, anon;
grant execute on function public.manager_reassign_task(uuid, uuid) to authenticated;
commit;
notify pgrst, 'reload schema';
