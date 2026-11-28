import { ArrowRight, Hand, Loader2, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentTask } from '../../src/agent/types';

const clip = (text: string, limit = 48) => (text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text);

const needsYou = (task: AgentTask) => Boolean(task.waiting) || task.status === 'paused';

/**
 * Turns of other tabs' conversations keep running while you look elsewhere;
 * this bar says so, and takes you there when one needs you.
 */
export function OtherTasksBar({ tasks, onShow }: { tasks: AgentTask[]; onShow: (task: AgentTask) => void }) {
  const { t } = useTranslation();
  /** Rows closed here, and whether the turn needed you then: one closed while it worked comes back once it needs you. */
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const shown = tasks.filter((task) => !(task.id in closed) || (needsYou(task) && !closed[task.id]));
  if (shown.length === 0) return null;
  // The ones waiting for you first.
  const sorted = [...shown].sort((a, b) => Number(needsYou(b)) - Number(needsYou(a)));
  return (
    <div className="space-y-1.5" data-testid="other-tasks">
      {sorted.map((task) => {
        const waiting = needsYou(task);
        return (
          <div
            key={task.id}
            className={`flex animate-fade-in items-center rounded-xl border text-xs transition-colors ${
              waiting ? 'border-warning/30 bg-warning-soft hover:border-warning/50' : 'border-line bg-surface hover:border-line-strong'
            }`}
          >
            <button
              type="button"
              onClick={() => onShow(task)}
              data-testid="other-task"
              data-status={task.status}
              className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-3 text-left"
            >
              {waiting ? <Hand className="h-3.5 w-3.5 shrink-0 text-warning" /> : <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />}
              <span className="min-w-0 flex-1 truncate">
                {t(waiting ? 'tasks.waiting' : 'tasks.running', { title: clip(task.goal) })}
              </span>
              <span className="flex shrink-0 items-center gap-0.5 font-medium text-accent">
                {t('tasks.show')}
                <ArrowRight className="h-3 w-3" />
              </span>
            </button>
            <button
              type="button"
              aria-label={t('common.dismiss')}
              title={t('common.dismiss')}
              onClick={() => setClosed((previous) => ({ ...previous, [task.id]: waiting }))}
              data-testid="other-task-dismiss"
              className="flex shrink-0 items-center self-stretch px-2.5 text-muted hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
