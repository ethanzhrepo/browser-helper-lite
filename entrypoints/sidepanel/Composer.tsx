import {
  ArrowUp,
  BookOpenText,
  Brain,
  Check,
  ChevronDown,
  FileText,
  Gauge,
  Globe,
  Hand,
  ImagePlus,
  ListPlus,
  Loader2,
  Mic,
  Plus,
  ScanSearch,
  Sparkles,
  Square,
  TextQuote,
  X,
  Zap,
  ZapOff,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { extractFiles, extractPastedImages, MAX_MESSAGE_IMAGES } from '../../src/browser/image';
import type { ActiveTab } from '../../src/browser/page-context';
import { matchCommands, type SlashCommand } from '../../src/chat/commands';
import type { AgentMode, ContextKind, ContextSnapshot, MessageImage, ReasoningEffort, SavedCommand } from '../../src/shared/types';
import type { Skill } from '../../src/skills/skills';
import { skillTitle } from '../../src/skills/titles';
import { faviconUrl } from '../../src/ui/favicon';
import type { PageAccess } from '../../src/ui/useActiveTab';
import type { VoiceState } from '../../src/voice/useVoiceInput';

type MenuItem =
  | { kind: 'command'; command: SlashCommand }
  | { kind: 'saved'; saved: SavedCommand }
  | { kind: 'skill'; skill: Skill }
  | { kind: 'mention'; target: ContextKind }
  | { kind: 'tab'; tab: ActiveTab };

const MAX_TAB_MENTIONS = 6;

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

const MENTION_TARGETS: ContextKind[] = ['page', 'selection'];
const MAX_TEXTAREA_HEIGHT = 200;

const preview = (text: string, length = 40) => (text.length > length ? `${text.slice(0, length).trimEnd()}…` : text);

const MODES: { id: AgentMode; icon: LucideIcon }[] = [
  { id: 'query', icon: BookOpenText },
  { id: 'auto', icon: Sparkles },
  { id: 'manual', icon: Hand },
];

const EFFORTS: { id: ReasoningEffort; icon: LucideIcon }[] = [
  { id: 'auto', icon: Gauge },
  { id: 'off', icon: ZapOff },
  { id: 'low', icon: Zap },
  { id: 'medium', icon: Brain },
  { id: 'high', icon: Sparkles },
];

export function Composer(props: {
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  effort: ReasoningEffort;
  onEffortChange: (effort: ReasoningEffort) => void;
  /** Replaces the default placeholder, e.g. while the agent asks a question. */
  placeholder?: string;
  /** The message box takes the cursor when the panel opens and whenever this changes. */
  focusKey?: number;
  text: string;
  onTextChange: (text: string) => void;
  tab?: ActiveTab;
  access: PageAccess;
  includePage: boolean;
  onTogglePage: () => void;
  selection?: ContextSnapshot;
  onRemoveSelection: () => void;
  onCommand: (command: SlashCommand) => void;
  /** Requests saved from finished tasks, offered after a slash. */
  savedCommands: SavedCommand[];
  onSavedCommand: (command: SavedCommand) => void;
  /** The saved command the request was started from. */
  command?: SavedCommand;
  onRemoveCommand: () => void;
  /** Skills the user installed, offered after a slash. */
  skills: Skill[];
  onSkill: (skill: Skill) => void;
  /** Skills that go with the request in the box. */
  picked: { name: string; label: string }[];
  onRemovePicked: (name: string) => void;
  onMention: (target: ContextKind) => void;
  /** Other tabs of the window, offered after @. */
  otherTabs: ActiveTab[];
  onMentionTab: (tab: ActiveTab) => void;
  /** Pages of other tabs attached with @. */
  tabContexts: ContextSnapshot[];
  onRemoveTabContext: (url: string) => void;
  /** Parts of the page marked or pictures uploaded/pasted to ask about. */
  images: MessageImage[];
  /** Whether the current model (or configured vision slot) can read images. */
  canAttachImages: boolean;
  onAddImages: (files: File[]) => void;
  onImagesUnsupported: () => void;
  onImageLimit: () => void;
  onPickRegion: () => void;
  onRemoveImage: (index: number) => void;
  onSend: () => void;
  /** Sends plain text directly into a running multi-step turn (explicit Cmd/Ctrl+Enter shortcut). */
  onSteer?: () => void;
  onStop: () => void;
  /** A reply is in progress: the send button becomes a stop button. */
  busy: boolean;
  /** A turn is in progress, and what is typed will be queued to send next. */
  canQueue?: boolean;
  /** A multi-step turn is actively running and accepts an explicit steer shortcut. */
  canSteer?: boolean;
  disabled: boolean;
  voice: { state: VoiceState; level: number; toggle: () => void };
}) {
  const { t } = useTranslation();
  const { text, onTextChange, busy, disabled } = props;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [caret, setCaret] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string>();

  useEffect(() => {
    textareaRef.current?.focus();
  }, [props.focusKey, disabled]);

  // Grow with the content up to a limit.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [text]);

  const beforeCaret = text.slice(0, caret);
  const commandQuery = /^\/(\S*)$/.exec(text)?.[1];
  const mentionQuery = /(?:^|\s)@(\S*)$/.exec(beforeCaret)?.[1];
  const commandLabel = (command: SlashCommand) => t(`commands.${command.id}.label`);
  const mentionLabel = (target: ContextKind) => t(`mentions.${target}`);

  let items: MenuItem[] = [];
  if (dismissedFor !== text) {
    if (commandQuery !== undefined) {
      const q = commandQuery.toLowerCase();
      items = [
        ...matchCommands(commandQuery, commandLabel).map((command): MenuItem => ({ kind: 'command', command })),
        ...props.savedCommands.filter((saved) => saved.name.toLowerCase().includes(q)).map((saved): MenuItem => ({ kind: 'saved', saved })),
        ...props.skills.filter((skill) => skill.name.includes(q) || skillTitle(t, skill).label.toLowerCase().includes(q)).map((skill): MenuItem => ({ kind: 'skill', skill })),
      ];
    } else if (mentionQuery !== undefined) {
      const q = mentionQuery.toLowerCase();
      items = [
        ...MENTION_TARGETS.filter((target) => !q || target.startsWith(q) || mentionLabel(target).toLowerCase().includes(q)).map(
          (target): MenuItem => ({ kind: 'mention', target }),
        ),
        ...props.otherTabs
          .filter((tab) => tab.id !== props.tab?.id && (!q || `${tab.title} ${tab.url}`.toLowerCase().includes(q)))
          .slice(0, MAX_TAB_MENTIONS)
          .map((tab): MenuItem => ({ kind: 'tab', tab })),
      ];
    }
  }
  const menuOpen = items.length > 0;

  useEffect(() => setActiveIndex(0), [commandQuery, mentionQuery]);
  // The menu scrolls when it is longer than the panel allows: keep the highlighted entry in view as the arrow keys move it.
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    menuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, menuOpen]);

  const select = (item: MenuItem) => {
    if (item.kind === 'command') {
      props.onCommand(item.command);
    } else if (item.kind === 'saved') {
      props.onSavedCommand(item.saved);
    } else if (item.kind === 'skill') {
      // The skill goes on a chip; what to do with it is typed next.
      props.onSkill(item.skill);
      onTextChange('');
    } else {
      const remaining = beforeCaret.replace(/@\S*$/, '') + text.slice(caret);
      onTextChange(remaining);
      if (item.kind === 'mention') props.onMention(item.target);
      else props.onMentionTab(item.tab);
    }
    textareaRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Never act while an IME (e.g. Chinese input) is composing.
    if (event.nativeEvent.isComposing) return;
    if (menuOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => (index + step + items.length) % items.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const item = items[activeIndex] ?? items[0];
        if (item) select(item);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedFor(text);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if ((event.metaKey || event.ctrlKey) && canSteerNow && props.onSteer) props.onSteer();
      else if (canSend) props.onSend();
    }
  };

  const imagesBlocked = props.images.length > 0 && !props.canAttachImages;
  const atImageLimit = props.images.length >= MAX_MESSAGE_IMAGES;
  const hasAttachments = Boolean(
    props.selection || props.includePage || props.tabContexts.length > 0 || props.images.length > 0 || props.command || props.picked.length > 0,
  );
  const hasContent = Boolean(text.trim() || props.selection || props.includePage || props.tabContexts.length > 0 || props.images.length > 0);
  const queueing = busy && Boolean(props.canQueue);
  const canSend = queueing
    ? !disabled && !imagesBlocked && hasContent
    : !disabled && !busy && !imagesBlocked && hasContent;
  const canSteerNow = busy && Boolean(props.canSteer) && !disabled && Boolean(text.trim()) && !hasAttachments;
  const listening = props.voice.state === 'listening';

  const hasDraggedFiles = (data: DataTransfer | null | undefined) => Boolean(data && Array.from(data.types).includes('Files'));

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    const files = extractPastedImages(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    if (!props.canAttachImages) {
      props.onImagesUnsupported();
      return;
    }
    props.onAddImages(files);
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDraggingFiles(true);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingFiles) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0 || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
      dragDepth.current = 0;
      setDraggingFiles(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepth.current = 0;
    setDraggingFiles(false);
    if (disabled) return;
    const files = extractFiles(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    if (!props.canAttachImages) {
      props.onImagesUnsupported();
      return;
    }
    props.onAddImages(files);
  };

  const uploadLabel = !props.canAttachImages
    ? t('composer.imagesUnsupported')
    : atImageLimit
      ? t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES })
      : t('composer.addImages', { max: MAX_MESSAGE_IMAGES });
  const regionLabel = !props.canAttachImages
    ? t('composer.imagesUnsupported')
    : atImageLimit
      ? t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES })
      : t('composer.pickRegion');

  return (
    <div className="relative mx-auto w-full max-w-3xl">
      {menuOpen && (
        <div
          ref={menuRef}
          role="listbox"
          data-testid="composer-menu"
          className="absolute bottom-full left-0 right-0 z-10 mb-2 max-h-[min(26rem,55vh)] animate-fade-in overflow-y-auto overscroll-contain rounded-xl border border-line bg-surface p-1 shadow-float"
        >
          {items.map((item, index) => (
            <Fragment key={item.kind === 'command' ? item.command.id : item.kind === 'saved' ? `saved-${item.saved.id}` : item.kind === 'skill' ? `skill-${item.skill.name}` : item.kind === 'mention' ? item.target : `tab-${item.tab.id}`}>
              {item.kind === 'tab' && items[index - 1]?.kind !== 'tab' && (
                <p className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-faint">{t('mentions.otherTabs')}</p>
              )}
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => select(item)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm ${index === activeIndex ? 'bg-hover' : ''}`}
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
                  {item.kind === 'command' || item.kind === 'saved' || item.kind === 'skill' ? (
                    <span className="font-mono text-xs font-semibold">/</span>
                  ) : item.kind === 'tab' ? (
                    <img src={faviconUrl(item.tab.url)} alt="" className="h-3.5 w-3.5 rounded-sm" />
                  ) : item.target === 'page' ? (
                    <FileText className="h-3.5 w-3.5" />
                  ) : (
                    <TextQuote className="h-3.5 w-3.5" />
                  )}
                </span>
                {item.kind === 'command' ? (
                  <span className="min-w-0">
                    <span className="block font-medium">{commandLabel(item.command)}</span>
                    <span className="block truncate text-xs text-muted">{t(`commands.${item.command.id}.description`)}</span>
                  </span>
                ) : item.kind === 'skill' ? (
                  <span className="min-w-0" data-testid="skill-option">
                    <span className="block font-medium">
                      {skillTitle(t, item.skill).label}
                      {skillTitle(t, item.skill).titled && <span className="ml-1.5 font-mono text-xs font-normal text-faint">{item.skill.name}</span>}
                    </span>
                    <span className="block truncate text-xs text-muted">{skillTitle(t, item.skill).description}</span>
                  </span>
                ) : item.kind === 'saved' ? (
                  <span className="min-w-0" data-testid="saved-command">
                    <span className="block font-medium">{item.saved.name}</span>
                    <span className="block truncate text-xs text-muted">{item.saved.prompt}</span>
                  </span>
                ) : item.kind === 'tab' ? (
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{item.tab.title || item.tab.url}</span>
                    <span className="block truncate text-xs text-muted">{hostOf(item.tab.url)}</span>
                  </span>
                ) : (
                  <span className="font-medium">{mentionLabel(item.target)}</span>
                )}
              </button>
            </Fragment>
          ))}
        </div>
      )}

      {/* 1px frame: neutral, brand gradient while a reply is in progress. */}
      <div
        className={`rounded-2xl p-px shadow-card transition-colors ${busy ? 'brand-border' : 'bg-line focus-within:bg-accent/45'}`}
        data-mode={props.mode}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="relative rounded-[15px] bg-surface">
          {draggingFiles && (
            <div
              data-testid="image-drop-overlay"
              className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-[15px] border-2 border-dashed px-4 text-center text-xs font-medium backdrop-blur-[2px] ${
                props.canAttachImages ? 'border-accent bg-surface/90 text-accent' : 'border-warning bg-surface/90 text-warning'
              }`}
            >
              <ImagePlus className="h-4 w-4 shrink-0" />
              <span>{props.canAttachImages ? t('composer.dropImages') : t('composer.imagesUnsupportedShort')}</span>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            data-testid="image-input"
            className="hidden"
            onChange={(event) => {
              const files = event.currentTarget.files ? Array.from(event.currentTarget.files) : [];
              event.currentTarget.value = '';
              if (files.length > 0) props.onAddImages(files);
            }}
          />
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            <PageChip tab={props.tab} access={props.access} included={props.includePage} onToggle={props.onTogglePage} />
            {props.tabContexts.map((context) => (
              <span
                key={context.url}
                data-testid="tab-context-chip"
                className="flex max-w-full animate-fade-in items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft py-1 pl-2.5 pr-1.5 text-xs text-accent"
              >
                <Globe className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{preview(context.title || context.url)}</span>
                <button
                  type="button"
                  aria-label={t('composer.removeAttachment')}
                  onClick={() => props.onRemoveTabContext(context.url)}
                  className="rounded-full p-0.5 hover:bg-accent-soft-strong"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {props.command && (
              <span data-testid="command-chip" className="flex max-w-full animate-fade-in items-center gap-1 rounded-full border border-accent/25 bg-accent-soft py-1 pl-2.5 pr-1.5 text-xs text-accent">
                <span className="truncate font-medium">/{props.command.name}</span>
                <button type="button" aria-label={t('composer.removeCommand')} onClick={props.onRemoveCommand} className="rounded-full p-0.5 hover:bg-accent-soft-strong">
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
            {props.picked.map((skill) => (
              <span key={skill.name} data-testid="skill-chip" className="flex max-w-full animate-fade-in items-center gap-1 rounded-full border border-accent/25 bg-accent-soft py-1 pl-2.5 pr-1.5 text-xs text-accent">
                <span className="truncate font-medium">/{skill.label}</span>
                <button type="button" aria-label={t('composer.removeSkill')} onClick={() => props.onRemovePicked(skill.name)} className="rounded-full p-0.5 hover:bg-accent-soft-strong">
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {props.images.map((image, index) => (
              <span key={`${index}-${image.data.length}`} data-testid="image-chip" className="relative animate-fade-in">
                <img
                  src={`data:image/jpeg;base64,${image.data}`}
                  alt={image.url ? t('composer.imageAlt', { site: hostOf(image.url) }) : (image.title ?? t('message.image'))}
                  title={image.title ?? (image.url ? hostOf(image.url) : undefined)}
                  className="h-12 max-w-32 rounded-lg border border-accent/25 object-cover"
                />
                <button
                  type="button"
                  aria-label={t('composer.removeImage')}
                  onClick={() => props.onRemoveImage(index)}
                  className="absolute -right-1.5 -top-1.5 rounded-full border border-line bg-surface p-0.5 text-muted shadow-soft hover:text-fg"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {props.images.length >= 2 && (
              <span data-testid="image-count" className="self-end pb-0.5 text-[11px] tabular-nums text-faint">
                {props.images.length}/{MAX_MESSAGE_IMAGES}
              </span>
            )}
            {props.selection && (
              <span className="flex max-w-full animate-fade-in items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft py-1 pl-2.5 pr-1.5 text-xs text-accent">
                <TextQuote className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">“{preview(props.selection.content)}”</span>
                <button
                  type="button"
                  aria-label={t('composer.removeSelection')}
                  onClick={props.onRemoveSelection}
                  className="rounded-full p-0.5 hover:bg-accent-soft-strong"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
          <textarea
            ref={textareaRef}
            data-testid="composer-input"
            rows={1}
            value={text}
            disabled={disabled}
            placeholder={
              disabled
                ? t('composer.placeholderNoModel')
                : listening
                  ? t('voice.listening')
                  : queueing
                    ? t('composer.placeholderQueue')
                    : (props.placeholder ?? t('composer.placeholder'))
            }
            onChange={(e) => {
              onTextChange(e.target.value);
              setCaret(e.target.selectionStart);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            className="block min-h-[44px] w-full resize-none bg-transparent px-3.5 py-2.5 text-sm leading-relaxed text-fg outline-none placeholder:text-faint"
          />
          <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <ModePicker mode={props.mode} onChange={props.onModeChange} />
              <EffortPicker effort={props.effort} onChange={props.onEffortChange} />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="upload-image"
                data-supported={props.canAttachImages ? 'true' : 'false'}
                onClick={() => {
                  if (!props.canAttachImages) return props.onImagesUnsupported();
                  if (atImageLimit) return props.onImageLimit();
                  fileInputRef.current?.click();
                }}
                disabled={disabled}
                aria-label={uploadLabel}
                title={uploadLabel}
                className={`flex h-8 w-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-45 ${
                  !props.canAttachImages || atImageLimit ? 'opacity-45' : ''
                }`}
              >
                <ImagePlus className="h-4 w-4" />
              </button>
              <button
                type="button"
                data-testid="pick-region"
                data-supported={props.canAttachImages ? 'true' : 'false'}
                onClick={() => {
                  if (!props.canAttachImages) return props.onImagesUnsupported();
                  if (atImageLimit) return props.onImageLimit();
                  props.onPickRegion();
                }}
                disabled={disabled || !props.tab || props.access === 'none' || props.access === 'restricted'}
                aria-label={regionLabel}
                title={regionLabel}
                className={`flex h-8 w-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-45 ${
                  !props.canAttachImages || atImageLimit ? 'opacity-45' : ''
                }`}
              >
                <ScanSearch className="h-4 w-4" />
              </button>
              <MicButton {...props.voice} disabled={disabled} />
              {queueing && canSend && (
                <button
                  type="button"
                  data-testid="queue-button"
                  onClick={props.onSend}
                  aria-label={t('composer.queue')}
                  title={t('composer.queue')}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-white shadow-soft transition-all brand-gradient hover:brightness-110"
                >
                  <ListPlus className="h-4 w-4" strokeWidth={2.25} />
                </button>
              )}
              {busy ? (
                <button
                  type="button"
                  data-testid="stop-button"
                  onClick={props.onStop}
                  aria-label={t('composer.stop')}
                  title={t('composer.stop')}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-fg text-surface transition-opacity hover:opacity-85"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="send-button"
                  onClick={props.onSend}
                  disabled={!canSend}
                  aria-label={t('composer.send')}
                  title={t('composer.send')}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-white shadow-soft transition-all brand-gradient hover:brightness-110 disabled:bg-none disabled:bg-subtle disabled:text-faint disabled:shadow-none"
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Query / Auto / Manual (M1.5 B6), remembered globally. */
function ModePicker({ mode, onChange }: { mode: AgentMode; onChange: (mode: AgentMode) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = MODES.find((m) => m.id === mode) ?? MODES[1]!;
  const Icon = current.icon;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="mode-picker"
        data-mode={mode}
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t(`composer.modes.${mode}Hint`)}
        className="flex h-7 items-center gap-1.5 rounded-lg bg-subtle px-2.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
      >
        <Icon className="h-3.5 w-3.5 text-accent" />
        {t(`composer.modes.${mode}`)}
        <ChevronDown className={`h-3 w-3 text-faint transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-20 mb-2 w-72 max-w-[calc(100vw-2rem)] animate-fade-in overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-float"
        >
          {MODES.map(({ id, icon: ModeIcon }) => {
            const checked = id === mode;
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`mode-option-${id}`}
                onClick={() => {
                  onChange(id);
                  setOpen(false);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left ${checked ? 'bg-accent-soft' : 'hover:bg-hover'}`}
              >
                <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${checked ? 'bg-accent text-on-accent' : 'bg-subtle text-muted'}`}>
                  <ModeIcon className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{t(`composer.modes.${id}`)}</span>
                  <span className="block text-xs leading-relaxed text-muted">{t(`composer.modes.${id}Hint`)}</span>
                </span>
                {checked && <Check className="mt-1 h-4 w-4 shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Auto / Off / Low / Medium / High thinking effort, remembered globally and effective mid-task. */
function EffortPicker({ effort, onChange }: { effort: ReasoningEffort; onChange: (effort: ReasoningEffort) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = EFFORTS.find((e) => e.id === effort) ?? EFFORTS[0]!;
  const Icon = current.icon;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="effort-picker"
        data-effort={effort}
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${t('composer.effort')}: ${t(`composer.efforts.${effort}`)}`}
        title={`${t('composer.effort')} · ${t(`composer.efforts.${effort}Hint`)}`}
        className="flex h-7 items-center gap-1 rounded-lg bg-subtle px-2 text-xs font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
      >
        <Icon className="h-3.5 w-3.5 text-accent" />
        <span className="truncate">{t(`composer.efforts.${effort}`)}</span>
        <ChevronDown className={`h-3 w-3 text-faint transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-20 mb-2 w-72 max-w-[calc(100vw-2rem)] animate-fade-in overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-float"
        >
          {EFFORTS.map(({ id, icon: EffortIcon }) => {
            const checked = id === effort;
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`effort-option-${id}`}
                onClick={() => {
                  onChange(id);
                  setOpen(false);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left ${checked ? 'bg-accent-soft' : 'hover:bg-hover'}`}
              >
                <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${checked ? 'bg-accent text-on-accent' : 'bg-subtle text-muted'}`}>
                  <EffortIcon className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{t(`composer.efforts.${id}`)}</span>
                  <span className="block text-xs leading-relaxed text-muted">{t(`composer.efforts.${id}Hint`)}</span>
                </span>
                {checked && <Check className="mt-1 h-4 w-4 shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MicButton({ state, level, toggle, disabled }: { state: VoiceState; level: number; toggle: () => void; disabled: boolean }) {
  const { t } = useTranslation();
  const listening = state === 'listening';
  const label = listening ? t('voice.stop') : state === 'transcribing' ? t('voice.transcribing') : t('voice.start');
  return (
    <button
      type="button"
      data-testid="mic-button"
      data-state={state}
      onClick={toggle}
      disabled={disabled || state === 'transcribing'}
      aria-label={label}
      title={label}
      aria-pressed={listening}
      className={`relative flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:opacity-45 ${
        listening ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-hover hover:text-fg'
      }`}
    >
      {listening && (
        <span
          className="absolute inset-0 rounded-full border-2 border-accent/50 transition-transform duration-100"
          style={{ transform: `scale(${1 + level * 0.45})` }}
          aria-hidden
        />
      )}
      {state === 'transcribing' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
    </button>
  );
}

function PageChip({ tab, access, included, onToggle }: {
  tab?: ActiveTab;
  access: PageAccess;
  included: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  if (!tab || access === 'none' || access === 'restricted') {
    return (
      <span className="flex items-center gap-1.5 rounded-full px-1 py-1 text-xs text-faint">
        <FileText className="h-3.5 w-3.5" />
        {t('context.unavailable')}
      </span>
    );
  }
  const title = tab.title || tab.url;
  return (
    <button
      type="button"
      data-testid="page-chip"
      aria-pressed={included}
      onClick={onToggle}
      title={access === 'missing' ? t('context.needsAccess') : t('context.includeHint')}
      className={`flex max-w-full items-center gap-1.5 rounded-full border py-1 pl-2 pr-2.5 text-xs transition-colors ${
        included
          ? 'border-accent/25 bg-accent-soft text-accent'
          : 'border-line bg-surface text-muted hover:border-line-strong hover:text-fg'
      }`}
    >
      <img src={faviconUrl(tab.url)} alt="" className="h-3.5 w-3.5 shrink-0 rounded-sm" />
      <span className="truncate">{title}</span>
      {included ? <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} /> : <Plus className="h-3.5 w-3.5 shrink-0" />}
    </button>
  );
}
