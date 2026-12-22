import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#cbd2df] bg-white px-6 py-12 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] text-[#4b5563]">
        <Icon className="h-5 w-5" />
      </div>
      <h3 className="mt-3 text-sm font-semibold text-[#111827]">{title}</h3>
      <p className="mt-1 max-w-md text-sm text-[#4b5563]">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
