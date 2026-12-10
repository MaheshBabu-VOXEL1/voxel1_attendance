import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AutoAttendanceCard from '../AutoAttendanceCard';

const mocks = vi.hoisted(() => ({ getState: vi.fn(), enable: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../../services/autoAttendance.service', () => ({ autoAttendanceService: mocks }));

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
