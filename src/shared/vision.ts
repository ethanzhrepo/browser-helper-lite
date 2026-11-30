import type { Settings, Vendor } from './types';

/** OpenAI models that take text only. Everything else current from OpenAI reads images. */
const OPENAI_TEXT_ONLY = /^(gpt-3\.5|gpt-4-(?!turbo|vision)|gpt-4$|o1-mini|o1-preview|o3-mini|text-|davinci|babbage)|instruct|embedding|whisper|tts|audio|realtime|transcribe|moderation|search/i;

/** Names by which multimodal models are known on OpenAI-compatible services and local runners. */
const SEES_IMAGES =
  /vision|multimodal|omni|(^|[^a-z])vl([^a-z]|$)|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-[5-9]|deepseek[\w./-]*flash|claude|gemini|gemma-?3|llava|bakllava|pixtral|qvq|glm-4v|glm-4\.\d+v|minicpm|internvl|moondream|grok-4|llama-?4|phi-?3\.5-vision|phi-?4-multimodal/i;

/**
 * Whether a model reads images, judged by its name. It is a guess: model lists
 * do not say. The agent setting overrides it, and a model that turns an image
 * down is treated as text-only for the rest of the turn (rejectsImages).
 */
export function seesImages(vendor: Vendor, modelId: string): boolean {
  switch (vendor) {
    case 'anthropic':
    case 'google':
      return true;
    case 'deepseek':
      // DeepSeek's Flash models take images (its vision guide); the others are not said to.
      return /flash/i.test(modelId);
    case 'openai':
      return !OPENAI_TEXT_ONLY.test(modelId);
    case 'openai-compatible':
      return SEES_IMAGES.test(modelId);
  }
}

/** Who reads images for a given settings snapshot: the current model, a separate vision slot, or nobody. */
export type VisionMode = 'main' | 'separate' | 'none';

/**
 * Resolves how images will be handled for `settings`:
 * - `main`: the current chat model reads images directly;
 * - `separate`: a configured vision-slot model describes images for the chat model;
 * - `none`: neither the current model nor a vision slot is configured to read images.
 */
export function visionModeFor(
  settings: Settings,
  options: { imagesRejected?: boolean; main?: { vendor: Vendor; modelId: string } } = {},
): VisionMode {
  const vision = settings.slots.vision;
  const hasVision = Boolean(
    vision?.connectionId && vision.modelId && settings.connections.some((c) => c.id === vision.connectionId),
  );
  const separate: VisionMode = hasVision ? 'separate' : 'none';
  const choice = settings.agent.screenshots;
  if (choice === 'vision' || options.imagesRejected) return separate;
  const main = options.main ?? currentChatModel(settings);
  if (!main) return separate;
  if (choice === 'main') return 'main';
  return seesImages(main.vendor, main.modelId) ? 'main' : separate;
}

function currentChatModel(settings: Settings): { vendor: Vendor; modelId: string } | undefined {
  const chat = settings.slots.chat;
  if (!chat?.connectionId || !chat.modelId) return undefined;
  const connection = settings.connections.find((c) => c.id === chat.connectionId);
  return connection ? { vendor: connection.vendor, modelId: chat.modelId } : undefined;
}
