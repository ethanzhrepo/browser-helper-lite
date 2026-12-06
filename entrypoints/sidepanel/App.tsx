import { ArrowUpCircle, Eye, History, Info, Plug, Settings as SettingsIcon, SquarePen, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { browser } from 'wxt/browser';
import { ACTIVE_STATUSES, type AgentTask } from '../../src/agent/types';
import { useAgentTasks } from '../../src/agent/useAgentTasks';
import { capturePage, captureSelection, isProductPage, type ActiveTab } from '../../src/browser/page-context';
import { importImageFiles, MAX_MESSAGE_IMAGES } from '../../src/browser/image';
import { takePanelRequest, watchPanelRequests } from '../../src/browser/panel-requests';
import { captureRegion, pickRegion } from '../../src/browser/region';
import { openPanel, panelTabOf } from '../../src/browser/side-panel';
import { SHOPPING_SKILLS, SLASH_COMMANDS, type SlashCommand } from '../../src/chat/commands';
import {
  canSteerItem,
  canSteerTask,
  clearQueue,
  enqueueMessage,
  MAX_QUEUED_MESSAGES,
  pauseQueue,
  queuedContexts,
  removeQueuedMessage,
  takeQueuedMessage,
  type QueuedMessage,
  type QueueMap,
} from '../../src/chat/queue';
import { useConversation } from '../../src/chat/useConversation';
import { useTabConversation } from '../../src/chat/useTabConversation';
import { isRestrictedUrl, requestHostAccess } from '../../src/permissions/hosts';
import type { AgentMode, ContextKind, ContextSnapshot, ErrorInfo, Locale, MessageImage, MessageRecord, ReasoningEffort, SavedCommand } from '../../src/shared/types';
import { visionModeFor } from '../../src/shared/vision';
import { enabledSkills, type Skill } from '../../src/skills/skills';
import { skillTitle } from '../../src/skills/titles';
import { useInstalledSkills } from '../../src/skills/useInstalledSkills';

/** Skills reached by a slash command of their own (/prices…): the slash menu lists those once. */
const COMMAND_SKILLS = new Set(Object.values(SHOPPING_SKILLS));
import { deriveTitle, newId, renameConversation, truncateConversation } from '../../src/storage/db';
import { DEFAULT_VOICE_SETTINGS, updateSettings } from '../../src/storage/settings';
import { linkTab, unlinkTab } from '../../src/storage/tab-conversations';
import { Button, IconButton } from '../../src/ui/Button';
import { errorSummary } from '../../src/ui/errors';
import { openOptions } from '../../src/ui/navigation';
import { useActiveTab } from '../../src/ui/useActiveTab';
import { useSettings } from '../../src/ui/useSettings';
import { useUpdateNotice } from '../../src/ui/useUpdate';
import { dismissUpdate } from '../../src/updates/check';
import { useWindowTabs } from '../../src/ui/useWindowTabs';
import { useSpeech } from '../../src/voice/speak';
import { speechLanguage, useVoiceInput, type VoiceProblem } from '../../src/voice/useVoiceInput';
import { AgentControls } from './AgentControls';
import { Composer } from './Composer';
import { EmptyState } from './EmptyState';
import { HistoryPanel } from './HistoryPanel';
import { MessageList } from './MessageList';
import { ModelSwitcher } from './ModelSwitcher';
import { OtherTasksBar } from './OtherTasksBar';
import { QueuedMessagesBar } from './QueuedMessagesBar';
import { WatchPanel } from './WatchPanel';

interface Notice {
  text: string;
  kind?: 'noVision';
  action?: { label: string; onClick: () => void };
}

/** A side panel belongs to one tab (§4.7); opened as a page (in tests), the panel follows the active tab. */
const ownTab = panelTabOf(location.href) !== undefined;

export function App() {
  const { t, i18n } = useTranslation();
  const settings = useSettings();
  const { tab, access } = useActiveTab();
  const chatSlot = settings?.slots.chat?.modelId ? settings.slots.chat : undefined;
  const locale = i18n.language as Locale;
  const conversation = useConversation();
  const currentConversationId = conversation.conversation?.id;
  const currentConversationIdRef = useRef(currentConversationId);
  currentConversationIdRef.current = currentConversationId;
  /** Follow-up messages queued per conversation while a turn is running. */
  const [queues, setQueues] = useState<QueueMap>({});
  const queuesRef = useRef(queues);
  queuesRef.current = queues;
  const [pendingTaskId, setPendingTaskId] = useState<string>();
  const agent = useAgentTasks(currentConversationId, {
    onMessagesChanged: async (cid) => {
      if (cid === currentConversationIdRef.current) await conversation.reload();
    },
    onSettled: async (task, { continuedTaskId }) => {
      if (task.status !== 'done') {
        setQueues((previous) => pauseQueue(previous, task.conversationId));
      }
      if (continuedTaskId && task.conversationId === currentConversationIdRef.current) {
        setPendingTaskId(continuedTaskId);
      }
      if (task.conversationId === currentConversationIdRef.current) {
        await conversation.reload();
      }
    },
  });
  const activeTask = Object.values(agent.tasks).find(
    (task) => task.conversationId === currentConversationId && ACTIVE_STATUSES.includes(task.status),
  );
  const question = activeTask?.waiting?.kind === 'question' ? activeTask : undefined;

  const [view, setView] = useState<'chat' | 'history' | 'watches'>('chat');
  const [text, setText] = useState('');
  const [includePage, setIncludePage] = useState(false);
  const [selection, setSelection] = useState<ContextSnapshot>();
  const [notice, setNotice] = useState<Notice>();
  /** Pages of other tabs attached with @. */
  const [tabContexts, setTabContexts] = useState<ContextSnapshot[]>([]);
  /** Parts of the page marked or pictures uploaded/pasted to ask about. */
  const [images, setImages] = useState<MessageImage[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const visionMode = settings ? visionModeFor(settings) : 'none';
  const canAttachImages = Boolean(chatSlot) && visionMode !== 'none';
  const showNotice = (text: string, options?: Omit<Notice, 'text'>) => setNotice({ text, ...options });
  const showNoVisionNotice = () =>
    showNotice(t('composer.imagesUnsupported'), {
      kind: 'noVision',
      action: { label: t('agentSettings.setVisionModel'), onClick: () => openOptions('models') },
    });

  useEffect(() => {
    if (canAttachImages && notice?.kind === 'noVision') setNotice(undefined);
  }, [canAttachImages, notice?.kind]);
  const installedSkills = useInstalledSkills();
  /** Skills chosen for the request in the box, with what to call them on the chip. */
  const [picked, setPicked] = useState<{ name: string; label: string }[]>([]);
  /** The saved command the request in the box was started from. */
  const [command, setCommand] = useState<SavedCommand>();
  const windowTabs = useWindowTabs();
  const update = useUpdateNotice();
  /** Bumped to put the cursor in the message box. */
  const [focusKey, setFocusKey] = useState(0);
  const speech = useSpeech();
  /** The turn whose reply will be read aloud, and whether its request was spoken. */
  const toSpeak = useRef<{ taskId: string; byVoice: boolean } | undefined>(undefined);
  /** Prevents duplicate sends while capturing context or dispatching a request. */
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);

  // The request's turn has reported back.
  useEffect(() => {
    if (pendingTaskId && agent.tasks[pendingTaskId]) setPendingTaskId(undefined);
  }, [agent.tasks, pendingTaskId]);

  // One chat per tab: the panel shows its tab's conversation.
  const currentTab = useRef(tab);
  currentTab.current = tab;
  const tabConversation = useTabConversation({
    tabId: tab?.id,
    currentId: conversation.conversation?.id,
    busy: Boolean(activeTask) || Boolean(pendingTaskId) || agent.settling,
    open: async (id) => {
      setPendingTaskId(undefined);
      await conversation.open(id);
    },
    reset: () => {
      setPendingTaskId(undefined);
      conversation.reset();
    },
  });

  // Another tab's panel may have continued this conversation while this one was hidden.
  const reload = conversation.reload;
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reload]);

  // What you typed stays with its tab (for the panel opened as a page, which follows tabs).
  const drafts = useRef(new Map<number, string>());
  const draftTab = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (tab?.id === draftTab.current) return;
    if (draftTab.current !== undefined) drafts.current.set(draftTab.current, text);
    draftTab.current = tab?.id;
    setText(tab ? (drafts.current.get(tab.id) ?? '') : '');
    setSelection(undefined);
    setTabContexts([]);
    setImages([]);
    setCommand(undefined);
    setPicked([]);
  }, [tab?.id]);

  // On a product page, what people ask when shopping is offered first.
  const [product, setProduct] = useState(false);
  useEffect(() => {
    setProduct(false);
    if (tab?.id === undefined || access !== 'granted') return;
    let stale = false;
    void isProductPage(tab.id).then((found) => !stale && setProduct(found));
    return () => {
      stale = true;
    };
  }, [tab?.id, tab?.url, access]);

  // A page toggle only applies to the tab it was turned on for.
  useEffect(() => setIncludePage(false), [tab?.id, tab?.url]);

  /**
   * Resolves true when the active page may be read. When access is missing it
   * asks Chrome right away, so it must be called synchronously from a click or
   * key handler (before any await).
   */
  const ensureAccess = (): Promise<boolean> => {
    if (!tab || access === 'none' || access === 'restricted') return Promise.resolve(false);
    if (access === 'granted') return Promise.resolve(true);
    return requestHostAccess(tab.url);
  };

  const accessNotice = () => showNotice(access === 'missing' ? t('context.accessDenied') : t('context.unavailable'));

  const attachPage = async () => {
    if (await ensureAccess()) setIncludePage(true);
    else accessNotice();
  };

  const attachSelection = async (fallbackToPage: boolean) => {
    if (!tab || !(await ensureAccess())) return accessNotice();
    try {
      const snapshot = await captureSelection(tab);
      if (snapshot) setSelection(snapshot);
      else if (fallbackToPage) setIncludePage(true);
      else showNotice(t('context.noSelection'));
    } catch (error) {
      console.error(error);
      showNotice(t('context.captureFailed'));
    }
  };

  /** Adds uploaded, pasted, or dropped images up to MAX_MESSAGE_IMAGES. */
  const addImages = async (files: File[]) => {
    if (files.length === 0) return;
    if (!canAttachImages) return showNoVisionNotice();
    const available = Math.max(0, MAX_MESSAGE_IMAGES - imagesRef.current.length);
    const result = await importImageFiles(files, available);
    let overflow = result.limitReached;
    if (result.images.length > 0) {
      const room = Math.max(0, MAX_MESSAGE_IMAGES - imagesRef.current.length);
      if (result.images.length > room) overflow = true;
      const accepted = result.images.slice(0, room);
      if (accepted.length > 0) {
        imagesRef.current = [...imagesRef.current, ...accepted];
        setImages((previous) => [...previous, ...accepted].slice(0, MAX_MESSAGE_IMAGES));
        setFocusKey((key) => key + 1);
      }
    }
    if (overflow) showNotice(t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES }));
    else if (result.tooLarge > 0) showNotice(t('composer.imageTooLarge'));
    else if (result.unsupported > 0) showNotice(t('composer.imageUnsupportedType'));
    else if (result.failed > 0) showNotice(t('composer.imageReadFailed'));
    else if (result.images.length > 0) setNotice(undefined);
  };

  /**
   * The user drags a rectangle on the page; that part of it is attached as a
   * picture. `granted`: the page's menu was used, which lets Chrome take the
   * screenshot whatever the site access.
   */
  const askAboutRegion = async (granted = false) => {
    if (!canAttachImages) return showNoVisionNotice();
    if (imagesRef.current.length >= MAX_MESSAGE_IMAGES) return showNotice(t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES }));
    if (!tab) return accessNotice();
    if (!granted && !(await ensureAccess())) return accessNotice();
    try {
      const region = await pickRegion(tab.id, t('composer.regionHint'));
      if (!region) return;
      const image = await captureRegion(tab, region);
      if (!image) return showNotice(t('composer.regionFailed'));
      if (imagesRef.current.length >= MAX_MESSAGE_IMAGES) {
        showNotice(t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES }));
      } else {
        imagesRef.current = [...imagesRef.current, image];
        setImages((previous) => [...previous, image].slice(0, MAX_MESSAGE_IMAGES));
        setFocusKey((key) => key + 1);
      }
    } catch (error) {
      console.error(error);
      showNotice(granted ? t('context.unavailable') : t('composer.regionFailed'));
    }
  };

  const commandPrompt = (id: SlashCommand['id']) => t(`commands.${id}.prompt`, { language: t('languageName') });

  const applyCommand = (command: SlashCommand) => {
    setText(commandPrompt(command.id));
    // The skill that says how this is done goes with the request.
    setPicked((command.skills ?? []).map((name) => ({ name, label: t(`commands.${command.id}.label`) })));
    if (command.attach === 'none') return;
    if (command.attach === 'page') void attachPage();
    else void attachSelection(command.attach === 'selectionOrPage');
  };

  const applyMention = (target: ContextKind) => {
    if (target === 'page') void attachPage();
    else void attachSelection(false);
  };

  /** @-mention of another tab: attach its page. Called from the menu's click or key handler. */
  const attachTab = (target: ActiveTab) => {
    // Asks for site access within the user's gesture; resolves at once when it is already granted.
    const access = isRestrictedUrl(target.url) ? Promise.resolve(false) : requestHostAccess(target.url);
    void access.then(async (granted) => {
      if (!granted) return showNotice(t('context.accessDenied'));
      try {
        const page = await capturePage(target.id);
        setTabContexts((previous) => [...previous.filter((c) => c.url !== page.url), page]);
      } catch (error) {
        console.error(error);
        showNotice(t('context.captureFailed'));
      }
    });
  };

  const clearComposer = () => {
    setText('');
    setIncludePage(false);
    setSelection(undefined);
    setTabContexts([]);
    setImages([]);
    setCommand(undefined);
    setPicked([]);
  };

  /**
   * Stores the request and starts the assistant's turn in the background.
   * `keepDraft`: the request did not come from the message box, so what is in it stays.
   */
  const send = async (
    prompt: string,
    contexts: ContextSnapshot[],
    { keepDraft = false, byVoice = false, images: pictures, command: from, skills }: { keepDraft?: boolean; byVoice?: boolean } & Pick<MessageRecord, 'images' | 'command' | 'skills'> = {},
  ) => {
    setNotice(undefined);
    speech.stop();
    if (!keepDraft) clearComposer();
    const taskId = newId();
    setPendingTaskId(taskId);
    toSpeak.current = settings?.voice.speakReplies ? { taskId, byVoice } : undefined;
    const { conversationId, message } = await conversation.appendUser({ text: prompt, contexts, images: pictures, command: from, skills, tab: tab && { title: tab.title, url: tab.url }, taskId });
    // This tab shows the conversation from now on (the service links it too).
    if (tab) await linkTab(tab.id, conversationId);
    agent.send({ type: 'start', taskId, conversationId, anchorMessageId: message.id, tabId: tab?.id });
    // You switched tabs while it was being sent: show that tab's chat.
    if (currentTab.current?.id !== tab?.id) tabConversation.resync();
  };

  /** Answers the assistant's question; the answer is part of the conversation. */
  const answer = async (reply: string) => {
    if (!question) return;
    setText('');
    await conversation.appendUser({ text: reply, tab: tab && { title: tab.title, url: tab.url }, taskId: question.id });
    agent.send({ type: 'respond', taskId: question.id, response: { kind: 'answer', text: reply } });
  };

  /** Explicitly steers a running multi-step turn; falls back to a follow-up turn if the reply is already finishing. */
  const steer = (remark: string) => {
    const trimmed = remark.trim();
    if (!trimmed || !activeTask || !currentConversationId) return;
    agent.send({
      type: 'say',
      taskId: activeTask.id,
      conversationId: currentConversationId,
      text: trimmed,
      tab: tab && { title: tab.title, url: tab.url },
      tabId: tab?.id,
    });
  };

  const handleSteerFromComposer = () => {
    const prompt = text.trim();
    if (!prompt || !canSteerTask(activeTask) || !currentConversationId || pendingTaskId) return;
    if (includePage || selection || tabContexts.length > 0 || images.length > 0 || command || picked.length > 0) return;
    setText('');
    steer(prompt);
  };

  const dispatchQueued = async (item: QueuedMessage) => {
    if (sendingRef.current || !chatSlot) return;
    if (item.images.length > 0 && !canAttachImages) {
      if (currentConversationId) setQueues((previous) => pauseQueue(previous, currentConversationId));
      showNoVisionNotice();
      return;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      await send(item.text.trim() || t('composer.defaultPrompt'), queuedContexts(item), {
        keepDraft: true,
        byVoice: item.byVoice,
        images: item.images,
        command: item.command && { name: item.command.name, steps: item.command.steps, startUrl: item.command.startUrl },
        skills: item.skills.map((skill) => skill.name),
      });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const steerQueued = (item: QueuedMessage) => {
    if (!currentConversationId || !canSteerTask(activeTask) || !canSteerItem(item)) return;
    const next = removeQueuedMessage(queuesRef.current, currentConversationId, item.id);
    queuesRef.current = next;
    setQueues(next);
    steer(item.text);
  };

  const sendQueued = (item: QueuedMessage) => {
    if (!currentConversationId || activeTask || pendingTaskId || agent.settling || sendingRef.current) return;
    if (item.images.length > 0 && !canAttachImages) {
      showNoVisionNotice();
      return;
    }
    const result = takeQueuedMessage(queuesRef.current, currentConversationId, item.id);
    if (!result.item) return;
    queuesRef.current = result.queues;
    setQueues(result.queues);
    void dispatchQueued(result.item);
  };

  const editQueued = (item: QueuedMessage) => {
    if (!currentConversationId) return;
    const next = removeQueuedMessage(queuesRef.current, currentConversationId, item.id);
    queuesRef.current = next;
    setQueues(next);
    setText((existing) => (existing.trim() ? `${item.text}${item.text ? '\n' : ''}${existing}` : item.text));
    if (item.pageContext) {
      if (tab && item.pageContext.url === tab.url) setIncludePage(true);
      else setTabContexts((previous) => [...previous.filter((c) => c.url !== item.pageContext!.url), item.pageContext!]);
    }
    if (item.tabContexts.length > 0) {
      setTabContexts((previous) => {
        const urls = new Set(previous.map((c) => c.url));
        return [...previous, ...item.tabContexts.filter((c) => !urls.has(c.url))];
      });
    }
    if (item.selection) setSelection(item.selection);
    if (item.images.length > 0) {
      setImages((previous) => {
        const merged = [...previous, ...item.images].slice(0, MAX_MESSAGE_IMAGES);
        imagesRef.current = merged;
        return merged;
      });
    }
    if (item.command) setCommand(item.command);
    if (item.skills.length > 0) {
      setPicked((previous) => {
        const names = new Set(previous.map((s) => s.name));
        return [...previous, ...item.skills.filter((s) => !names.has(s.name))];
      });
    }
    setFocusKey((key) => key + 1);
  };

  // Auto-send the next queued message once the current turn finishes cleanly and its reply is stored.
  useEffect(() => {
    if (!currentConversationId || !chatSlot || activeTask || pendingTaskId || agent.settling || sending) return;
    const entry = queues[currentConversationId];
    if (!entry || entry.paused || entry.items.length === 0) return;
    const first = entry.items[0]!;
    if (first.images.length > 0 && !canAttachImages) {
      setQueues((previous) => pauseQueue(previous, currentConversationId));
      showNoVisionNotice();
      return;
    }
    const result = takeQueuedMessage(queues, currentConversationId);
    if (!result.item) return;
    queuesRef.current = result.queues;
    setQueues(result.queues);
    void dispatchQueued(result.item);
  }, [currentConversationId, chatSlot, activeTask, pendingTaskId, agent.settling, sending, queues, canAttachImages]);

  const handleSend = async (typed = text, { byVoice = false } = {}) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const prompt = typed.trim();
      if (question) return prompt ? await answer(prompt) : undefined;
      if (!chatSlot) return;
      if (images.length > 0 && !canAttachImages) {
        showNoVisionNotice();
        return;
      }
      const hasAny = Boolean(prompt || includePage || tabContexts.length > 0 || selection || images.length > 0);
      if (!hasAny) return;
      const shouldQueue = Boolean(activeTask || pendingTaskId || agent.settling);
      if (shouldQueue && !currentConversationId) return;
      let pageContext: ContextSnapshot | undefined;
      if (includePage && tab) {
        try {
          pageContext = await capturePage(tab.id);
        } catch (error) {
          console.error(error);
          showNotice(t('context.captureFailed'));
          return;
        }
      }
      if (shouldQueue && currentConversationId) {
        const item: QueuedMessage = {
          id: newId(),
          text: prompt,
          pageContext,
          tabContexts,
          selection,
          images,
          command,
          skills: picked,
          byVoice,
        };
        const { queues: next, added } = enqueueMessage(queuesRef.current, currentConversationId, item);
        if (!added) {
          showNotice(t('queue.limit', { max: MAX_QUEUED_MESSAGES }));
          return;
        }
        queuesRef.current = next;
        setQueues(next);
        clearComposer();
        return;
      }
      const contexts = [...(pageContext ? [pageContext] : []), ...tabContexts, ...(selection ? [selection] : [])];
      await send(prompt || t('composer.defaultPrompt'), contexts, {
        byVoice,
        images,
        command: command && { name: command.name, steps: command.steps, startUrl: command.startUrl },
        skills: picked.map((skill) => skill.name),
      });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  /** A new reply to the same request, after an error or a stop. */
  const retry = () => {
    const current = conversation.conversation;
    const last = conversation.messages.at(-1);
    if (!current || !last || activeTask || pendingTaskId || agent.settling) return;
    const taskId = newId();
    setPendingTaskId(taskId);
    agent.send({ type: 'start', taskId, conversationId: current.id, anchorMessageId: last.id, tabId: tab?.id });
  };

  /** Removes a message (unless `keepFirst`) and everything after it, here and in storage. */
  const replaceFrom = async (conversationId: string, messageId: string, keepFirst: boolean) => {
    await truncateConversation(conversationId, messageId, { keepFirst });
    agent.forget((task) => task.conversationId === conversationId && task.anchorMessageId >= messageId);
    await conversation.reload();
  };

  /** A new reply in place of the last one. */
  const regenerate = async () => {
    const current = conversation.conversation;
    const lastUser = conversation.messages.findLast((m) => m.role === 'user');
    if (!current || !lastUser || !chatSlot || activeTask || pendingTaskId || agent.settling) return;
    // Answers to the assistant's questions carry their turn's id; the turn's request is the first message with it.
    const request = (lastUser.taskId && conversation.messages.find((m) => m.role === 'user' && m.taskId === lastUser.taskId)) || lastUser;
    const taskId = newId();
    setPendingTaskId(taskId);
    await replaceFrom(current.id, request.id, true);
    agent.send({ type: 'start', taskId, conversationId: current.id, anchorMessageId: request.id, tabId: tab?.id });
  };

  /** Sends a request again with new text: it and everything after it is replaced. Its attachments stay. */
  const editMessage = async (message: MessageRecord, edited: string) => {
    const current = conversation.conversation;
    if (!current || !chatSlot || activeTask || pendingTaskId || agent.settling) return;
    if ((message.images?.length ?? 0) > 0 && !canAttachImages) {
      showNoVisionNotice();
      return;
    }
    const first = conversation.messages[0]?.id === message.id;
    await replaceFrom(current.id, message.id, false);
    if (first) await renameConversation(current.id, deriveTitle(edited));
    await send(edited, message.contexts ?? [], { keepDraft: true, images: message.images, command: message.command, skills: message.skills });
  };

  /** Empty-state shortcuts: attach what the command needs and send at once. */
  const runQuickAction = async (id: SlashCommand['id']) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const command = SLASH_COMMANDS.find((c) => c.id === id)!;
      if (!tab || !(await ensureAccess())) return accessNotice();
      try {
        const contexts: ContextSnapshot[] = [];
        if (command.attach !== 'page') {
          const snapshot = await captureSelection(tab);
          if (snapshot) contexts.push(snapshot);
          else if (command.attach === 'selection') return showNotice(t('context.noSelection'));
        }
        if (contexts.length === 0) contexts.push(await capturePage(tab.id));
        await send(commandPrompt(id), contexts, { skills: command.skills });
      } catch (error) {
        console.error(error);
        showNotice(t('context.captureFailed'));
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const newChat = () => {
    speech.stop();
    const previous = conversation.conversation;
    // Tabs this conversation grouped go back to how they were (M1.5 A4).
    if (previous) agent.send({ type: 'release', conversationId: previous.id });
    if (tab) void unlinkTab(tab.id);
    conversation.reset();
    setPendingTaskId(undefined);
    setView('chat');
    setFocusKey((key) => key + 1);
  };

  /** A conversation was deleted in the history: stop its turn, give its tabs back, and stop showing it. */
  const forgetConversation = (id: string) => {
    for (const task of Object.values(agent.tasks)) {
      if (task.conversationId === id && ACTIVE_STATUSES.includes(task.status)) agent.send({ type: 'stop', taskId: task.id });
    }
    agent.send({ type: 'release', conversationId: id });
    setQueues((previous) => clearQueue(previous, id));
    if (conversation.conversation?.id !== id) return;
    if (tab) void unlinkTab(tab.id);
    conversation.reset();
    setPendingTaskId(undefined);
  };

  /** A conversation opened from the history continues in this tab. */
  const openFromHistory = (id: string) => {
    if (tab) void linkTab(tab.id, id);
    setPendingTaskId(undefined);
    void conversation.open(id);
    setView('chat');
  };

  /** A turn of another conversation: go to its tab, which shows that conversation. */
  const showTask = (task: AgentTask) => {
    const waiting = task.waiting;
    // Where the user is needed: a search tab that shows a CAPTCHA, or else the tab the turn works in.
    const tabId = (waiting?.kind === 'handoff' ? waiting.tabId : undefined) ?? task.tabId ?? task.startTabId;
    // It works in this very tab (a new chat was started here meanwhile), or in none: show it here.
    if (tabId < 0 || tabId === tab?.id) return openFromHistory(task.conversationId);
    // That tab shows the turn's conversation, even if it was switched to another chat meanwhile.
    void linkTab(tabId, task.conversationId);
    // This panel stays with its own tab; that tab gets its panel (we are in a click, which Chrome needs).
    if (ownTab) openPanel(tabId).catch(() => undefined);
    else void conversation.open(task.conversationId);
    void browser.tabs
      .get(tabId)
      .then(async (target) => {
        await browser.tabs.update(tabId, { active: true });
        await browser.windows.update(target.windowId, { focused: true });
      })
      // The tab is gone: show the conversation here.
      .catch(() => openFromHistory(task.conversationId));
  };

  const voiceProblem = (problem: VoiceProblem, error?: ErrorInfo) =>
    showNotice(problem === 'transcribe' && error ? errorSummary(t, error) : t(`voice.problems.${problem}`));

  // Spoken text is added after what was already typed.
  const typedBeforeVoice = useRef('');
  const withTyped = (spoken: string) => (typedBeforeVoice.current ? `${typedBeforeVoice.current} ${spoken}` : spoken);
  const voice = useVoiceInput({
    voice: settings?.voice ?? DEFAULT_VOICE_SETTINGS,
    locale,
    onText: (spoken) => setText(withTyped(spoken)),
    onDone: (spoken) => {
      if (spoken && settings?.voice.autoSend) void handleSend(withTyped(spoken), { byVoice: true });
    },
    onProblem: voiceProblem,
  });
  const toggleVoice = () => {
    if (voice.state === 'idle') typedBeforeVoice.current = text.trim();
    // Never talk and listen at once.
    speech.stop();
    voice.toggle();
  };
  const listen = useRef(toggleVoice);
  listen.current = toggleVoice;

  const speechLang = speechLanguage(settings?.voice ?? DEFAULT_VOICE_SETTINGS, locale);
  /** Reads a reply aloud, or stops when it is the one being read. */
  const toggleSpeech = (message: MessageRecord) => {
    if (speech.speaking === message.id) speech.stop();
    else speech.speak(message.id, message.content, speechLang);
  };

  // The reply to the request just sent is read aloud (Settings › Voice); after a spoken request, the microphone can reopen.
  useEffect(() => {
    const pending = toSpeak.current;
    if (!pending) return;
    const reply = conversation.messages.find((m) => m.role === 'assistant' && m.taskId === pending.taskId);
    if (!reply) return;
    toSpeak.current = undefined;
    if (reply.status !== 'done' || !reply.content.trim() || document.visibilityState !== 'visible') return;
    const again = pending.byVoice && settings?.voice.conversation;
    speech.speak(reply.id, reply.content, speechLang, again ? () => voice.state === 'idle' && listen.current() : undefined);
  }, [conversation.messages]);

  // Requests from the page's right-click menu: "Ask about the selection" and "Summarize this page".
  const takeRequest = useRef<() => void>(() => undefined);
  takeRequest.current = () => {
    if (!tab || !settings) return;
    void takePanelRequest(tab.id).then((request) => {
      if (!request) return;
      setView('chat');
      if (request.kind === 'selection') {
        setSelection(request.context);
        setFocusKey((key) => key + 1);
      } else if (request.kind === 'region') {
        void askAboutRegion(true);
      } else if (!chatSlot) {
        // The setup card is showing; there is nothing to send with yet.
      } else if (activeTask || pendingTaskId) {
        showNotice(t('agent.busy'));
      } else if (request.context) {
        void send(commandPrompt('summarize'), [request.context], { keepDraft: true });
      } else {
        void runQuickAction('summarize');
      }
    });
  };
  const ready = Boolean(settings);
  useEffect(() => {
    if (tab?.id === undefined || !ready) return;
    takeRequest.current();
    return watchPanelRequests(tab.id, () => takeRequest.current());
  }, [tab?.id, ready]);

  if (!settings) return null;

  const hasModel = Boolean(chatSlot);
  const showEmpty = conversation.messages.length === 0 && !pendingTaskId;
  const busy = Boolean((activeTask && !question) || pendingTaskId || agent.settling);
  const canSteer = Boolean(canSteerTask(activeTask) && !pendingTaskId && currentConversationId);
  const currentQueue = currentConversationId ? queues[currentConversationId] : undefined;
  const otherTasks = Object.values(agent.tasks).filter(
    (task) => task.conversationId !== conversation.conversation?.id && ACTIVE_STATUSES.includes(task.status),
  );

  return (
    <div className="flex h-screen flex-col bg-bg text-fg">
      {/* Chrome draws the extension's name above the panel, so the header leads with the model. */}
      <header className="flex h-12 shrink-0 items-center gap-1 border-b border-line bg-surface px-2">
        {settings.connections.length > 0 ? (
          <ModelSwitcher settings={settings} />
        ) : (
          <Button size="sm" variant="soft" onClick={() => openOptions('providers')}>
            <Plug className="h-3.5 w-3.5" />
            {t('empty.setupAction')}
          </Button>
        )}
        <div className="flex-1" />
        <IconButton label={t('header.newChat')} onClick={newChat}>
          <SquarePen className="h-4 w-4" />
        </IconButton>
        <IconButton label={t('header.watches')} onClick={() => setView(view === 'watches' ? 'chat' : 'watches')} data-testid="open-watches">
          <Eye className="h-4 w-4" />
        </IconButton>
        <IconButton label={t('header.history')} onClick={() => setView(view === 'history' ? 'chat' : 'history')}>
          <History className="h-4 w-4" />
        </IconButton>
        <IconButton label={t('header.settings')} onClick={() => openOptions()}>
          <SettingsIcon className="h-4 w-4" />
        </IconButton>
      </header>

      {view === 'watches' ? (
        <WatchPanel onClose={() => setView('chat')} />
      ) : view === 'history' ? (
        <HistoryPanel
          currentId={conversation.conversation?.id}
          onOpen={openFromHistory}
          onClose={() => setView('chat')}
          onDeleted={forgetConversation}
        />
      ) : (
        <>
          {showEmpty ? (
            <EmptyState hasModel={hasModel} product={product} onQuickAction={(id) => void runQuickAction(id)} onExample={setText} />
          ) : (
            <MessageList
              messages={conversation.messages}
              tasks={agent.tasks}
              pendingTaskId={pendingTaskId}
              canChange={hasModel}
              speech={{ speaking: speech.speaking, toggle: toggleSpeech }}
              onRetry={retry}
              onRegenerate={() => void regenerate()}
              onEdit={(message, edited) => void editMessage(message, edited)}
              onAgentSend={agent.send}
            />
          )}
          <div className="shrink-0 space-y-2 px-3 pb-3 pt-1">
            {update && (
              <div className="flex animate-fade-in items-center gap-2 rounded-xl border border-accent/25 bg-accent-soft px-3 py-1.5 text-xs text-fg" role="status" data-testid="update-notice">
                <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate">{t('update.available', { version: update.version })}</span>
                <button type="button" onClick={() => openOptions('about')} className="shrink-0 font-medium text-accent hover:underline">
                  {t('update.how')}
                </button>
                <button type="button" aria-label={t('common.dismiss')} onClick={() => void dismissUpdate(update.version)} className="shrink-0 text-muted hover:text-fg">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {hasModel && images.length > 0 && !canAttachImages && (
              <div
                className="flex animate-fade-in items-start gap-2 rounded-xl border border-warning/25 bg-warning-soft px-3 py-2 text-xs text-fg"
                role="status"
                data-testid="vision-warning"
              >
                <Info className="mt-px h-3.5 w-3.5 shrink-0 text-warning" />
                <span className="flex-1 leading-relaxed">{t('composer.imagesUnsupportedAttached')}</span>
                <button
                  type="button"
                  onClick={() => openOptions('models')}
                  className="shrink-0 font-medium text-accent hover:underline"
                >
                  {t('agentSettings.setVisionModel')}
                </button>
              </div>
            )}
            {notice && !(hasModel && images.length > 0 && !canAttachImages && notice.kind === 'noVision') && (
              <div
                className="flex animate-fade-in items-start gap-2 rounded-xl border border-warning/25 bg-warning-soft px-3 py-2 text-xs text-fg"
                role="status"
                data-testid="notice"
              >
                <Info className="mt-px h-3.5 w-3.5 shrink-0 text-warning" />
                <span className="flex-1 leading-relaxed">{notice.text}</span>
                {notice.action && (
                  <button
                    type="button"
                    data-testid="notice-action"
                    onClick={notice.action.onClick}
                    className="shrink-0 font-medium text-accent hover:underline"
                  >
                    {notice.action.label}
                  </button>
                )}
                <button type="button" aria-label={t('common.dismiss')} onClick={() => setNotice(undefined)} className="text-muted hover:text-fg">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <OtherTasksBar tasks={otherTasks} onShow={showTask} />
            {activeTask && (activeTask.steps.length > 0 || activeTask.waiting) && (
              <AgentControls task={activeTask} onSend={agent.send} />
            )}
            {currentQueue && currentQueue.items.length > 0 && currentConversationId && (
              <QueuedMessagesBar
                items={currentQueue.items}
                paused={currentQueue.paused}
                canSteer={canSteer}
                canSendNow={!activeTask && !pendingTaskId && !agent.settling && hasModel}
                onSteer={steerQueued}
                onSendNow={sendQueued}
                onEdit={editQueued}
                onRemove={(id) => {
                  const next = removeQueuedMessage(queuesRef.current, currentConversationId, id);
                  queuesRef.current = next;
                  setQueues(next);
                }}
                onClear={() => {
                  const next = clearQueue(queuesRef.current, currentConversationId);
                  queuesRef.current = next;
                  setQueues(next);
                }}
              />
            )}
            <Composer
              mode={settings.agent.mode}
              onModeChange={(mode: AgentMode) => void updateSettings((s) => ({ ...s, agent: { ...s.agent, mode } }))}
              effort={settings.agent.reasoningEffort}
              onEffortChange={(reasoningEffort: ReasoningEffort) => void updateSettings((s) => ({ ...s, agent: { ...s.agent, reasoningEffort } }))}
              placeholder={question ? t('composer.placeholderAnswer') : undefined}
              focusKey={focusKey}
              text={text}
              onTextChange={setText}
              tab={tab}
              access={access}
              includePage={includePage}
              onTogglePage={() => (includePage ? setIncludePage(false) : void attachPage())}
              selection={selection}
              onRemoveSelection={() => setSelection(undefined)}
              onCommand={applyCommand}
              savedCommands={settings.commands}
              onSavedCommand={(saved) => {
                setText(saved.prompt);
                setCommand(saved);
              }}
              command={command}
              onRemoveCommand={() => setCommand(undefined)}
              skills={enabledSkills(settings, installedSkills).filter((skill) => !COMMAND_SKILLS.has(skill.name))}
              onSkill={(skill: Skill) => setPicked((previous) => [...previous.filter((p) => p.name !== skill.name), { name: skill.name, label: skillTitle(t, skill).label }])}
              picked={picked}
              onRemovePicked={(name) => setPicked((previous) => previous.filter((p) => p.name !== name))}
              onMention={applyMention}
              otherTabs={windowTabs}
              onMentionTab={attachTab}
              tabContexts={tabContexts}
              images={images}
              canAttachImages={canAttachImages}
              onAddImages={(files) => void addImages(files)}
              onImagesUnsupported={showNoVisionNotice}
              onImageLimit={() => showNotice(t('composer.imageLimit', { max: MAX_MESSAGE_IMAGES }))}
              onPickRegion={() => void askAboutRegion()}
              onRemoveImage={(index) => setImages((previous) => previous.filter((_, i) => i !== index))}
              onRemoveTabContext={(url) => setTabContexts((previous) => previous.filter((c) => c.url !== url))}
              onSend={() => void handleSend()}
              onSteer={handleSteerFromComposer}
              onStop={() => activeTask && agent.send({ type: 'stop', taskId: activeTask.id })}
              busy={busy}
              canQueue={Boolean(busy && !question && currentConversationId)}
              canSteer={canSteer}
              disabled={!hasModel}
              voice={{ state: voice.state, level: voice.level, toggle: toggleVoice }}
            />
          </div>
        </>
      )}
    </div>
  );
}
