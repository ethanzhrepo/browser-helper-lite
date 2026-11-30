import { AlertTriangle, ArrowDown, ArrowUp, Brain, Check, ChevronRight, Copy, FileText, Pencil, RotateCcw, Settings2, Square, TextQuote, Volume2, VolumeX, X } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ACTIVE_STATUSES, type AgentClientMessage, type AgentTask } from '../../src/agent/types';
import type { ContextSnapshot, ErrorInfo, MessageImage, MessageRecord, Usage } from '../../src/shared/types';
import { Button, IconButton } from '../../src/ui/Button';
import { errorSummary, isSettingsError } from '../../src/ui/errors';
import { Markdown, PicturesContext, usePictures } from '../../src/ui/Markdown';
import { openOptions } from '../../src/ui/navigation';
import { AgentRunView } from './AgentRunView';

/** After which message each turn's view goes: its anchor, or a later answer to one of its questions. */
function turnPositions(messages: MessageRecord[], tasks: AgentTask[]): Map<string, AgentTask[]> {
  const ids = new Set(messages.map((m) => m.id));
  const positions = new Map<string, AgentTask[]>();
  for (const task of tasks) {
    let after = task.anchorMessageId && ids.has(task.anchorMessageId) ? task.anchorMessageId : undefined;
    for (const message of messages) {
      if (message.role === 'user' && message.taskId === task.id && (!after || message.id > after)) after = message.id;
    }
    if (after) positions.set(after, [...(positions.get(after) ?? []), task].sort((a, b) => a.createdAt - b.createdAt));
  }
  return positions;
}

export function MessageList({ messages, tasks, pendingTaskId, canChange, speech, onRetry, onRegenerate, onEdit, onAgentSend }: {
  messages: MessageRecord[];
  /** Reading replies aloud: the id of the one being read, and a switch for each. */
  speech?: { speaking?: string; toggle: (message: MessageRecord) => void };
  tasks: Record<string, AgentTask>;
  /** A request was sent and its turn has not reported back yet. */
  pendingTaskId?: string;
  /** A model is set and nothing is running: replies can be redone and requests edited. */
  canChange: boolean;
  /** Another reply after one that failed or was stopped. */
  onRetry: () => void;
  /** Replaces the last reply with a new one. */
  onRegenerate: () => void;
  /** Sends a request again with new text; it and everything after it is replaced. */
  onEdit: (message: MessageRecord, text: string) => void;
  onAgentSend: (message: AgentClientMessage) => void;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [away, setAway] = useState(false);

  // Follow new content unless the user has scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, tasks, pendingTaskId]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 240);
  };

  const toLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const conversationId = messages[0]?.conversationId;
  const pictures = usePictures(conversationId);
  const conversationTasks = Object.values(tasks).filter((task) => task.conversationId === conversationId);
  const active = conversationTasks.some((task) => ACTIVE_STATUSES.includes(task.status));
  const last = messages.at(-1);
  const idle = canChange && !active && !pendingTaskId;
  const positions = turnPositions(messages, conversationTasks);
  const replied = new Set(messages.filter((m) => m.role === 'assistant' && m.taskId).map((m) => m.taskId));

  return (
    <PicturesContext.Provider value={pictures}>
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-3.5 pb-2 pt-5" data-testid="message-list">
        <div className="mx-auto flex max-w-3xl flex-col gap-6">
          {messages.map((message) => (
            <Fragment key={message.id}>
              {message.role === 'user' ? (
                <UserMessage message={message} onEdit={idle ? (text) => onEdit(message, text) : undefined} />
              ) : (
                <AssistantMessage
                  content={message.content}
                  reasoning={message.reasoning}
                  modelId={message.model?.modelId}
                  usage={message.usage}
                  aborted={message.status === 'aborted'}
                  error={message.status === 'error' ? message.error : undefined}
                  speech={speech && { speaking: speech.speaking === message.id, toggle: () => speech.toggle(message) }}
                  // A reply that failed or was stopped stays and gets another try; a finished one is replaced.
                  redo={idle && message.id === last?.id ? (message.status === 'done' ? { kind: 'regenerate', run: onRegenerate } : { kind: 'retry', run: onRetry }) : undefined}
                />
              )}
              {positions.get(message.id)?.map((task) => (
                <TurnView
                  key={task.id}
                  task={task}
                  replied={replied.has(task.id)}
                  request={(messages.find((m) => m.role === 'user' && m.taskId === task.id) ?? messages.find((m) => m.id === task.anchorMessageId && m.role === 'user'))?.content}
                  onSend={onAgentSend}
                />
              ))}
            </Fragment>
          ))}
          {pendingTaskId && !tasks[pendingTaskId] && <AssistantMessage content="" streaming />}
        </div>
      </div>
      {away && (
        <button
          type="button"
          onClick={toLatest}
          aria-label={t('message.toLatest')}
          title={t('message.toLatest')}
          data-testid="to-latest"
          className="absolute bottom-2 left-1/2 flex h-8 w-8 -translate-x-1/2 animate-fade-in items-center justify-center rounded-full border border-line bg-surface text-muted shadow-card transition-colors hover:text-fg"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}
    </div>
    </PicturesContext.Provider>
  );
}

/** A turn in progress: its tool steps, then the reply as it streams in. */
function TurnView({ task, replied, request, onSend }: { task: AgentTask; replied: boolean; request?: string; onSend: (message: AgentClientMessage) => void }) {
  const active = ACTIVE_STATUSES.includes(task.status);
  const hasActions = task.steps.some((step) => step.actions.length > 0);
  // What the assistant has reported so far, then what it is writing now.
  const content = [...(task.sections ?? []), task.draft].filter(Boolean).join('\n\n');
  return (
    <>
      {hasActions && <AgentRunView task={task} request={request} onSend={onSend} />}
      {!replied && (content || (active && task.thinking) || (!active && task.status === 'failed' && task.error) || (active && !task.waiting)) && (
        // A finished turn without a stored reply was cut off (e.g. the extension restarted).
        <AssistantMessage
          content={content}
          reasoning={active ? task.thinking : undefined}
          modelId={task.model.modelId}
          streaming={active}
          aborted={!active && task.status !== 'done' && task.status !== 'failed'}
          error={!active && task.status === 'failed' ? task.error : undefined}
        />
      )}
    </>
  );
}

function ContextChip({ context }: { context: ContextSnapshot }) {
  const { t } = useTranslation();
  const Icon = context.kind === 'page' ? FileText : TextQuote;
  const label = context.kind === 'page' ? context.title || context.url : `“${context.content.slice(0, 60)}”`;
  return (
    <a
      href={context.url}
      target="_blank"
      rel="noreferrer"
      title={context.url}
      className="flex max-w-[85%] items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-xs text-muted shadow-soft transition-colors hover:border-line-strong hover:text-fg"
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
      <span className="truncate">{label}</span>
      {context.truncated && <span className="shrink-0 text-faint">· {t('message.truncated')}</span>}
    </a>
  );
}

function UserMessage({ message, onEdit }: { message: MessageRecord; onEdit?: (text: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string>();
  const [preview, setPreview] = useState<MessageImage>();
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!preview) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setPreview(undefined);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [preview]);

  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!el || draft === undefined) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft]);

  const submit = () => {
    const text = (draft ?? '').trim();
    if (!text || !onEdit) return;
    setDraft(undefined);
    onEdit(text);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setDraft(undefined);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className="group flex animate-fade-in flex-col items-end gap-1.5" data-testid="user-message">
      {message.contexts?.map((context) => <ContextChip key={`${context.kind}-${context.capturedAt}`} context={context} />)}
      {message.images && message.images.length > 0 && (
        <div
          className={
            message.images.length === 1
              ? 'flex max-w-[88%] justify-end'
              : 'flex max-w-[88%] flex-wrap justify-end gap-1.5'
          }
        >
          {message.images.map((image, index) => (
            // Our own screenshot or uploaded picture, as a data URL: nothing is loaded from the network.
            <button
              key={index}
              type="button"
              onClick={() => setPreview(image)}
              aria-label={image.title ?? t('message.image')}
              title={image.url ?? image.title}
              className="overflow-hidden rounded-xl border border-line bg-surface shadow-soft transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <img
                src={`data:image/jpeg;base64,${image.data}`}
                alt={image.title ?? ''}
                data-testid="message-image"
                className={message.images!.length === 1 ? 'block max-h-56 max-w-full object-contain' : 'block h-24 w-24 object-cover'}
              />
            </button>
          ))}
        </div>
      )}
      {preview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={preview.title ?? t('message.image')}
          data-testid="image-preview-dialog"
          onClick={() => setPreview(undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
        >
          <button
            type="button"
            aria-label={t('common.dismiss')}
            onClick={() => setPreview(undefined)}
            className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
          >
            <X className="h-4 w-4" />
          </button>
          <img
            src={`data:image/jpeg;base64,${preview.data}`}
            alt={preview.title ?? ''}
            onClick={(event) => event.stopPropagation()}
            className="max-h-full max-w-full rounded-xl object-contain shadow-float"
          />
        </div>
      )}
      {draft === undefined ? (
        <>
          <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent-soft px-3.5 py-2 text-sm leading-relaxed text-fg">
            {message.content}
          </div>
          {onEdit && (
            <IconButton
              label={t('common.edit')}
              onClick={() => setDraft(message.content)}
              data-testid="edit-message"
              className="-mt-1 h-7 w-7 opacity-0 transition-opacity focus:opacity-100 group-hover:opacity-100"
            >
              <Pencil className="h-3.5 w-3.5" />
            </IconButton>
          )}
        </>
      ) : (
        <div className="w-full rounded-2xl border border-accent/40 bg-surface p-2 shadow-soft">
          <textarea
            ref={editorRef}
            autoFocus
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            data-testid="edit-input"
            className="block w-full resize-none bg-transparent px-1.5 py-1 text-sm leading-relaxed text-fg outline-none"
          />
          <div className="mt-1 flex items-center gap-1.5">
            <span className="mr-auto pl-1.5 text-xs text-faint">{t('message.editHint')}</span>
            <Button size="sm" variant="ghost" onClick={() => setDraft(undefined)}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" variant="primary" onClick={submit} disabled={!draft.trim()} data-testid="edit-send">
              <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.5} />
              {t('composer.send')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 1234 → "1.2k": enough to see what a reply cost. */
function compact(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k` : String(count);
}

/** Thinking shows three lines at most and scrolls; while it streams it follows the newest line, unless you scrolled up. */
function ReasoningText({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <div
      ref={box}
      onScroll={(event) => {
        const el = event.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
      }}
      className="mt-2 max-h-[3lh] overflow-y-auto whitespace-pre-wrap leading-relaxed"
      data-testid="reasoning-text"
    >
      {text}
    </div>
  );
}

function AssistantMessage({ content, reasoning, modelId, usage, streaming, aborted, error, redo, speech }: {
  speech?: { speaking: boolean; toggle: () => void };
  content: string;
  reasoning?: string;
  modelId?: string;
  usage?: Usage;
  streaming?: boolean;
  aborted?: boolean;
  error?: ErrorInfo;
  redo?: { kind: 'retry' | 'regenerate'; run: () => void };
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const used = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  const counts = { input: compact(usage?.inputTokens ?? 0), output: compact(usage?.outputTokens ?? 0), cached: compact(usage?.cachedTokens ?? 0) };
  const tokens = used > 0 ? t(usage?.cachedTokens ? 'message.tokensCached' : 'message.tokens', counts) : '';

  return (
    <div className="group flex animate-fade-in flex-col gap-2 text-sm text-fg" data-testid="assistant-message">
      {reasoning && (
        <details className="group/reasoning rounded-xl bg-subtle px-3 py-2 text-xs text-muted" open={streaming && !content}>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium select-none [&::-webkit-details-marker]:hidden">
            <Brain className="h-3.5 w-3.5" />
            {t('message.reasoning')}
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open/reasoning:rotate-90" />
          </summary>
          <ReasoningText text={reasoning} />
        </details>
      )}
      {content && <Markdown text={content} streaming={streaming} />}
      {streaming && !content && !reasoning && (
        <div className="flex gap-1 py-1.5" aria-label={t('message.thinking')}>
          {[0, 1, 2].map((i) => (
            <span key={i} className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent" style={{ animationDelay: `${i * 180}ms` }} />
          ))}
        </div>
      )}
      {error && <ErrorCard error={error} />}
      {aborted && (
        <p className="flex items-center gap-1 text-xs text-faint">
          <Square className="h-3 w-3" />
          {t('message.stopped')}
        </p>
      )}
      {!streaming && (
        <div className="-ml-1.5 flex items-center gap-0.5 text-xs text-faint">
          {content && (
            <IconButton label={copied ? t('message.copied') : t('message.copy')} onClick={() => void copy()} className="h-7 w-7">
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
            </IconButton>
          )}
          {content && speech && (
            <IconButton
              label={speech.speaking ? t('message.stopSpeaking') : t('message.speak')}
              onClick={speech.toggle}
              className={`h-7 w-7 ${speech.speaking ? 'text-accent' : ''}`}
              data-testid="speak"
              aria-pressed={speech.speaking}
            >
              {speech.speaking ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
            </IconButton>
          )}
          {redo && (
            <IconButton label={t(`message.${redo.kind}`)} onClick={redo.run} className="h-7 w-7" data-testid={redo.kind}>
              <RotateCcw className="h-3.5 w-3.5" />
            </IconButton>
          )}
          <span className="ml-1 flex min-w-0 gap-1.5 opacity-0 transition-opacity group-hover:opacity-100">
            {modelId && <span className="truncate">{modelId}</span>}
            {tokens && (
              <span className="shrink-0 tabular-nums" title={t('message.tokensHint')} data-testid="usage">
                {tokens}
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}

function ErrorCard({ error }: { error: ErrorInfo }) {
  const { t } = useTranslation();
  return (
    <div className="rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-3" role="alert">
      <p className="flex items-start gap-2 font-medium text-danger">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        {errorSummary(t, error)}
      </p>
      {error.message && <p className="mt-1.5 break-all pl-6 font-mono text-[11px] leading-relaxed text-muted">{error.message}</p>}
      {isSettingsError(error) && (
        <Button size="sm" className="ml-6 mt-2.5" onClick={() => openOptions('providers')}>
          <Settings2 className="h-3.5 w-3.5" />
          {t('common.openSettings')}
        </Button>
      )}
    </div>
  );
}
