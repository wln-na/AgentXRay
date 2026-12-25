import { useEffect } from 'react';
import { toast } from 'sonner';

// Listen at app level so automatic and manual playback both surface failures,
// including when the settings dialog is closed. Reuse ids to avoid toast floods.
export function useVoiceNotices(): void {
  useEffect(() => {
    const onNotice = (event: Event) => {
      const notice = (event as CustomEvent<{ kind?: string; message?: string }>).detail;
      if (!notice || typeof notice.message !== 'string') return;
      const options = { id: `voice-${notice.kind}`, duration: 10_000 };
      if (notice.kind === 'fallback') toast.warning(notice.message, options);
      else toast.error(notice.message, options);
    };
    window.addEventListener('agentxray:voice-notice', onNotice);
    return () => window.removeEventListener('agentxray:voice-notice', onNotice);
  }, []);
}
