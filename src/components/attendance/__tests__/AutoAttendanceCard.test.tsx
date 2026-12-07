import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { writeFileSync } from 'node:fs';
import AutoAttendanceCard, { backByTime } from '../AutoAttendanceCard';

const mocks = vi.hoisted(() => ({ getState: vi.fn(), enable: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../../services/autoAttendance.service', () => ({ autoAttendanceService: mocks }));

const at = (hm: string) => { const [h, m] = hm.split(':').map(Number); return new Date(2026, 11, 7, h, m); };

describe('backByTime (2 hours away, lunch 13:00–15:30 not counted)', () => {
  it.each([
    ['10:00', '12:00'], // before lunch, no overlap
    ['11:30', '16:00'], // 1.5 h before lunch + 0.5 h after
    ['12:00', '16:30'],
    ['13:10', '17:30'], // left during lunch: 2 h from 15:30
    ['15:40', '17:40'], // after lunch
  ])('away since %s → back by %s', (away, back) => {
    expect(backByTime(at(away))).toBe(back);
  });
});

describe('AutoAttendanceCard', () => {
  beforeEach(() => { Object.values(mocks).forEach(m => m.mockReset()); });

  it('renders nothing outside the Android app', async () => {
    mocks.getState.mockResolvedValue({ kind: 'unavailable' });
    const { container } = render(<AutoAttendanceCard employeeId="e1" />);
    await waitFor(() => expect(mocks.getState).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('explains background location before turning on, then shows it on', async () => {
    mocks.getState.mockResolvedValue({ kind: 'off' });
    mocks.enable.mockResolvedValue({ kind: 'on', native: {}, awaySince: null });
    render(<AutoAttendanceCard employeeId="e1" />);
    expect(await screen.findByText(/even when the app is closed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('Auto check-in is on')).toBeTruthy();
    expect(mocks.enable).toHaveBeenCalledWith('e1');
  });

  it('opens settings when "Allow all the time" is still missing', async () => {
    mocks.getState.mockResolvedValue({ kind: 'needs-permission', native: {} });
    mocks.enable.mockResolvedValue({ kind: 'needs-permission', native: {} });
    render(<AutoAttendanceCard employeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(mocks.openSettings).toHaveBeenCalled());
  });

  it('shows when an away person must be back', async () => {
    mocks.getState.mockResolvedValue({ kind: 'on', native: {}, awaySince: at('11:30').toISOString() });
    render(<AutoAttendanceCard employeeId="e1" />);
    expect(await screen.findByText(/Come back by 4:00 pm, or you will be checked out at 11:30 am/)).toBeTruthy();
  });

  it('dumps each state for a visual check', async () => {
    const out: string[] = [];
    for (const s of [{ kind: 'off' }, { kind: 'needs-permission', native: {} }, { kind: 'on', native: {}, awaySince: null }, { kind: 'on', native: {}, awaySince: at('13:10').toISOString() }]) {
      mocks.getState.mockResolvedValue(s);
      const { container, unmount } = render(<AutoAttendanceCard employeeId="e1" />);
      await waitFor(() => expect(container.querySelector('.auto-att')).toBeTruthy());
      out.push(container.innerHTML);
      unmount();
    }
    if (process.env.AUTO_CARD_DUMP) writeFileSync(process.env.AUTO_CARD_DUMP, out.join('\n'));
  });
});
