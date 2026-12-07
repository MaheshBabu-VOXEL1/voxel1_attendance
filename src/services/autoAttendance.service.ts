import { Capacitor, registerPlugin } from '@capacitor/core';
import { supabase, supabasePublicEndpoint } from './supabase';
import { OFFICE_LOCATIONS } from '../constants';

/**
 * Automatic check-in / check-out (Android app 1.0.6+, native plugin "AutoAttendance").
 *
 * The phone watches the office radius in the background and reports location fixes straight to
 * public.geo_location_event with a per-phone token (migration 0108). The database checks people in
 * when they arrive and checks them out after 2 hours away (lunch 13:00–15:30 not counted), at the
 * moment they left. On the website, iPhone or an older app version this whole feature is absent and
 * the manual Check in / Check out buttons are used as before.
 */

export interface NativeAutoStatus {
  configured: boolean;
  employeeId?: string | null;
  foreground: boolean;
  background: boolean;
  lastResult?: string | null;
  lastAt?: number;
}

interface AutoAttendancePlugin {
  status(): Promise<NativeAutoStatus>;
  configure(opts: { endpoint: string; apiKey: string; token: string; employeeId: string; offices: { name: string; lat: number; lng: number; radius: number }[] }): Promise<NativeAutoStatus>;
  disable(): Promise<{ token?: string | null }>;
  requestLocation(): Promise<NativeAutoStatus>;
  requestBackground(): Promise<NativeAutoStatus>;
  openSettings(): Promise<void>;
}

const AutoAttendance = registerPlugin<AutoAttendancePlugin>('AutoAttendance');

export type AutoState =
  | { kind: 'unavailable' }
  | { kind: 'off' }
  | { kind: 'needs-permission'; native: NativeAutoStatus }
  | { kind: 'on'; native: NativeAutoStatus; awaySince: string | null };

/** True inside the Android app version that has automatic attendance. */
export const autoAttendanceAvailable = (): boolean =>
  Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('AutoAttendance');

const offices = () => OFFICE_LOCATIONS.map(o => ({ name: o.name, lat: o.lat, lng: o.lng, radius: Number(o.radius) || 200 }));

async function serverAwaySince(): Promise<string | null> {
  const { data } = await supabase.rpc('my_auto_attendance_status');
  return (data && (data as { awaySince?: string | null }).awaySince) || null;
}

export const autoAttendanceService = {
  async getState(employeeId: string): Promise<AutoState> {
    if (!autoAttendanceAvailable()) return { kind: 'unavailable' };
    const native = await AutoAttendance.status();
    if (!native.configured) return { kind: 'off' };
    if (native.employeeId && native.employeeId !== employeeId) {
      // Another person used this phone before: stop their tracking.
      await autoAttendanceService.disable();
      return { kind: 'off' };
    }
    if (!native.background) return { kind: 'needs-permission', native };
    return { kind: 'on', native, awaySince: await serverAwaySince().catch(() => null) };
  },

  /** Asks for location ("Allow all the time"), links this phone to the person and starts watching. */
  async enable(employeeId: string): Promise<AutoState> {
    if (!autoAttendanceAvailable()) return { kind: 'unavailable' };
    let native = await AutoAttendance.status();
    if (!native.configured || native.employeeId !== employeeId) {
      if (native.configured) await autoAttendanceService.disable();
      const { data: token, error } = await supabase.rpc('register_geo_device', { p_platform: 'android' });
      if (error || !token) throw new Error('Could not turn on auto check-in. Check your internet and try again.');
      native = await AutoAttendance.configure({
        endpoint: supabasePublicEndpoint.url, apiKey: supabasePublicEndpoint.anonKey,
        token: String(token), employeeId, offices: offices(),
      });
    }
    if (!native.foreground) native = await AutoAttendance.requestLocation();
    if (native.foreground && !native.background) native = await AutoAttendance.requestBackground();
    return autoAttendanceService.getState(employeeId);
  },

  /** Opens the app's Android settings (Permissions → Location → Allow all the time). */
  async openSettings(): Promise<void> {
    if (autoAttendanceAvailable()) await AutoAttendance.openSettings();
  },

  /** Stops watching and revokes this phone's token (used on sign out). Never throws. */
  async disable(): Promise<void> {
    if (!autoAttendanceAvailable()) return;
    try {
      const { token } = await AutoAttendance.disable();
      if (token) await supabase.rpc('unregister_geo_device', { p_token: token });
    } catch (e) {
      console.warn('[AutoAttendance] Could not turn off:', e);
    }
  },
};
