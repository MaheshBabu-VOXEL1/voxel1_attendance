import { recurrenceLabel } from '../components/tasks/RecurrencePicker';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Eye, Search, X } from 'lucide-react';
import AnnouncementIcon from '../components/AnnouncementIcon';
import { hrService } from '../services/hrService';
import { calendarService, CalendarEvent } from '../services/calendar.service';
import { employeeService } from '../services/employeeService';
import { assignedTaskService, AssignedTask, TaskStatus, priorityLabel, priorityOf, priorityRank } from '../services/assignedTask.service';
import { useAssignedTasks } from '../hooks/useAssignedTasks';
import { subscribePushTarget } from '../services/pushTarget';
import { Attendance, CustomLeaveType, LeaveBalance, LeaveRequest } from '../types';
import type { UnpaidLeaveUsage } from '../services/leave.service';
import { DEFAULT_LEAVE_TYPES } from '../constants';
import { ymd } from '../utils/attendanceSheet';
import { halfDayLabel } from '../utils/halfDay';
import { punchTimeLabel } from '../utils/attendanceUtils';
import { useTheme } from '../context/ThemeContext';
import { useSubscription } from '../context/SubscriptionContext';
import './EmployeeDay.css';
import AccountModeSwitch from '../components/AccountModeSwitch';
import StuckNoteDialog from '../components/tasks/StuckNoteDialog';
import TaskCommentsDialog from '../components/tasks/TaskCommentsDialog';
import DoneNoteDialog from '../components/tasks/DoneNoteDialog';
import AutoAttendanceCard from '../components/attendance/AutoAttendanceCard';

const date = (s: string) => new Date(`${s}T12:00:00`);
const short = (s: string) => date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

export default function EmployeeDay({ user, onNavigate }: { user: any; onNavigate: (path: string) => void }) {
  const { darkMode } = useTheme();
  const { canPerformAction } = useSubscription();
  const canWrite = canPerformAction('write');
  const { tasks, loading, error: taskError, refresh } = useAssignedTasks(user.id);
  const [balance, setBalance] = useState<LeaveBalance | null>(null);
  const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
  const [attendance, setAttendance] = useState<Attendance>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [undo, setUndo] = useState<AssignedTask | null>(null);
  // Marking a task Stuck asks how much is done and why (the manager plans the next day from it).
  const [stuckFor, setStuckFor] = useState<AssignedTask | null>(null);
  const [stuckErr, setStuckErr] = useState('');
  const [commentsFor, setCommentsFor] = useState<AssignedTask | null>(null);
  const [doneFor, setDoneFor] = useState<AssignedTask | null>(null);
  const [doneErr, setDoneErr] = useState('');
  const [workingDays, setWorkingDays] = useState<string[]>([]);
  const [holidays, setHolidays] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  // Manager announcements for today (set from the manager calendar, for today or a chosen date).
  const [announcements, setAnnouncements] = useState<CalendarEvent[]>([]);
  // Announcements this employee closed with X; kept on this phone so they stay closed after a reload.
  const hiddenKey = `voxel1.hiddenAnnouncements.${user.id}`;
  const [hiddenAnn, setHiddenAnn] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(hiddenKey) || '[]'); } catch { return []; } });
  const hideAnnouncement = (id: string) => {
    // Only today's ids are worth keeping; older announcements never show again.
    const next = [...hiddenAnn.filter(h => announcements.some(a => a.id === h)), id];
    setHiddenAnn(next);
    try { localStorage.setItem(hiddenKey, JSON.stringify(next)); } catch { /* private mode: closed until reload */ }
  };
  const shownAnn = announcements.filter(a => !hiddenAnn.includes(a.id));
  // Half-day tasks turn overdue 4 h 30 min after Start; re-render every minute.
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 60000); return () => clearInterval(id); }, []);
  const [leaveTypes, setLeaveTypes] = useState<CustomLeaveType[]>(DEFAULT_LEAVE_TYPES.filter(t => t.hasBalance));
  // Unpaid leave has no balance; it is counted from 0 each year against a limit Maruthi sets (none = unlimited).
  const [unpaidType, setUnpaidType] = useState<CustomLeaveType | null>(null);
  const [unpaid, setUnpaid] = useState<UnpaidLeaveUsage | null>(null);
  const UNPAID = 'UNPAID';
  const BAL_TYPES = leaveTypes.map(t => t.id);
  const TYPES = unpaidType ? [...BAL_TYPES, UNPAID] : BAL_TYPES;
  const label = (id: string) => ([...leaveTypes, ...(unpaidType ? [unpaidType] : [])].find(t => t.id === id)?.name || id).replace(/ Leave$/, '');
  const unpaidLeft = unpaid && unpaid.limit !== null ? Math.max(0, unpaid.limit - unpaid.used) : null;
  const [type, setType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState('');
  const sheet = useRef<HTMLDialogElement>(null);
  // A phone keyboard covers the bottom of the screen without moving fixed elements; lift the leave form above it.
  const [kbLift, setKbLift] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!open || !vv) { setKbLift(0); return; }
    const fit = () => setKbLift(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    fit(); vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit);
    return () => { vv.removeEventListener('resize', fit); vv.removeEventListener('scroll', fit); };
  }, [open]);
  const apply = useRef<HTMLButtonElement>(null);
  const today = ymd(new Date());

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [bal, requests, active, logs, config, shift, hols, types] = await Promise.all([
          hrService.getLeaveBalance(user.id), hrService.getLeaves(), hrService.getActiveAttendance(user.id),
          hrService.getAttendance({ employeeId: user.id, since: today, until: today }), hrService.getConfig(),
          hrService.resolveShiftForEmployee(user.id, user.shiftId), hrService.getHolidays(),
          hrService.getLeaveTypes().catch(() => DEFAULT_LEAVE_TYPES),
        ]);
        if (!alive) return;
        const withBalance = types.filter(t => t.hasBalance);
        if (withBalance.length) setLeaveTypes(withBalance);
        // Offer Unpaid only once its yearly count loads (needs migration 0091).
        const unpaidRow = await Promise.resolve().then(() => hrService.getUnpaidLeaveOverview()).then(o => o.people.find(p => p.employeeId === user.id) || null).catch(() => null);
        if (!alive) return;
        setUnpaid(unpaidRow);
        setUnpaidType(unpaidRow ? (types.find(t => t.id === UNPAID) || null) : null);
        setBalance(bal); setLeaves(requests.filter(l => l.employeeId === user.id));
        setAttendance(active || logs.filter(l => l.date === today).sort((a,b) => (b.checkIn || '').localeCompare(a.checkIn || ''))[0]);
        setWorkingDays((shift?.workingDays || config.workingDays || []).map(d => d.slice(0,3).toUpperCase()));
        setHolidays(hols.map(h => h.date)); setReady(true);
        // Announcements are extra: if they fail to load, the rest of the day still shows.
        const ann = await calendarService.announcementsOn(today).catch(() => null);
        if (alive && ann) setAnnouncements(ann);
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : 'Could not load your day. Please reload.'); }
    };
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 30000);
    window.addEventListener('focus', load);
    return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', load); };
  }, [user.id, user.shiftId, today]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => { setMessage(''); setUndo(null); }, 6000);
    return () => clearTimeout(timer);
  }, [message]);
  useEffect(() => {
    if (!open) return;
    sheet.current?.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, [open]);
  const close = () => { sheet.current?.close(); setOpen(false); apply.current?.focus(); };
  const showLeave = () => { setType(TYPES[0] || ''); setFrom(''); setTo(''); setNote(''); setFormError(''); setOpen(true); };
  // A tapped phone notification opens what it is about: the task (scrolled to and highlighted),
  // the leave sheet with its requests, or today's announcement at the top.
  const [pushTask, setPushTask] = useState<{ id: string; refreshed: boolean; waiting?: boolean } | null>(null);
  const [pushHit, setPushHit] = useState('');
  const showLeaveRef = useRef(showLeave); showLeaveRef.current = showLeave;
  const hiddenRef = useRef(hiddenAnn); hiddenRef.current = hiddenAnn;
  useEffect(() => subscribePushTarget(t => {
    setStuckFor(null); setDoneFor(null); setCommentsFor(null);
    if (t.kind === 'task') { setQuery(''); setPushTask({ id: t.taskId, refreshed: false }); return; }
    if (sheet.current?.open) { sheet.current.close(); setOpen(false); }
    if (t.kind === 'leave') { showLeaveRef.current(); return; }
    if (t.kind === 'announcement' && hiddenRef.current.length) {
      // An announcement closed earlier on this phone shows again when its notification is tapped.
      setHiddenAnn([]); try { localStorage.removeItem(hiddenKey); } catch { /* storage unavailable */ }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }), [hiddenKey]);
  useEffect(() => {
    if (!pushTask || loading || pushTask.waiting) return;
    const t = tasks.find(x => x.id === pushTask.id);
    if (!t) {
      // The task may be newer than the loaded list: refresh once, then give up quietly.
      if (pushTask.refreshed) { setPushTask(null); setMessage('That task was deleted or moved.'); return; }
      const id = pushTask.id;
      setPushTask({ id, refreshed: true, waiting: true });
      void refresh().finally(() => setPushTask(cur => (cur?.id === id ? { id, refreshed: true } : cur)));
      return;
    }
    if (old(t)) setHistory(true);
    setPushTask(null);
    setPushHit(t.id);
    window.setTimeout(() => document.getElementById(`task-${t.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
    window.setTimeout(() => setPushHit(cur => (cur === t.id ? '' : cur)), 2600);
  }, [pushTask, tasks, loading]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = from;
  const end = to || from;
  let days = 0;
  if (start && end && end >= start) {
    for (let d = date(start); d <= date(end); d.setDate(d.getDate() + 1)) {
      if (workingDays.includes(d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()) && !holidays.includes(ymd(d))) days++;
    }
  }
  const remaining = type === UNPAID ? (unpaidLeft ?? Infinity) : Number(balance?.[type] || 0);
  const validation = !start ? '' : start < today ? 'Choose today or a future date.' : end < start ? 'End date is before the start date.' : !days ? 'These dates fall on non-working days.' : leaves.some(l => l.status !== 'REJECTED' && l.startDate <= end && l.endDate >= start) ? 'You already have a leave request on these dates.' : days > remaining ? (type === UNPAID ? `Only ${remaining} unpaid ${remaining === 1 ? 'day' : 'days'} left this year. Ask Maruthi to raise your limit.` : `Only ${remaining} ${label(type).toLowerCase()} days left.`) : '';
  const submitLeave = async () => {
    if (!canWrite || busy || !days || validation || !note.trim()) return;
    setBusy('leave'); setFormError('');
    try {
      await employeeService.applyForLeave({ type, startDate: start, endDate: end, totalDays: days, reason: note.trim() }, user);
      const requests = await hrService.getLeaves(); setLeaves(requests.filter(l => l.employeeId === user.id));
      if (type === UNPAID) setUnpaid(u => u && { ...u, used: u.used + days });
      close(); setMessage(`${label(type)} leave request sent`);
    } catch (e) { setFormError(e instanceof Error ? e.message : 'Could not send request.'); }
    finally { setBusy(''); }
  };
  const updateTask = async (task: AssignedTask, status: TaskStatus, undoing = false) => {
    if (busy || !canWrite) return;
    setBusy(task.id); setError('');
    try {
      await assignedTaskService.setStatus(task.id, status); await refresh();
      setUndo(status === 'END' && !undoing ? task : null);
      setMessage(undoing ? 'Change undone' : status === 'END' ? 'Marked done' : status === 'NOT_STARTED' ? 'Paused' : status === 'STUCK' ? 'Marked stuck. Your manager can see it.' : task.status === 'END' ? 'Reopened task' : 'Started task');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not update task.'); }
    finally { setBusy(''); }
  };
  const saveStuck = async (progress: number, reason: string) => {
    if (!stuckFor || busy) return;
    setBusy(stuckFor.id); setStuckErr('');
    try {
      await assignedTaskService.markStuck(stuckFor.id, progress, reason); await refresh();
      setStuckFor(null); setUndo(null); setMessage('Marked stuck. Your manager can see why.');
    } catch (e) { setStuckErr(e instanceof Error ? e.message : 'Could not save. Try again.'); }
    finally { setBusy(''); }
  };
  const saveDone = async (note: string) => {
    if (!doneFor || busy || !canWrite) return;
    setBusy(doneFor.id); setDoneErr('');
    try {
      await assignedTaskService.completeWithNote(doneFor.id, note); await refresh();
      setDoneFor(null); setUndo(null); setMessage('Marked done. Your comment was saved.');
    } catch (e) { setDoneErr(e instanceof Error ? e.message : 'Could not save. Try again.'); }
    finally { setBusy(''); }
  };
  const doneToday = (t: AssignedTask) => t.status === 'END' && !!t.completed_at && ymd(new Date(t.completed_at)) === today;
  const old = (t: AssignedTask) => t.status === 'END' && !doneToday(t);
  // Open tasks first, High priority on top; finished ones keep their order below.
  const visible = tasks.filter(t => (!old(t) || history || query.trim()) && [t.description, t.project_name || ''].some(value => value.toLowerCase().includes(query.trim().toLowerCase())))
    .sort((a, b) => Number(a.status === 'END') - Number(b.status === 'END') || (a.status === 'END' ? 0 : priorityRank(a) - priorityRank(b)));
  const active = !!attendance?.checkIn && !attendance.checkOut;
  const punchTime = active ? attendance?.checkIn : attendance?.checkOut;
  // Cancelled requests (by the employee, a holiday or a check-in) are not upcoming.
  const upcoming = leaves.filter(l => l.endDate >= today && l.status !== 'CANCELLED').sort((a,b) => a.startDate.localeCompare(b.startDate));
  // Checking in on a leave day gives that day back (migration 0098), so say so before they tap Check in.
  const leaveToday = !attendance?.checkIn && leaves.some(l => ['APPROVED', 'PENDING_MANAGER', 'PENDING_HR'].includes(l.status) && l.startDate <= today && l.endDate >= today);

  return <div className="employee-day" data-theme={darkMode ? 'dark' : 'light'}>
    <header className="appbar"><div className="appbar-in"><div className="account-brand"><a className="lockup" href="#/dashboard" aria-label="Voxel1 home"><img src="/img/voxel1-mark.png" alt="" /><span className="wm"><b>VOXEL1</b></span></a><AccountModeSwitch user={user} /></div><span className="chip-date chip-name" title={user.name || undefined}>{user.name || date(today).toLocaleDateString('en-GB', { weekday:'short', day:'numeric', month:'short' })}</span></div></header>
    <main className="wrap">
      <section className="hero" aria-labelledby="dayTitle"><h1 id="dayTitle">{date(today).toLocaleDateString('en-GB', { weekday:'long', day:'numeric', month:'long' })}</h1>
        <div className="att"><div className="att-l"><span className={`dot${active ? '' : ' off'}`} /><div><b>{!ready ? 'Loading attendance…' : active ? 'Checked in' : attendance?.checkOut ? 'Checked out' : 'Not checked in'}</b><span>{punchTime ? `at ${punchTimeLabel(punchTime)}` : leaveToday ? 'On leave today · checking in gives the day back' : 'Start your day'}</span><button ref={apply} className="linkbtn al" onClick={showLeave} disabled={!ready || !canWrite}>Apply leave</button></div></div><button className={`btn att-btn ${active ? 'leave-btn' : 'in'}`} disabled={!ready || !canWrite} onClick={() => onNavigate(active ? 'attendance-finish' : 'attendance-quick-office')}>{active ? 'Check out' : 'Check in'}</button></div>
        <AutoAttendanceCard employeeId={user.id} />
      </section>
      {!!shownAnn.length && <section className="ann" aria-label="Announcements">{shownAnn.map(a => <div className="ann-i" key={a.id}><span className="mic"><AnnouncementIcon size={18} /></span><div className="t"><span>Announcement</span><time className="ann-when" dateTime={a.event_time ? `${a.event_date}T${a.event_time.slice(0, 5)}` : a.event_date}>{date(a.event_date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}{a.event_time ? ` · ${punchTimeLabel(a.event_time)}` : ''}</time><p>{a.title}</p></div><button type="button" className="ann-x" aria-label="Close announcement" onClick={() => hideAnnouncement(a.id)}><X size={18} aria-hidden="true" /></button></div>)}</section>}
      {error && <p className="err" role="alert">{error}</p>}
      <div className="tasks-h"><h2>My Tasks</h2><span>{tasks.filter(t => t.status !== 'END').length} open · {tasks.filter(doneToday).length} done today</span></div>
      <div className="search"><Search size={18} /><label htmlFor="task-query" className="vh">Search project or task</label><input id="task-query" type="search" placeholder="Search project or task" value={query} onChange={e => setQuery(e.target.value)} /></div>
      <div className="list" aria-live="polite">{taskError ? <p className="empty" role="alert">{taskError}</p> : loading ? <p className="empty">Loading tasks…</p> : !visible.length ? <p className="empty">{query ? `No tasks match “${query}”` : 'All clear for today'}</p> : visible.map(t => {
        const done = t.status === 'END', progress = t.status === 'START' || t.status === 'PROGRESS', stuck = t.status === 'STUCK';
        const half = halfDayLabel(t, now);
        return <div className={`task${done ? ' done' : ''}${pushHit === t.id ? ' push-hit' : ''}`} id={`task-${t.id}`} key={t.id}><div className="t"><div className="meta">{!done && <span className={`prio ${priorityOf(t).toLowerCase()}`}>{priorityLabel[priorityOf(t)]}</span>}<span className="project-with-comments"><span className="p">Project: {t.project_name || 'No project'}</span><button type="button" className="task-comments-eye" aria-label={`View previous comments for ${t.description}`} onClick={() => setCommentsFor(t)}><Eye size={18} aria-hidden="true" /></button></span><span className={`d${stuck ? ' stuck' : progress ? ' prog' : ''}`}>{done ? doneToday(t) ? 'Done today' : t.completed_at ? `Done ${short(ymd(new Date(t.completed_at)))}` : 'Done' : stuck ? 'Stuck' : progress ? 'In progress' : 'Not started'}</span></div><div className="ttl">{t.description}</div>{!!t.recurrence_days?.length && <div className="task-dates">{recurrenceLabel(t.recurrence_days)}</div>}{half && <div className={`half${half.late ? ' late' : ''}`}>{half.text}</div>}{stuck && t.stuck_reason && <div className="stuck-note"><b>{t.stuck_progress ?? 0}% done</b> · {t.stuck_reason}</div>}<div className="task-dates">{t.created && <span className="assigned-date">Assigned <time dateTime={t.created}>{new Date(t.created).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</time></span>}<span className={`due-date${!done && t.due_date && t.due_date < today ? ' overdue' : !done && t.due_date === today ? ' today' : ''}`}>{t.due_date ? <>{!done && t.due_date < today ? 'Overdue' : !done && t.due_date === today ? 'Due today' : 'Due'} <time dateTime={t.due_date}>{date(t.due_date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</time></> : 'No due date'}</span></div></div>{done ? <div className="donebox"><span className="ok"><Check size={13} />Done</span><button disabled={!!busy || !canWrite} onClick={() => updateTask(t,'START')}>Reopen</button></div> : <div className="seg"><button className={progress ? 'on' : ''} disabled={!!busy || !canWrite} onClick={() => updateTask(t,progress ? 'NOT_STARTED' : 'START')}>{progress ? 'Pause' : 'Start'}</button><button className={stuck ? 'on stuck' : ''} aria-pressed={stuck} disabled={!!busy || !canWrite} onClick={() => { if (stuck) void updateTask(t, 'PROGRESS'); else { setStuckErr(''); setStuckFor(t); } }}>Stuck</button><button disabled={!!busy || !canWrite} onClick={() => { setDoneErr(''); setDoneFor(t); }}>Done</button></div>}</div>;
      })}</div>
      {!query.trim() && tasks.some(old) && <button className={`more${history ? ' open' : ''}`} aria-expanded={history} onClick={() => setHistory(!history)}>{history ? 'Hide finished tasks' : `Show more (${tasks.filter(old).length} finished earlier)`}<ChevronDown size={16}/></button>}
    </main>
    {open && <dialog ref={sheet} className="sheet show" aria-labelledby="sheetTitle" style={kbLift ? { bottom: kbLift, maxHeight: `calc(100% - ${kbLift + 12}px)` } : undefined} onCancel={e => { e.preventDefault(); if (busy !== 'leave') close(); }} onClick={e => { if (e.target === e.currentTarget && busy !== 'leave') { const r=e.currentTarget.getBoundingClientRect(); if(e.clientY < r.top || e.clientX < r.left || e.clientX > r.right) close(); } }}><div className="grab"/><div className="sheet-h"><h2 id="sheetTitle">Leave</h2><button className="x" aria-label="Close" disabled={busy === 'leave'} onClick={close}><X size={18}/></button></div>
      <div className="bal">{BAL_TYPES.map(t => <div key={t}><b>{balance ? Number(balance[t] || 0) : '–'}</b><span>{label(t)}</span></div>)}
        {unpaidType && unpaid && <div className="unpaid" title={unpaid.limit === null ? 'Unpaid days used this year (no limit)' : `Unpaid days used this year, out of ${unpaid.limit}`}><b>{unpaid.used}{unpaid.limit !== null && <small>/{unpaid.limit}</small>}</b><span>Unpaid used</span></div>}</div>
      <div className="fl"><span className="lab" id="leave-type">Leave type</span><div className="tseg" role="radiogroup" aria-labelledby="leave-type">{TYPES.map(t => <button key={t} role="radio" aria-checked={type===t} onClick={() => setType(t)}>{label(t)}</button>)}</div></div>
      <div className="fl dates show"><div className="field"><label htmlFor="leave-from">From</label><input id="leave-from" type="date" min={today} value={from} onChange={e => { const v = e.target.value; setFrom(v); if (!to || to < v) setTo(v); }}/></div><div className="field"><label htmlFor="leave-to">To</label><input id="leave-to" type="date" min={from || today} value={to} onChange={e => setTo(e.target.value)}/></div></div>
      <div className="fl"><label className="lab" htmlFor="leave-note">Reason</label><input id="leave-note" className="note" required placeholder="e.g. Family function" autoComplete="off" value={note} onChange={e => setNote(e.target.value)}/></div>
      {formError || validation ? <div className="err" role="alert">{formError || validation}</div> : <div className="msg">{!start ? 'Select dates' : <><b>{days} {days === 1 ? 'day' : 'days'}</b> · {type === UNPAID ? (unpaidLeft === null ? `unpaid, ${(unpaid?.used || 0) + days} used this year` : `${unpaidLeft - days} unpaid left this year after`) : `${remaining - days} ${label(type)} left after`}{!note.trim() && ' · add a reason'}</>}</div>}
      <button className="btn primary send" disabled={!!busy || !canWrite || !start || !days || !!validation || !note.trim()} onClick={submitLeave}>{busy==='leave' ? 'Sending…' : 'Apply leave'}</button>
      <div className="upc"><h3>Upcoming leave requests</h3>{!upcoming.length ? <span>No upcoming requests</span> : upcoming.map(l => <div className="lv" key={l.id}><div className="cal"><b>{date(l.startDate).getDate()}</b><span>{date(l.startDate).toLocaleDateString('en-GB',{month:'short'})}</span></div><div className="t"><b>{label(l.type)} leave</b><span>{l.startDate === l.endDate ? date(l.startDate).toLocaleDateString('en-GB',{weekday:'long'}) : `${short(l.startDate)} – ${short(l.endDate)}`}, {l.totalDays === 0.5 ? 'Half day' : `${l.totalDays} ${l.totalDays === 1 ? 'day' : 'days'}`}</span></div><span className={`pill ${l.status === 'APPROVED' ? 'ok' : l.status === 'REJECTED' ? 'bad' : 'pend'}`}>{l.status === 'APPROVED' ? '✓ Approved' : l.status === 'REJECTED' ? '× Rejected' : '◷ Pending'}</span></div>)}</div>
    </dialog>}
    {stuckFor && <StuckNoteDialog title={stuckFor.description} busy={busy === stuckFor.id} error={stuckErr}
      onCancel={() => setStuckFor(null)} onSave={(p, r) => void saveStuck(p, r)} />}
    {doneFor && <DoneNoteDialog title={doneFor.description} busy={busy === doneFor.id} error={doneErr}
      onCancel={() => setDoneFor(null)} onSave={note => void saveDone(note)} />}
    {commentsFor && <TaskCommentsDialog task={commentsFor} onClose={() => setCommentsFor(null)} />}
    {message && <div className="toast show" role="status"><span>{message}</span>{undo && <button disabled={!!busy} onClick={() => updateTask(undo, undo.status === 'STUCK' ? 'PROGRESS' : undo.status, true)}>Undo</button>}</div>}
  </div>;
}
