// Storage can be blocked or full. Keep the current React state in either case.
export function preference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function savePreference(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Session only. */ }
}
