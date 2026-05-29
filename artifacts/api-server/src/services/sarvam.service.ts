import { logger } from "../lib/logger.js";
import { config } from "../config/index.js";
import { parseTtsPace, type AgentConfig } from "../config/agent.config.js";
import { agentConfig } from "../config/agent.config.js";
import type { ConversationMessage } from "./conversation-state.js";
import { resolveLlm, type LlmProviderId } from "./llm/index.js";

const STT_URL = "https://api.sarvam.ai/speech-to-text";
const TTS_URL = "https://api.sarvam.ai/text-to-speech";
const CHAT_URL = "https://api.sarvam.ai/v1/chat/completions";
// Conversation model: `sarvam-m` is the only model fast enough for live
// telephony. Benchmarked May 2026 on the upgraded tier (account
// sk_b...9wLJ, context window 7192 tokens):
//   sarvam-m    : 1.5-2.4s reliable, emits <think> block (stripped below) ✅
//   sarvam-30b  : 1.3s best-case but extremely variable — 28s outliers and
//                 timeouts in a 5-run benchmark. Caller hangs up. ❌
//   sarvam-105b : 4.7s on tiny prompts, balloons with history. ❌
// sarvam-30b is fine for post-call analysis (no caller waiting), so keep
// it as the analysis default. Override via SARVAM_CHAT_MODEL / SARVAM_ANALYSIS_MODEL.
const CHAT_MODEL_CONVERSATION = process.env.SARVAM_CHAT_MODEL ?? "sarvam-m";
const CHAT_MODEL_ANALYSIS = process.env.SARVAM_ANALYSIS_MODEL ?? "sarvam-30b";
// Token budget for live conversation. sarvam-m emits a <think>...</think>
// block before the reply (200-1500 tokens depending on prompt complexity).
// 2000 leaves headroom for both think + reply on multi-turn Hindi-mixed
// contexts and stays well within the upgraded-tier 7192-token cap.
//
// History (do not regress):
//  - 1500 was too tight: observed `empty_length_raw####` with finish_reason
//    "length" on long calls (think alone consumed the budget).
//  - 2500 broke production: starter tier capped sarvam-m at 2048, every
//    request returned HTTP 400 → bot only said the soft filler. Even on the
//    upgraded tier, 2000 is the empirical sweet spot — larger budgets just
//    let the model think longer (= higher TTFA) without better replies.
//  - sarvam-30b's 384-token budget is irrelevant here: 30b is no longer
//    used as primary because of latency variance.
const CHAT_MAX_TOKENS_CONVERSATION = 2000;
// LATENCY: non-Sarvam providers (Groq, OpenAI, Gemini) don't run a
// `<think>` block, so the 2000-token budget above is wasted headroom — the
// LLM keeps generating until it has nothing more to say AND each token
// adds wall-clock latency. 300 tokens is ~225 spoken words, comfortably
// more than any natural conversational reply, and shaves 200-500ms off
// Groq/OpenAI/Gemini round-trips by letting them stop sooner.
const CHAT_MAX_TOKENS_LIVE_NON_SARVAM = 300;
function liveMaxTokensFor(providerId: LlmProviderId): number {
  return providerId === "sarvam" ? CHAT_MAX_TOKENS_CONVERSATION : CHAT_MAX_TOKENS_LIVE_NON_SARVAM;
}
// Cap how many prior turns we send to the LLM. Sarvam-30b latency grows
// roughly linearly with prompt length, so a 10-turn call would ship ~3x
// slower than turn 1 if we replayed everything. The system prompt is always
// kept; only the trailing user/assistant turns are sliced.
const CHAT_HISTORY_MAX_TURNS = 6;
const TTS_MODEL = "bulbul:v3";
const STT_MODEL = "saaras:v3";

function sarvamHeaders(): Record<string, string> {
  return { "api-subscription-key": config.sarvam.apiKey };
}

// Sarvam TTS hard limit is 500 chars per input. We trim to 480 to leave
// room for preprocessing expansion (numbers → words, etc.) and break at a
// sentence/clause boundary so speech doesn't cut mid-word.
const TTS_MAX_CHARS = 480;

// Sarvam-m (and 105b) are reasoning models that wrap their internal thought
// process in <think>...</think> tags inside `message.content`. There is no
// API switch to disable this (verified against /v1/chat/completions May 2026);
// we must strip the block before speaking the reply, or the agent literally
// reads its own reasoning aloud. Handles both closed and unclosed (truncated)
// think blocks.
export function stripThinking(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, "");
  // If the reply was truncated mid-thought (finish_reason=length), there's
  // an opening <think> with no closer — drop everything after it.
  const openIdx = out.search(/<think>/i);
  if (openIdx !== -1) out = out.slice(0, openIdx);
  return out.trim();
}

/**
 * Split a reply into TTS-sized chunks at sentence/clause boundaries so the
 * caller can pipeline synthesis and playback: synthesize chunk N+1 while
 * playing chunk N. Time-to-first-audio is then bounded by the *first*
 * chunk's TTS cost, not the whole reply's.
 *
 * Sarvam HTTP TTS does not stream the response body — it returns the full
 * WAV as base64 in JSON. Sentence chunking is therefore the realistic way
 * to get sub-second time-to-first-frame on multi-sentence replies.
 */
export function splitForTTS(text: string, maxChars = 200): string[] {
  const t = text.trim();
  if (!t) return [];
  if (t.length <= maxChars) return [t];

  // Split on sentence terminators (English + Hindi danda) and keep the
  // terminator with the preceding chunk for natural prosody.
  const parts = t
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Re-pack: any single piece longer than maxChars gets split on commas/
  // semicolons; consecutive short pieces get glued so we don't ship a flood
  // of 5-char chunks.
  const out: string[] = [];
  let buf = "";
  for (const p of parts) {
    if (p.length > maxChars) {
      if (buf) { out.push(buf); buf = ""; }
      // Hard-cut a string at maxChars boundaries, preferring the last
      // whitespace inside the window so we don't slice mid-word. This is
      // the true safety net — without it, oversized chunks reach
      // generateSpeech() and get silently truncated to 480 chars, dropping
      // the tail of the reply.
      const flush = (s: string): void => {
        let rest = s.trim();
        while (rest.length > maxChars) {
          const slice = rest.slice(0, maxChars);
          const lastSpace = slice.lastIndexOf(" ");
          const cut = lastSpace > maxChars * 0.5 ? lastSpace : maxChars;
          out.push(rest.slice(0, cut).trim());
          rest = rest.slice(cut).trim();
        }
        if (rest) out.push(rest);
      };
      // Split a runaway piece at clause boundaries first, then route every
      // emission through `flush()` so a single oversized clause (or an
      // accumulated `inner` that grew past maxChars before the next break)
      // still gets hard-cut to bounded chunks.
      const sub = p.match(/[^,;]+[,;]?\s*/g) ?? [p];
      let inner = "";
      for (const s of sub) {
        if ((inner + s).length > maxChars && inner) {
          flush(inner);
          inner = s;
        } else {
          inner += s;
        }
      }
      if (inner.trim()) flush(inner);
      continue;
    }
    if ((buf + " " + p).trim().length > maxChars) {
      if (buf) out.push(buf);
      buf = p;
    } else {
      buf = buf ? `${buf} ${p}` : p;
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * LATENCY: peel off a small first chunk (≤ `firstMax` chars) at a natural
 * clause break — comma, semicolon, em-dash, or "?" — so the very first TTS
 * round-trip is short and time-to-first-audio drops. The remainder runs
 * through normal `splitForTTS` chunking and synthesizes in parallel during
 * playback of the first chunk.
 *
 * If no clause break exists inside the window, returns `splitForTTS(text)`
 * unchanged — we never split mid-word or after an unnaturally short prefix.
 */
export function splitFirstClauseThen(
  text: string,
  // Tuned for audio-continuity, NOT raw time-to-first-audio. Chunk 1 needs
  // to play LONGER than chunk 2's TTS round-trip (~1.5-2s on Sarvam HTTP)
  // or you hear silence between phrases. At ~8 chars/sec Hindi speech rate,
  // 25-70 chars = 3-9s of audio — comfortably masks the next synth round-
  // trip. Earlier 10/45 setting saved ~400ms of TTFA but created audible
  // gaps mid-sentence, which sounded like the voice was "breaking".
  firstMin = 25,
  firstMax = 70,
  restMax = 200,
): string[] {
  const t = text.trim();
  if (!t) return [];
  // Already short enough that splitting wouldn't help — one TTS call wins.
  if (t.length <= firstMin) return [t];

  const window = t.slice(0, Math.min(firstMax, t.length));
  // Prefer the EARLIEST viable clause break ≥ firstMin so chunk 1 ships as
  // soon as it's intelligible (was: last break inside window — sounded
  // more "meaningful" but added 300-500ms to time-to-first-audio).
  // Order matters: try strong breaks first (?, ;, em-dash, comma), then
  // fall back to a plain space at ≥ firstMin if nothing punctuated exists.
  let cut = -1;
  const findFirstBreak = (re: RegExp): number => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(window)) !== null) {
      const end = m.index + 1;
      if (end >= firstMin && end <= firstMax) return end;
    }
    return -1;
  };
  // Strong-break order: ? > ; > em-dash > , — these are real pauses.
  for (const re of [/[?][\s"']/g, /[;][\s"']/g, /[—–][\s"']/g, /[,][\s"']/g]) {
    cut = findFirstBreak(re);
    if (cut !== -1) break;
  }
  // No punctuation in the window? Cut at the first space ≥ firstMin so we
  // still get a small first chunk even on punctuation-free Hinglish like
  // "Aapka time available hai kya mujhe call back karna chahiye".
  // BUT only if the full text exceeds firstMax — for shorter replies one
  // TTS call always beats two, so don't split what already fits.
  if (cut === -1 && t.length > firstMax) {
    const sp = t.indexOf(" ", firstMin);
    if (sp !== -1 && sp <= firstMax) cut = sp;
  }
  if (cut === -1) return splitForTTS(t, restMax);

  const first = t.slice(0, cut).trim();
  const rest = t.slice(cut).trim();
  if (!rest) return [first];
  return [first, ...splitForTTS(rest, restMax)];
}

export function truncateForTTS(text: string, maxChars = TTS_MAX_CHARS): string {
  const t = text.trim();
  if (t.length <= maxChars) return t;
  const slice = t.slice(0, maxChars);
  // Prefer cutting at sentence end, then comma/semicolon, then last space.
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("। "),
  );
  if (sentenceEnd > maxChars * 0.5) return slice.slice(0, sentenceEnd + 1).trim();
  const clauseEnd = Math.max(slice.lastIndexOf(", "), slice.lastIndexOf("; "));
  if (clauseEnd > maxChars * 0.6) return slice.slice(0, clauseEnd + 1).trim();
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > 0) return slice.slice(0, lastSpace).trim();
  return slice.trim();
}

/**
 * Generate agent speech audio using Sarvam Bulbul v3 TTS.
 * Returns a WAV audio Buffer, or null on failure.
 */
/**
 * Auto-pick the TTS language code from the reply's actual script. Sarvam
 * Bulbul pronounces text using the phoneme model for `target_language_code`
 * — so a Hindi reply sent with `en-IN` comes out as a robotic, syllable-by-
 * syllable English-phonetic mispronunciation. Devanagari in the text is a
 * near-perfect signal of Hindi content; mixed scripts (Hinglish) also lean
 * Hindi because the Hindi voice handles English loanwords gracefully but
 * the English voice does NOT handle Devanagari at all.
 *
 * Returns the caller-supplied `fallback` (the agent's configured language)
 * when the text is pure Latin — that keeps explicit operator choices like
 * Bengali/Tamil/Telugu working as configured.
 */
export function detectTtsLanguage(text: string, fallback: string): string {
  // Devanagari block U+0900-U+097F covers Hindi, Marathi, and Sanskrit.
  if (/[\u0900-\u097F]/.test(text)) return "hi-IN";
  return fallback;
}

// Canonical Sarvam Bulbul v3 speaker allowlist — sourced directly from
// the 400-error response Sarvam returns when an unknown speaker is sent
// ("Available speakers for bulbul:v3 are: aditya, ritu, ..."). Keep this
// in sync with the dashboard VOICE_OPTIONS list. The point of this set is
// defence-in-depth: if a typo, stale agent_settings row, or future UI
// regression sends an unknown voice, we substitute a known-good fallback
// instead of letting Sarvam 400 and the caller hear silence.
const BULBUL_V3_VOICES: ReadonlySet<string> = new Set([
  "aditya", "ritu", "ashutosh", "priya", "neha", "rahul", "pooja", "rohan",
  "simran", "kavya", "amit", "dev", "ishita", "shreya", "ratan", "varun",
  "manan", "sumit", "roopa", "kabir", "aayan", "shubh", "advait", "anand",
  "tanya", "tarun", "sunny", "mani", "gokul", "vijay", "shruti", "suhani",
  "mohit", "kavitha", "rehan", "soham", "rupali", "niharika",
]);
const TTS_FALLBACK_VOICE = "shreya";

export async function generateSpeech(
  text: string,
  cfg: AgentConfig,
  overrides?: {
    voice?: string;
    language?: string;
    targetSampleRateHz?: number;
    /** Sarvam bulbul:v3 pace 0.5–2.0; lower = slower, more human on a live call. */
    pace?: number;
  },
): Promise<Buffer | null> {
  const requestedVoice = overrides?.voice ?? cfg.voice;
  // Validate against the known catalog; substitute fallback on miss so a
  // bad config never causes silent calls. Log loudly so it gets noticed.
  let voice = requestedVoice;
  if (!BULBUL_V3_VOICES.has(voice)) {
    logger.error(
      { requestedVoice, fallback: TTS_FALLBACK_VOICE },
      "sarvam_tts_voice_not_in_allowlist_using_fallback",
    );
    voice = TTS_FALLBACK_VOICE;
  }
  // Always run script-detection so a Hindi reply on an `en-IN` agent still
  // sounds natural. Caller-supplied override still wins (e.g. simulator
  // explicitly set to "ta-IN" should stay Tamil even on an English greeting).
  const requestedLanguage = overrides?.language ?? cfg.language;
  const language = overrides?.language
    ? requestedLanguage  // explicit per-call override — respect it verbatim
    : detectTtsLanguage(text, requestedLanguage);
  // 8 kHz is telephony-native (Twilio/SIP); simulator passes 24000 for HD
  // playback in the browser. Sarvam often ignores this hint and returns
  // 22050/24000 anyway — the resampler downstream handles either case.
  const targetSampleRateHz = overrides?.targetSampleRateHz ?? 8000;
  const pace = parseTtsPace(overrides?.pace ?? cfg.ttsPace);
  if (!config.sarvam.apiKey) {
    logger.warn("SARVAM_API_KEY not set — skipping TTS");
    return null;
  }

  // Sarvam TTS rejects inputs > 500 chars with HTTP 400. Hard-truncate
  // before sending — long AI replies should never break the call.
  const safeText = truncateForTTS(text);
  if (safeText.length < text.length) {
    logger.warn(
      { originalLength: text.length, truncatedLength: safeText.length },
      "TTS input truncated to fit Sarvam 500-char limit",
    );
  }

  try {
    const response = await fetch(TTS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...sarvamHeaders(),
      },
      body: JSON.stringify({
        // Sarvam deprecated the `inputs: [string]` array form (May 2026) in
        // favour of a single `text` string. Old form still works but logs a
        // deprecation warning on every call — use the new field.
        text: safeText,
        target_language_code: language,
        speaker: voice,
        model: TTS_MODEL,
        enable_preprocessing: true,
        pace,
        target_sample_rate_hz: targetSampleRateHz,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      logger.error({ status: response.status, err }, "Sarvam TTS request failed");
      return null;
    }

    const data = (await response.json()) as { audios?: string[] };
    const audioBase64 = data.audios?.[0];
    if (!audioBase64) {
      logger.error({ data }, "Sarvam TTS returned no audio");
      return null;
    }

    return Buffer.from(audioBase64, "base64");
  } catch (err) {
    logger.error({ err }, "Sarvam TTS exception");
    return null;
  }
}

/**
 * Generate the agent's next conversational response using Sarvam Chat (sarvam-105b).
 * Returns { text, shouldEnd } where shouldEnd is true if the agent sent [DONE].
 */
export interface ChatResult {
  text: string;
  shouldEnd: boolean;
  /** Wall-clock ms spent in the chat call (sum across primary + fallback). */
  chatMs: number;
  /** Model that produced the returned text (or the last model attempted). */
  chatModel: string;
  /** LLM provider that produced the returned text. */
  chatProvider: LlmProviderId;
  /** Completion tokens returned by the provider, when available. Used for tokens/sec metric. */
  completionTokens?: number;
  /**
   * Provider-reported time-to-first-token in ms. Non-streaming providers
   * report null; CallSession then falls back to chatMs (synthetic).
   */
  firstTokenMs?: number | null;
}

export interface GenerateConversationOptions {
  /**
   * Per-call override that takes precedence over the configured provider.
   * Used by the in-browser simulator (Task #31) to A/B test providers without
   * mutating global settings. Unknown ids fall back to the configured provider.
   */
  llmProviderOverride?: LlmProviderId | string;
  /** Wall-clock cap for the LLM HTTP call (ms). Simulator uses a higher default. */
  timeoutMs?: number;
  /** When true and primary returns empty (e.g. Sarvam timeout), try Groq once. */
  tryGroqOnFailure?: boolean;
}

/**
 * Orchestrate one conversational turn. Resolves the active LLM provider
 * (override → agent_settings.llmProviderId → "sarvam"), trims history,
 * and falls back to Sarvam if the primary provider returns empty.
 */
export async function generateConversationResponse(
  messages: ConversationMessage[],
  userInput: string,
  options: GenerateConversationOptions = {},
): Promise<ChatResult> {
  // Cap prompt size: keep the system message (always at index 0) plus the
  // last N user/assistant turns. Prevents per-turn LLM latency from growing
  // unboundedly as the conversation goes on.
  const systemMsg = messages[0]?.role === "system" ? [messages[0]] : [];
  const tail = messages
    .slice(systemMsg.length)
    .slice(-CHAT_HISTORY_MAX_TURNS * 2); // user+assistant per turn
  const historyMessages = [...systemMsg, ...tail];

  const resolved = resolveLlm({
    override: options.llmProviderOverride,
    configuredId: agentConfig.llmProviderId,
    credentials: agentConfig.llmCredentials,
    sarvamFallbackKey: config.sarvam.apiKey,
  });

  // No key for the chosen non-Sarvam provider — fall back to Sarvam
  // immediately rather than hanging up the call. Only if Sarvam itself has
  // no key (misconfigured platform) do we end politely.
  if (!resolved.apiKey) {
    if (resolved.provider.id !== "sarvam" && config.sarvam.apiKey) {
      logger.warn(
        { configuredProvider: resolved.provider.id },
        "primary_llm_no_key_falling_back_to_sarvam",
      );
      const sarvam = resolveLlm({
        configuredId: "sarvam",
        credentials: agentConfig.llmCredentials,
        sarvamFallbackKey: config.sarvam.apiKey,
      });
      const fb = await sarvam.provider.chat(
        { messages: historyMessages, userInput, maxTokens: liveMaxTokensFor(sarvam.provider.id), temperature: 0.3 },
        sarvam.apiKey,
        sarvam.model,
      );
      if (fb.text) {
        return {
          text: fb.text,
          shouldEnd: fb.shouldEnd,
          chatMs: fb.latencyMs,
          chatModel: fb.model,
          chatProvider: fb.providerId,
          completionTokens: fb.usage?.completionTokens,
          firstTokenMs: fb.firstTokenMs,
        };
      }
    }
    return {
      text: "Thank you for your time. Goodbye!",
      shouldEnd: true,
      chatMs: 0,
      chatModel: resolved.provider.defaultModel,
      chatProvider: resolved.provider.id,
    };
  }

  const chatReq = {
    messages: historyMessages,
    userInput,
    maxTokens: liveMaxTokensFor(resolved.provider.id),
    temperature: 0.3,
    timeoutMs: options.timeoutMs,
  };

  const primary = await resolved.provider.chat(
    chatReq,
    resolved.apiKey,
    resolved.model,
  );

  if (primary.text) {
    return {
      text: primary.text,
      shouldEnd: primary.shouldEnd,
      chatMs: primary.latencyMs,
      chatModel: primary.model,
      chatProvider: primary.providerId,
      completionTokens: primary.usage?.completionTokens,
      firstTokenMs: primary.firstTokenMs,
    };
  }

  // Simulator / slow-primary path: try Groq when Sarvam timed out or returned
  // empty — Groq is typically sub-second vs Sarvam-M's multi-second turns.
  if (
    options.tryGroqOnFailure &&
    resolved.provider.id === "sarvam" &&
    primary.failureReason?.includes("timeout")
  ) {
    const groq = resolveLlm({
      configuredId: "groq",
      credentials: agentConfig.llmCredentials,
    });
    if (groq.apiKey) {
      logger.info(
        { call_id: "n/a", primaryReason: primary.failureReason },
        "simulator_llm_groq_fallback_attempt",
      );
      const groqResp = await groq.provider.chat(chatReq, groq.apiKey, groq.model);
      if (groqResp.text) {
        return {
          text: groqResp.text,
          shouldEnd: groqResp.shouldEnd,
          chatMs: primary.latencyMs + groqResp.latencyMs,
          chatModel: groqResp.model,
          chatProvider: groqResp.providerId,
          completionTokens: groqResp.usage?.completionTokens,
          firstTokenMs: groqResp.firstTokenMs,
        };
      }
    }
  }

  // Cross-provider fallback: if the configured provider returned empty and
  // it wasn't already Sarvam, try Sarvam once as a safety net. Live voice
  // can't afford a dead reply.
  if (resolved.provider.id !== "sarvam" && config.sarvam.apiKey) {
    logger.warn(
      { primaryProvider: resolved.provider.id, primaryReason: primary.failureReason },
      "primary_llm_empty_falling_back_to_sarvam",
    );
    const sarvam = resolveLlm({
      configuredId: "sarvam",
      credentials: agentConfig.llmCredentials,
      sarvamFallbackKey: config.sarvam.apiKey,
    });
    const fb = await sarvam.provider.chat(
      { messages: historyMessages, userInput, maxTokens: liveMaxTokensFor(sarvam.provider.id), temperature: 0.3 },
      sarvam.apiKey,
      sarvam.model,
    );
    if (fb.text) {
      return {
        text: fb.text,
        shouldEnd: fb.shouldEnd,
        chatMs: primary.latencyMs + fb.latencyMs,
        chatModel: fb.model,
        chatProvider: fb.providerId,
        completionTokens: fb.usage?.completionTokens,
        firstTokenMs: fb.firstTokenMs,
      };
    }
  }

  logger.warn(
    { provider: resolved.provider.id, primaryReason: primary.failureReason },
    "llm_returned_empty_soft_retry_filler",
  );
  return {
    text: "Sorry, ek second — kya aap dohra sakte hain?",
    shouldEnd: false,
    chatMs: primary.latencyMs,
    chatModel: primary.model,
    chatProvider: primary.providerId,
  };
}


/**
 * Transcribe a WAV/MP3 audio buffer using Sarvam Saaras v3 STT.
 * Returns the transcript string or empty string on failure.
 */
export async function transcribeAudio(
  audioBuffer: Buffer,
  languageCode: string,
  mimeType = "audio/wav"
): Promise<string> {
  if (!config.sarvam.apiKey) return "";

  try {
    const formData = new FormData();
    const blob = new Blob([Uint8Array.from(audioBuffer)], { type: mimeType });
    formData.append("file", blob, "audio.wav");
    formData.append("model", STT_MODEL);
    formData.append("language_code", languageCode);
    formData.append("mode", "transcribe");

    const response = await fetch(STT_URL, {
      method: "POST",
      headers: sarvamHeaders(),
      body: formData,
    });

    if (!response.ok) {
      const err = await response.text();
      logger.error({ status: response.status, err }, "Sarvam STT request failed");
      return "";
    }

    const data = (await response.json()) as { transcript?: string };
    return data.transcript ?? "";
  } catch (err) {
    logger.error({ err }, "Sarvam STT exception");
    return "";
  }
}

export interface TranscriptQuality {
  /** True when the transcript has enough signal to trust an LLM classification. */
  hasEnoughSignal: boolean;
  userUtteranceCount: number;
  qualifyingUtteranceCount: number;
  totalUserWords: number;
  reason: string;
}

/**
 * Inspect the conversation transcript (format: alternating "Lead: ...\nAgent: ...\n"
 * lines emitted by `conversation-state.addTurn`) and decide whether the lead
 * gave us enough to classify them. Calls dominated by filler ("Yes.", "Hmm.",
 * "OK") routinely flipped leads to "interested" before this gate existed
 * because the Sarvam analyser will always return SOMETHING — even a JSON
 * default when fed a near-empty input.
 *
 * Threshold: ≥ 2 user utterances of ≥ 3 words each, OR cumulative ≥ 10 words.
 */
export function assessTranscriptQuality(transcript: string): TranscriptQuality {
  const userLines = transcript
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("Lead:"))
    .map((l) => l.slice("Lead:".length).trim())
    .filter((l) => l.length > 0);
  const userWordsByUtt = userLines.map((u) => u.split(/\s+/).filter(Boolean).length);
  const totalUserWords = userWordsByUtt.reduce((a, b) => a + b, 0);
  const qualifying = userWordsByUtt.filter((w) => w >= 3).length;
  // BOTH thresholds must be satisfied to permit LLM classification. A single
  // long utterance (10+ words) without a second confirming reply is still
  // low information — the LLM otherwise happily over-classifies it as
  // "interested" and we send a wasted demo invite. Symmetrically, two short
  // "yes/ok" replies aren't enough either. Refuse when EITHER fails.
  const hasEnoughSignal = qualifying >= 2 && totalUserWords >= 10;
  const reason = hasEnoughSignal
    ? "ok"
    : `low_information: ${userLines.length} user utterances, ${qualifying} ≥3-word, ${totalUserWords} total words`;
  return {
    hasEnoughSignal,
    userUtteranceCount: userLines.length,
    qualifyingUtteranceCount: qualifying,
    totalUserWords,
    reason,
  };
}

/**
 * Analyse a completed call transcript and classify the lead.
 *
 * Two safeguards layered on top of the raw Sarvam call:
 *   1. Pre-LLM quality gate (assessTranscriptQuality) — refuses to classify
 *      low-information calls instead of letting the analyser hallucinate
 *      "interested" off a single "Yes."
 *   2. Per-model fallback — sarvam-30b is the default analyser but is the
 *      same model that's been observed returning intermittent 4xx/5xx; on
 *      any non-2xx, retry once with sarvam-m before giving up. This costs
 *      one extra HTTP call ONLY on actual analyser failure (never on the
 *      hot voice path).
 */
export async function analyzeTranscript(transcript: string): Promise<{
  interest: "high" | "medium" | "low";
  nextAction: "demo" | "follow_up" | "drop";
  summary: string;
  lowInformation?: boolean;
}> {
  const quality = assessTranscriptQuality(transcript);
  if (!quality.hasEnoughSignal) {
    logger.info(
      { quality },
      "analyzeTranscript_low_information_skipping_llm",
    );
    return {
      interest: "low",
      nextAction: "follow_up",
      summary: `Low-information call: ${quality.userUtteranceCount} user utterance(s), ${quality.totalUserWords} total words. Manual review recommended.`,
      lowInformation: true,
    };
  }

  const prompt = `You are a lead qualification analyst. Analyse this sales call transcript and respond ONLY with valid JSON.

Transcript:
"""
${transcript}
"""

Respond with exactly this JSON (no markdown, no extra text):
{"interest":"high"|"medium"|"low","nextAction":"demo"|"follow_up"|"drop","summary":"one sentence summary"}`;

  const tryModel = async (model: string): Promise<{
    interest: "high" | "medium" | "low";
    nextAction: "demo" | "follow_up" | "drop";
    summary: string;
  } | { httpError: number } | { exception: string }> => {
    try {
      const response = await fetch(CHAT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-subscription-key": config.sarvam.apiKey,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0.1,
          max_tokens: 2000,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        logger.warn({ model, status: response.status, body: body.slice(0, 200) }, "analyzeTranscript_http_error");
        return { httpError: response.status };
      }
      const data = (await response.json()) as { choices: Array<{ message: { content: string } }> };
      const content = data.choices[0]?.message?.content ?? "{}";
      const cleaned = stripThinking(content).replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(cleaned || "{}");
      return {
        interest: parsed.interest ?? "low",
        nextAction: parsed.nextAction ?? "drop",
        summary: parsed.summary ?? "",
      };
    } catch (err) {
      return { exception: (err as Error).message };
    }
  };

  const primary = await tryModel(CHAT_MODEL_ANALYSIS);
  if ("interest" in primary) return primary;

  // Fallback to sarvam-m on any 4xx/5xx or exception. sarvam-m is the
  // primary live-conversation model — proven reliable, just slower for
  // post-call reasoning. One extra HTTP call only on analyser failure.
  if (CHAT_MODEL_ANALYSIS !== "sarvam-m") {
    logger.warn({ primary, fallback: "sarvam-m" }, "analyzeTranscript_falling_back_to_sarvam_m");
    const fallback = await tryModel("sarvam-m");
    if ("interest" in fallback) return fallback;
    logger.error({ primary, fallback }, "analyzeTranscript both models failed");
  } else {
    logger.error({ primary }, "analyzeTranscript_failed_no_fallback");
  }
  return { interest: "low", nextAction: "drop", summary: "Analysis failed" };
}
