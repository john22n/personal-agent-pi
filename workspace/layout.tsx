import type { ReactNode } from 'react';

export function WorkspaceLayout({ children, secondary, mobileSecondary = 'hide' }: {
  children: ReactNode;
  secondary?: ReactNode;
  mobileSecondary?: 'hide' | 'stack';
}) {
  return <div className={secondary ? `columns mobile-secondary-${mobileSecondary}` : undefined}>
    <div>{children}</div>
    {secondary && <aside>{secondary}</aside>}
  </div>;
}
