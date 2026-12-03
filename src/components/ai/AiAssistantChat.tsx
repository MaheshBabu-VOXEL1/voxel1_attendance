import { Fragment, useEffect, useRef, useState } from 'react';
import { Sparkles, SendHorizontal, X } from 'lucide-react';
import { aiAssistantService, AiAction, AiMessage, AiNotConfiguredError } from '../../services/aiAssistant.service';
import { assignedTaskService, priorityOf } from '../../services/assignedTask.service';
import { calendarService } from '../../services/calendar.service';
import './AiAssistantChat.css';

export const AI_SUGGESTIONS = [
  'Who has no task today?',
  'Which tasks are stuck, and why?',
  'Which tasks are delayed?',
  'Who came late today?',
  'Give me a status summary for today',
  'Which tasks could be automated?',
];

/** **bold** inside a line, without HTML injection. */
function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? <b key={i}>{part.slice(2, -2)}</b> : <Fragment key={i}>{part}</Fragment>);
}
/** The model answers in light Markdown: bullet lines and bold. Render just those. */
function Reply({ text }: { text: string }) {
  return <>{text.split('\n').map((line, i) => {
    const bullet = /^\s*[-*•]\s+/.test(line);
    const clean = line.replace(/^\s*[-*•]\s+/, '').replace(/^#+\s*/, '');
    if (!clean.trim()) return <div key={i} className="ai-gap" />;
    return bullet ? <div key={i} className="ai-li">{inline(clean)}</div> : <p key={i}>{inline(clean)}</p>;
  })}</>;
}

/** Chat with the AI assistant. The conversation lives in the parent so closing the sheet keeps it. */
export default function AiAssistantChat({ messages, setMessages, onClose }: {
  messages: AiMessage[]; setMessages: (m: AiMessage[]) => void; onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notSetUp, setNotSetUp] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [messages.length, busy]);

  const send = async (q: string) => {
    const question = q.trim();
    if (!question || busy) return;
    const next: AiMessage[] = [...messages, { role: 'user', text: question }];
    setMessages(next); setText(''); setError(''); setBusy(true);
    try {
      const { reply, proposal } = await aiAssistantService.ask(next);
      setMessages([...next, { role: 'assistant', text: reply, ...(proposal ? { proposal } : {}) }]);
    } catch (e) {
      if (e instanceof AiNotConfiguredError) setNotSetUp(true);
      else setError(e instanceof Error ? e.message : 'The AI could not answer right now. Try again.');
    } finally { setBusy(false); }
  };

  /** Runs one confirmed action with the manager's own login (same database rules as the normal screens). */
  const run = async (a: AiAction) => {
    if (a.type === 'create_task') {
      await assignedTaskService.createProject(a.project); // returns the existing project if the name already exists
      if (a.assignee_id) await assignedTaskService.assign(a.assignee_id, a.description, a.project, a.due_date);
      else await assignedTaskService.createUnassigned(a.description, a.project, a.due_date);
    } else if (a.type === 'update_task') {
      if (a.priority || a.due_date) {
        const t = await assignedTaskService.get(a.task_id);
        await assignedTaskService.setPlan(a.task_id, { priority: a.priority || priorityOf(t), dueDate: a.due_date || t.due_date || null, halfDay: a.due_date ? false : !!t.half_day });
      }
      if (a.assignee_id) await assignedTaskService.reassign(a.task_id, a.assignee_id);
    } else {
      await calendarService.addEvent(a.title, a.date);
    }
  };
  /** Tapping Confirm runs every action; the ones that fail stay on the card so Confirm can retry just those. */
  const confirm = async (index: number) => {
    const prop = messages[index]?.proposal;
    if (!prop || prop.state !== 'pending' || busy) return;
    setBusy(true); setError('');
    let made = 0; const failed: { a: AiAction; why: string }[] = [];
    for (const a of prop.actions) {
      try { await run(a); made++; } catch (e) { failed.push({ a, why: e instanceof Error ? e.message : 'failed' }); }
    }
    const result = failed.length
      ? `${made} done. Not done: ${failed.map(f => `${f.a.summary} (${f.why})`).join('; ')}`
      : `${made} ${made === 1 ? 'action' : 'actions'} done.`;
    setMessages(messages.map((m, i) => i !== index ? m : { ...m, proposal: { actions: failed.length ? failed.map(f => f.a) : prop.actions, state: failed.length ? 'pending' : 'done', result } }));
    setBusy(false);
  };
  const cancel = (index: number) => setMessages(messages.map((m, i) => i !== index || !m.proposal ? m : { ...m, proposal: { ...m.proposal, state: 'cancelled' } }));

  return <div className="ai-chat">
    <div className="grab" />
    <div className="ai-head">
      <span className="ai-mark"><Sparkles size={17} aria-hidden="true" /></span>
      <h2 id="sheetT">Voxel1_Daily assistant</h2><span className="ai-beta">Testing</span>
      <button type="button" className="ai-x" aria-label="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </div>
    <p className="ai-sub">Ask about today's tasks, attendance and leave, or which tasks could be automated. Answers come from live app data. Tell it what to do (create tasks in bulk, change a task's priority, date or person, add a calendar event). It asks for anything missing, then acts when you confirm.</p>

    <div className="ai-msgs" aria-live="polite">
      {!messages.length && <div className="ai-sugs">{AI_SUGGESTIONS.map(s =>
        <button key={s} type="button" className="ai-sug" disabled={busy} onClick={() => void send(s)}>{s}</button>)}</div>}
      {messages.map((m, i) => <div key={i} className={`ai-msg ${m.role === 'user' ? 'me' : 'bot'}`}>
        {m.role === 'user' ? m.text : <Reply text={m.text} />}
        {m.proposal && <div className="ai-prop">
          <ul>{m.proposal.actions.map((a, k) => <li key={k}>{a.summary}</li>)}</ul>
          {m.proposal.state === 'pending' && <div className="ai-prop-act">
            <button type="button" className="ai-yes" disabled={busy} onClick={() => void confirm(i)}>Confirm {m.proposal.actions.length === 1 ? '1 action' : `all ${m.proposal.actions.length}`}</button>
            <button type="button" className="ai-no" disabled={busy} onClick={() => cancel(i)}>Cancel</button></div>}
          {m.proposal.result && <div className="ai-prop-res" role="status">{m.proposal.result}</div>}
          {m.proposal.state === 'cancelled' && <div className="ai-prop-res">Cancelled. Nothing was created.</div>}
        </div>}</div>)}
      {busy && <div className="ai-msg bot ai-typing" role="status">Thinking…</div>}
      {notSetUp && <div className="ai-note" role="alert">The Voxel1_Daily assistant isn't connected yet. It will start answering once the Gemini key is added.</div>}
      {error && <div className="ai-err" role="alert">{error}</div>}
      <div ref={end} />
    </div>

    <form className="ai-ask" onSubmit={e => { e.preventDefault(); void send(text); }}>
      <label className="vh" htmlFor="aiQ">Ask the Voxel1_Daily assistant</label>
      <input id="aiQ" placeholder="Ask, or give tasks to assign…" autoComplete="off" maxLength={4000} enterKeyHint="send"
        value={text} onChange={e => setText(e.target.value)} />
      <button type="submit" className="ai-send" aria-label="Send" disabled={!text.trim() || busy}><SendHorizontal size={18} aria-hidden="true" /></button>
    </form>
  </div>;
}
