import { useEffect, useState } from 'react';
import { preference, savePreference } from './preferences.ts';

export function useTheme() {
  const [theme, setTheme] = useState(() => preference('appearance') || 'System');
  useEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.theme = theme === 'System' ? (system.matches ? 'Dark' : 'Light') : theme;
    }
    apply();
    system.addEventListener('change', apply);
    savePreference('appearance', theme);
    return () => system.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme] as const;
}
