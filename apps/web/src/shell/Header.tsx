import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Tone } from '../lib/job-view.ts';

export function Header({
  title,
  crumb,
  pill,
  aside,
}: {
  title: string;
  crumb?: string;
  pill?: { text: string; tone: Tone };
  aside?: ReactNode;
}) {
  return (
    <header className="header">
      {crumb && (
        <div className="breadcrumb">
          <span>Conciliações</span>
          <ChevronRight size={12} />
          <span>{crumb}</span>
        </div>
      )}
      <div className="title-row">
        <h1 className="title">{title}</h1>
        {pill && (
          <span className={`pill ${pill.tone === 'accent' ? '' : pill.tone}`}>
            {pill.text}
          </span>
        )}
        {aside && <span className="title-aside">{aside}</span>}
      </div>
    </header>
  );
}
