import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useState } from 'react';
import AiAssistantChat from './AiAssistantChat';
import type { AiMessage } from '../../services/aiAssistant.service';

const mocks = vi.hoisted(() => ({
  ask: vi.fn(), assign: vi.fn(), createProject: vi.fn(), createUnassigned: vi.fn(),
  get: vi.fn(), setPlan: vi.fn(), reassign: vi.fn(), addEvent: vi.fn(),
}));
vi.mock('../../services/assignedTask.service', async (orig) => {
  const real = await orig<typeof import('../../services/assignedTask.service')>();
  return { ...real, assignedTaskService: { assign: mocks.assign, createProject: mocks.createProject, createUnassigned: mocks.createUnassigned, get: mocks.get, setPlan: mocks.setPlan, reassign: mocks.reassign } };
});
vi.mock('../../services/calendar.service', () => ({ calendarService: { addEvent: mocks.addEvent } }));
vi.mock('../../services/aiAssistant.service', async (orig) => {
  const real = await orig<typeof import('../../services/aiAssistant.service')>();
  return { ...real, aiAssistantService: { canUse: vi.fn(async () => true), ask: mocks.ask } };
});

function Host() {
  const [m, setM] = useState<AiMessage[]>([]);
  return <AiAssistantChat messages={m} setMessages={setM} onClose={() => {}} />;
}

describe('AI assistant chat', () => {
  beforeEach(() => { for (const m of Object.values(mocks)) m.mockReset(); });

  it('sends a suggested question and shows the answer with bullets and bold', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: '**3 people** have no task today:\n- Abhinay\n- Dharani' });
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Who has no task today?' }));
    expect(mocks.ask).toHaveBeenCalledWith([{ role: 'user', text: 'Who has no task today?' }]);
    expect(await screen.findByText('3 people')).toBeInTheDocument();
    expect(screen.getByText('Abhinay')).toHaveClass('ai-li');
    expect(screen.queryByRole('button', { name: 'Which tasks are stuck, and why?' })).toBeNull();
  });

  it('keeps the conversation and sends earlier turns with a typed follow-up', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Two tasks are stuck.' }).mockResolvedValueOnce({ reply: 'Ravi: waiting for drawings.' });
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Which tasks are stuck, and why?' }));
    await screen.findByText('Two tasks are stuck.');
    fireEvent.change(screen.getByLabelText('Ask the Voxel1_Daily assistant'), { target: { value: 'Why is Ravi stuck?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Ravi: waiting for drawings.');
    expect(mocks.ask).toHaveBeenLastCalledWith([
      { role: 'user', text: 'Which tasks are stuck, and why?' },
      { role: 'assistant', text: 'Two tasks are stuck.' },
      { role: 'user', text: 'Why is Ravi stuck?' },
    ]);
  });

  it('says it is not connected yet when the Gemini key is missing', async () => {
    const { AiNotConfiguredError } = await import('../../services/aiAssistant.service');
    mocks.ask.mockRejectedValueOnce(new AiNotConfiguredError('not set up'));
    render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Who came late today?' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/isn't connected yet/));
  });

  const proposal = { actions: [
    { type: 'create_task' as const, summary: 'New task for Ravi: Site survey report (Tower A, due 2026-12-05)', assignee_id: 'u1', assignee_name: 'Ravi', description: 'Site survey report', project: 'Tower A', due_date: '2026-12-05' },
    { type: 'create_task' as const, summary: 'New task for Anil: Revit fixes (Tower A, due 2026-12-06)', assignee_id: 'u2', assignee_name: 'Anil', description: 'Revit fixes', project: 'Tower A', due_date: '2026-12-06' },
  ], state: 'pending' as const };
  const send = (q: string) => {
    fireEvent.change(screen.getByLabelText('Ask the Voxel1_Daily assistant'), { target: { value: q } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  };

  it('shows proposed actions and does NOTHING until Confirm is tapped', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm these 2.', proposal });
    render(<Host />);
    send('Ravi: survey report Friday. Anil: Revit fixes Saturday. Project Tower A');
    await screen.findByText(/Site survey report/);
    expect(mocks.assign).not.toHaveBeenCalled();
    mocks.assign.mockResolvedValue({}); mocks.createProject.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 2' }));
    await screen.findByText('2 actions done.');
    expect(mocks.assign).toHaveBeenCalledWith('u1', 'Site survey report', 'Tower A', '2026-12-05');
    expect(mocks.assign).toHaveBeenCalledWith('u2', 'Revit fixes', 'Tower A', '2026-12-06');
    expect(screen.queryByRole('button', { name: /Confirm/ })).toBeNull();
  });

  it('Cancel does nothing', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm these 2.', proposal });
    render(<Host />);
    send('tasks');
    await screen.findByText(/Site survey report/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Cancelled. Nothing was created.')).toBeInTheDocument();
    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it('reports an action that failed and keeps only that one to retry', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm these 2.', proposal });
    mocks.createProject.mockResolvedValue({});
    mocks.assign.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Choose an active employee'));
    render(<Host />);
    send('tasks');
    await screen.findByText(/Site survey report/);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 2' }));
    expect(await screen.findByText(/1 done\. Not done: New task for Anil.*Choose an active employee/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm 1 action' })).toBeInTheDocument();
  });

  it('changes priority and date of a task, keeping its other plan values', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm this.', proposal: { state: 'pending', actions: [
      { type: 'update_task', summary: 'Change "Revit fixes" (Anil): priority high, due 2026-12-09', task_id: 't1', priority: 'HIGH', due_date: '2026-12-09' }] } });
    mocks.get.mockResolvedValue({ id: 't1', priority: 'LOW', due_date: '2026-12-01', half_day: true });
    mocks.setPlan.mockResolvedValue({});
    render(<Host />);
    send('make Anil revit fixes high priority due 9 dec');
    await screen.findByText(/Revit fixes/);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 1 action' }));
    await screen.findByText('1 action done.');
    expect(mocks.setPlan).toHaveBeenCalledWith('t1', { priority: 'HIGH', dueDate: '2026-12-09', halfDay: false });
    expect(mocks.reassign).not.toHaveBeenCalled();
  });

  it('priority-only change keeps the due date and half-day mark; moving to a person calls reassign', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm these 2.', proposal: { state: 'pending', actions: [
      { type: 'update_task', summary: 'a', task_id: 't1', priority: 'HIGH' },
      { type: 'update_task', summary: 'b', task_id: 't2', assignee_id: 'u9' }] } });
    mocks.get.mockResolvedValue({ id: 't1', priority: 'LOW', due_date: '2026-12-04', half_day: true });
    mocks.setPlan.mockResolvedValue({}); mocks.reassign.mockResolvedValue({});
    render(<Host />);
    send('x');
    await screen.findByRole('button', { name: 'Confirm all 2' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 2' }));
    await screen.findByText('2 actions done.');
    expect(mocks.setPlan).toHaveBeenCalledWith('t1', { priority: 'HIGH', dueDate: '2026-12-04', halfDay: true });
    expect(mocks.reassign).toHaveBeenCalledWith('t2', 'u9');
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it('adds a calendar event', async () => {
    mocks.ask.mockResolvedValueOnce({ reply: 'Please confirm this.', proposal: { state: 'pending', actions: [
      { type: 'add_event', summary: 'Add to calendar: Client review (2026-12-08)', title: 'Client review', date: '2026-12-08' }] } });
    mocks.addEvent.mockResolvedValue({});
    render(<Host />);
    send('add client review on 8 dec to calendar');
    await screen.findByText(/Client review/);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 1 action' }));
    await screen.findByText('1 action done.');
    expect(mocks.addEvent).toHaveBeenCalledWith('Client review', '2026-12-08');
  });
});
