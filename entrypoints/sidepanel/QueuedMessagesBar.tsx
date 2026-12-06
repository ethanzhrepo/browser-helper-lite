import { ArrowUp, Clock, CornerDownRight, FileText, Globe, Image as ImageIcon, Pause, Pencil, TextQuote, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { canSteerItem, type QueuedMessage } from '../../src/chat/queue';

/**
 * Messages the user wrote while a turn was running. Sent automatically in order
 * once the current turn finishes; plain-text items can also be steered into a
 * running multi-step task explicitly.
 */
export function QueuedMessagesBar({
  items,
  paused,
  canSteer,
  canSendNow,
  onSteer,
  onSendNow,
  onEdit,
  onRemove,
  onClear,
}: {
  items: QueuedMessage[];
  paused: boolean;
  /** A multi-step task is actively running and accepts mid-turn steering. */
  canSteer: boolean;
  /** No task is active: the user can manually send a paused queued item now. */
  canSendNow: boolean;
  onSteer: (item: QueuedMessage) => void;
  onSendNow: (item: QueuedMessage) => void;
  onEdit: (item: QueuedMessage) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;

  return (
    <div
      className={`animate-fade-in overflow-hidden rounded-xl border bg-surface shadow-soft ${paused ? 'border-warning/35' : 'border-line'}`}
      data-testid="queued-messages"
      data-paused={paused ? 'true' : 'false'}
    >
      <div className={`flex items-center gap-1.5 border-b border-line px-3 py-1.5 text-[11px] ${paused ? 'bg-warning-soft/70 text-warning' : 'bg-subtle/60 text-muted'}`}>
        {paused ? <Pause className="h-3 w-3 shrink-0" /> : <Clock className="h-3 w-3 shrink-0 text-accent" />}
        <span className="min-w-0 flex-1 truncate font-medium">
          {paused
            ? t('queue.paused', { count: items.length })
            : items.length === 1
              ? t('queue.nextUp')
              : t('queue.title', { count: items.length })}
        </span>
        {items.length > 1 && (
          <button
            type="button"
            onClick={onClear}
            data-testid="clear-queue"
            className="shrink-0 font-medium text-muted transition-colors hover:text-fg"
          >
            {t('queue.clear')}
          </button>
        )}
      </div>
      <ul className="max-h-36 divide-y divide-line overflow-y-auto">
        {items.map((item, index) => {
          const steerable = canSteer && canSteerItem(item);
          const hasBadges = Boolean(
            item.pageContext || item.tabContexts.length > 0 || item.selection || item.images.length > 0 || item.command || item.skills.length > 0,
          );
          return (
            <li key={item.id} className="flex items-center gap-1.5 px-3 py-2 text-xs" data-testid="queued-item">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="line-clamp-2 break-words text-fg">{item.text.trim() || t('composer.defaultPrompt')}</p>
                {hasBadges && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted">
                    {item.pageContext && (
                      <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-px">
                        <FileText className="h-2.5 w-2.5 text-accent" />
                        {t('mentions.page')}
                      </span>
                    )}
                    {item.tabContexts.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-px">
                        <Globe className="h-2.5 w-2.5 text-accent" />
                        {item.tabContexts.length}
                      </span>
                    )}
                    {item.selection && (
                      <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-px">
                        <TextQuote className="h-2.5 w-2.5 text-accent" />
                        {t('mentions.selection')}
                      </span>
                    )}
                    {item.images.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-px">
                        <ImageIcon className="h-2.5 w-2.5 text-accent" />
                        {item.images.length}
                      </span>
                    )}
                    {item.command && <span className="rounded bg-subtle px-1.5 py-px font-medium text-accent">/{item.command.name}</span>}
                    {item.skills.map((skill) => (
                      <span key={skill.name} className="rounded bg-subtle px-1.5 py-px font-medium text-accent">
                        /{skill.label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {steerable && (
                  <button
                    type="button"
                    onClick={() => onSteer(item)}
                    aria-label={t('queue.steer')}
                    title={t('queue.steerHint')}
                    data-testid="steer-queued"
                    className="flex h-6 items-center gap-1 rounded-md bg-accent-soft px-2 text-[11px] font-medium text-accent transition-colors hover:bg-accent-soft-strong"
                  >
                    <CornerDownRight className="h-3 w-3 shrink-0" />
                    {t('queue.steer')}
                  </button>
                )}
                {!steerable && canSendNow && index === 0 && (
                  <button
                    type="button"
                    onClick={() => onSendNow(item)}
                    aria-label={t('queue.sendNow')}
                    title={t('queue.sendNow')}
                    data-testid="send-queued"
                    className="flex h-6 items-center gap-1 rounded-md bg-accent-soft px-2 text-[11px] font-medium text-accent transition-colors hover:bg-accent-soft-strong"
                  >
                    <ArrowUp className="h-3 w-3 shrink-0" strokeWidth={2.5} />
                    {t('queue.sendNow')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onEdit(item)}
                  aria-label={t('common.edit')}
                  title={t('common.edit')}
                  data-testid="edit-queued"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(item.id)}
                  aria-label={t('queue.remove')}
                  title={t('queue.remove')}
                  data-testid="remove-queued"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
