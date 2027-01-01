import type { Contact } from '../lib/types';
import { apiRequest } from './client';

/** The longest search the server takes. */
export const MAX_SEARCH = 60;

/** Some contacts have no name. Everywhere they go by their number. */
const named = (c: Contact): Contact =>
  c.displayName.trim() ? c : { ...c, displayName: c.phone };

export async function list(
  params: { search?: string; limit?: number; offset?: number } = {},
) {
  const qs = new URLSearchParams();
  if (params.search) qs.set('search', params.search);
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const r = await apiRequest<{ contacts: Contact[]; total: number }>(`/api/contacts${suffix}`);
  return { ...r, contacts: r.contacts.map(named) };
}

export async function recent(limit?: number) {
  const suffix = limit ? `?limit=${limit}` : '';
  const r = await apiRequest<{ contacts: Contact[] }>(`/api/contacts/recent${suffix}`);
  return { contacts: r.contacts.map(named) };
}

export function create(input: { phone: string; displayName: string }) {
  return apiRequest<Contact>('/api/contacts', { method: 'POST', body: input });
}

export function rename(id: string, displayName: string) {
  return apiRequest<Contact>(`/api/contacts/${id}`, {
    method: 'PATCH',
    body: { displayName },
  });
}

export function purgeSynced() {
  return apiRequest<{ deleted: number; cleared: number }>(
    '/api/contacts/purge-synced',
    { method: 'POST' },
  );
}

export function remove(id: string) {
  return apiRequest<void>(`/api/contacts/${id}`, { method: 'DELETE' });
}
