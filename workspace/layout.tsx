import type { ReactNode } from 'react';

export function WorkspaceLayout({ children, secondary, scoreStrip, mobileSecondary = 'hide' }: {
  children: ReactNode;
  secondary?: ReactNode;
  scoreStrip?: ReactNode;
  mobileSecondary?: 'hide' | 'stack';
}) {
  return <>
    <div className="score-strip">{scoreStrip}</div>
    <div className={secondary ? `columns mobile-secondary-${mobileSecondary}` : undefined}>
      <div>{children}</div>
      {secondary && <aside>{secondary}</aside>}
    </div>
  </>;
}
