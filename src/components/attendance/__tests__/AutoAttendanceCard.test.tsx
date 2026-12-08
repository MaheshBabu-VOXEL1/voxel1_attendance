import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AutoAttendanceCard from '../AutoAttendanceCard';
import { lunchCreditMinutes } from '../../../utils/lunchCredit';

const mocks = vi.hoisted(() => ({ getState: vi.fn(), enable: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../../services/autoAttendance.service', () => ({ autoAttendanceService: mocks }));

const m = (hm: string) => { const [h, mm] = hm.split(':').map(Number); return h * 60 + mm; };

describe('lunchCreditMinutes (gap between two sessions, lunch 13:00–15:30)', () => {
  it.each([
    ['13:00', '15:30', 150], // whole lunch out, came back
    ['12:40', '14:10', 70],  // left before lunch: only 13:00–14:10 counts
    ['13:20', '16:00', 130], // came back after lunch ended: 13:20–15:30
    ['11:00', '11:45', 0],   // morning errand: no lunch credit
    ['16:00', '17:00', 0],   // after lunch
  ])('out %s, back %s → %i min', (out, back, credit) => {
    expect(lunchCreditMinutes(m(out), m(back))).toBe(credit);
  });
});

describe('AutoAttendanceCard', () => {
  beforeEach(() => { Object.values(mocks).forEach(fn => fn.mockReset()); });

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
    expect(screen.getByText(/check you out when you leave it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('Auto check-in is on')).toBeTruthy();
    expect(screen.getByText('You are checked in and checked out automatically.')).toBeTruthy();
    expect(mocks.enable).toHaveBeenCalledWith('e1');
  });

  it('opens settings when "Allow all the time" is still missing', async () => {
    mocks.getState.mockResolvedValue({ kind: 'needs-permission', native: {} });
    mocks.enable.mockResolvedValue({ kind: 'needs-permission', native: {} });
    render(<AutoAttendanceCard employeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(mocks.openSettings).toHaveBeenCalled());
  });
});
