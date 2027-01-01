import { apiRequest } from './client';

export type WaStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr_pending'
  | 'connected'
  | 'logged_out'
  | 'failed';

/** A code to type into WhatsApp on the phone with that number. */
export type LinkCode = {
  code: string;
  /** As +62… */
  phone: string;
  expiresInMs: number;
};

export type WaSnapshot = {
  status: WaStatus;
  jid: string | null;
  lastError: string | null;
  code: LinkCode | null;
};

export type WaEvent =
  | { type: 'status'; value: WaStatus; jid: string | null; error: string | null }
  | { type: 'qr'; value: string }
  | { type: 'code'; value: LinkCode | null }
  | { type: 'error'; code: string; message: string };

export function getStatus() {
  return apiRequest<WaSnapshot>('/api/wa/status');
}

export function connect() {
  return apiRequest<WaSnapshot>('/api/wa/connect', { method: 'POST' });
}

/** Ask WhatsApp for a code. The server reads the number like a contact's. */
export function linkWithCode(phone: string) {
  return apiRequest<WaSnapshot>('/api/wa/link-code', { method: 'POST', body: { phone } });
}

export function disconnect() {
  return apiRequest<WaSnapshot>('/api/wa/disconnect', { method: 'POST' });
}

export function logout() {
  return apiRequest<WaSnapshot>('/api/wa/logout', { method: 'POST' });
}
