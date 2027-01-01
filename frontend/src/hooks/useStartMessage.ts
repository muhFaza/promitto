import { useNavigate } from 'react-router-dom';
import type { Recipient } from '../lib/attempt';
import { useAuthStore } from '../stores/auth';
import { useComposeStore } from '../stores/compose';

/**
 * Open compose for someone. With no text only the recipient changes, and
 * whatever was already being written stays. With text it is another message, so
 * it asks before replacing one.
 */
export function useStartMessage() {
  const userId = useAuthStore((s) => s.user?.id);
  const navigate = useNavigate();

  // `resendOf` is the failed send this is another try of.
  return (recipient: Recipient, messageText?: string, resendOf: string | null = null) => {
    // Compose may not have been opened yet, so the saved draft may not be loaded.
    if (userId) useComposeStore.getState().restore(userId);
    const { messageText: draft, prefill, setRecipient } = useComposeStore.getState();
    if (messageText === undefined) {
      setRecipient(recipient);
    } else {
      if (
        draft.trim() !== '' &&
        draft !== messageText &&
        !confirm('Replace the message you are writing?')
      ) {
        return;
      }
      prefill({ recipient, messageText, resendOf });
    }
    navigate('/app#compose');
  };
}
