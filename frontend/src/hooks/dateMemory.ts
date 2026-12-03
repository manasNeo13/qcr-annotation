/**
 * Last picked date range + client, shared by all list pages (Annotation Table, Edit Stats, Accuracy).
 * Kept in sessionStorage → survives page switch + refresh, resets with a new tab.
 */
export type DateMemory = { from?: string; to?: string; all?: boolean; client?: string };

const KEY = 'qcr.dateRange';
let mem: DateMemory | null = null;

export function readDateMemory(): DateMemory | null {
  if (mem) return mem;
  try {
    const raw = sessionStorage.getItem(KEY);
    mem = raw ? (JSON.parse(raw) as DateMemory) : null;
  } catch {
    mem = null;
  }
  return mem;
}

export function saveDateMemory(next: DateMemory) {
  mem = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage blocked → memory only */
  }
}

/** URL query for the remembered range + client ('' when nothing remembered). */
export function dateMemoryQuery(): string {
  const m = readDateMemory();
  if (!m) return '';
  const p = new URLSearchParams();
  if (m.all) p.set('all', '1');
  else if (m.from) {
    p.set('from', m.from);
    if (m.to && m.to !== m.from) p.set('to', m.to);
  }
  if (m.client) p.set('client', m.client);
  const s = p.toString();
  return s ? `?${s}` : '';
}
