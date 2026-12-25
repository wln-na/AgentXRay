import { useEffect } from 'react';
import { getVoiceSettings } from '@/api/client';
import { getVoiceSettingsSyncRevision, useAppStore } from '@/store';

// Keeps this tab's voice flags in step with the server copy, which the desktop
// pet also writes. localStorage makes the UI boot instantly but only this
// origin can read it — without this poll, flipping the switch in the pet would
// leave the browser's pill showing the opposite state until a reload.
export function useVoiceSettingsSync() {
  useEffect(() => {
    const hydrate = useAppStore.getState().hydrateVoiceSettings;
    let alive = true;
    let requestId = 0;
    const sync = async () => {
      const id = ++requestId;
      const revision = getVoiceSettingsSyncRevision();
      try {
        const settings = await getVoiceSettings();
        if (alive && id === requestId && revision !== null && revision === getVoiceSettingsSyncRevision()) {
          hydrate(settings);
        }
      } catch {
        console.warn('voice settings sync failed');
      }
    };
    void sync();
    const timer = setInterval(() => void sync(), 15_000);
    window.addEventListener('focus', sync);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener('focus', sync);
    };
  }, []);
}
