import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function Kpi({
  title,
  Icon,
  value,
  foot,
}: {
  title: string;
  Icon: LucideIcon;
  value: ReactNode;
  foot: ReactNode;
}) {
  return (
    <div className="card kpi">
      <div className="between">
        <span className="muted">{title}</span>
        <span className="icon-box">
          <Icon size={16} />
        </span>
      </div>
      <div className="kpi-value">{value}</div>
      <div className="kpi-foot">{foot}</div>
    </div>
  );
}
