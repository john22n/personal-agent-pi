import { useEffect, useState } from 'react';

export function useTheme() {
  const [theme, setTheme] = useState(() => localStorage.getItem('appearance') || 'System');
  useEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.theme = theme === 'System' ? (system.matches ? 'Dark' : 'Light') : theme;
    }
    apply();
    system.addEventListener('change', apply);
    localStorage.setItem('appearance', theme);
    return () => system.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme] as const;
}
