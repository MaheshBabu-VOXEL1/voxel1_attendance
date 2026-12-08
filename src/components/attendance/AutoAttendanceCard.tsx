import { useCallback, useEffect, useState } from 'react';
import { MapPin } from 'lucide-react';
import { autoAttendanceService, AutoState } from '../../services/autoAttendance.service';

/**
 * Employee home: automatic check-in status (Android app only; renders nothing elsewhere).
 * The explanation above "Turn on" is the prominent disclosure Google Play requires before asking
 * for background location.
 */
export default function AutoAttendanceCard({ employeeId, onChange }: { employeeId: string; onChange?: () => void }) {
  const [state, setState] = useState<AutoState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    autoAttendanceService.getState(employeeId).then(setState).catch(() => setState({ kind: 'unavailable' }));
  }, [employeeId]);

  useEffect(() => {
    load();
    // Coming back from Android settings, or a check-in/out happened in the background.
    const onFocus = () => { load(); onChange?.(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const timer = window.setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); clearInterval(timer); };
  }, [load, onChange]);

  if (!state || state.kind === 'unavailable') return null;

  const turnOn = async () => {
    setBusy(true); setErr('');
    try {
      const next = await autoAttendanceService.enable(employeeId);
      setState(next);
      onChange?.();
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not turn on auto check-in.'); }
    finally { setBusy(false); }
  };

  return <section className={`auto-att ${state.kind}`} aria-live="polite">
    <span className="auto-ic"><MapPin size={18} aria-hidden="true" /></span>
    <div className="auto-t">
      {state.kind === 'off' && <>
        <b>Auto check-in</b>
        <span>Voxel1 uses your location in the background, even when the app is closed, to check you in when you reach the office and check you out when you leave it. Your location is only compared with the office areas.</span>
      </>}
      {state.kind === 'needs-permission' && <>
        <b>One more step</b>
        <span>Set Location to <strong>Allow all the time</strong> so attendance works while the app is closed.</span>
      </>}
      {state.kind === 'on' && <>
        <b>Auto check-in is on</b>
        <span>You are checked in when you reach the office and checked out when you leave. Lunch time (1:00–3:30 pm) still counts when you come back.</span>
      </>}
      {err && <span className="auto-err" role="alert">{err}</span>}
    </div>
    {state.kind === 'off' && <button className="btn auto-btn" disabled={busy} onClick={turnOn}>{busy ? 'Turning on…' : 'Turn on'}</button>}
    {state.kind === 'needs-permission' && <button className="btn auto-btn" disabled={busy} onClick={async () => { setBusy(true); try { const s = await autoAttendanceService.enable(employeeId); if (s.kind === 'needs-permission') await autoAttendanceService.openSettings(); setState(s); } catch { await autoAttendanceService.openSettings(); } finally { setBusy(false); } }}>Allow</button>}
  </section>;
}
