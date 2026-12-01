<script setup lang="ts">
import AiVoiceHoldOverlay from "@/components/ai-voice-hold-overlay/index.vue";
import { useDuplexVoice } from "@/hooks/useDuplexVoice";
import { useVoiceQueryGesture } from "@/hooks/useVoiceQueryGesture";
import { onHide, onLoad, onShow, onUnload } from "@dcloudio/uni-app";
import { storeToRefs } from "pinia";
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { VoiceMessageOrigin } from "@/utils/voice-message-motion";
import { chatMessageAnchorDomId } from "@/stores/modules/chat";
import { animateVoiceMessageArrival, readVoiceMessageOrigin } from "@/utils/voice-message-motion";
import type { AskSlotOption, AskSlotPayload, AskSlotSubmitPayload, GuideStepItem, GuideStepPayload, GuideStepSelectEvent, GuideSuggestionPayload } from "@/api/chat/types";
import type { ChatMessageAttachment, UiChatMessage } from "@/stores/chat-types";
import { getRecommendedGuideQuestions } from "@/api/guide";
import { getTodayAwakeningPrompt } from "@/api/user-role";
import arrowDownIcon from "@/assets/img/arrow-down.png";
import arrowDownDarkIcon from "@/assets/img/arrow-down-dark.png";
import { AI_ASK_WELCOME_DONE_KEY } from "@/config";
import AiBadFeedbackSheet from "@/components/ai-bad-feedback-sheet/index.vue";
import AiChatHeader from "@/components/ai-chat-header/index.vue";
import AiChatInput from "@/components/ai-chat-input/index.vue";
import AiGuideStepSheet from "@/components/ai-guide-step-sheet/index.vue";
import AiGuideSuggestionSheet from "@/components/ai-guide-suggestion-sheet/index.vue";
import AiMessageList from "@/components/ai-message-list/index.vue";
import ShareConversationPoster from "@/components/ai-share-poster/index.vue";
import AiAssistantNavigationSheet from "@/components/ai-assistant-navigation-sheet/index.vue";
import AiSlotDrawer from "@/components/ai-slot-drawer/index.vue";
import AiVoiceQueryBar from "@/components/ai-voice-query-bar/index.vue";
import AiVoiceTranscript from "@/components/ai-voice-transcript/index.vue";
import AiWelcome from "@/components/ai-welcome/index.vue";
import AudioRipple from "@/components/audio-ripple/index.vue";
import { useChatFeedback } from "@/hooks/useChatFeedback";
import { useAssistantNavigation } from "@/hooks/useAssistantNavigation";
import { useChatSend } from "@/hooks/useChatSend";
import { useChatShare } from "@/hooks/useChatShare";
import { useChatTts } from "@/hooks/useChatTts";
import { useChatViewport } from "@/hooks/useChatViewport";
import { usePlainTts } from "@/hooks/usePlainTts";
import { useRealtimeTts } from "@/hooks/useRealtimeTts";
import { useRemoteKey } from "@/hooks/useRemoteKey";
import { useSafeArea } from "@/hooks/useSafeArea";
import { useVoiceQuery } from "@/hooks/useVoiceQuery";
import { useWelcomeStage, WELCOME_LISTEN_HOLD_MS } from "@/hooks/useWelcomeStage";
import { provideChatScope, useChatStore, useSessionStore, useSettingsStore, useSystemStore, useUserStore } from "@/stores";
import { getInitIntroContent, getInitIntroSpeech } from "@/mock/init-intro";
import { exitMiniProgram } from "@/utils/exit-mini-program";
import { createLogger } from "@/utils/logger";
import { onNativeEvent } from "@/utils/platform/mpaas";
import { backFromScene } from "@/utils/scene-navigation";
import { consumePendingHistorySession, getSessionId, navigateToSessionScene, peekPendingHistorySession, readSessionIdFromOptions } from "@/utils/session-scene";
import { markWelcomeDone } from "@/utils/welcome-done";

/**
 * 作业指导页（基于首页 home 的聊天 UI：Header 历史会话 + 消息列表 + 快捷入口 + 输入栏）。
 *
 * 与首页 / 听汇报的区别：
 * - 独立会话域 "guide"，不与首页主会话互相污染；
 * - 复用首页 useChatSend 对话链路，发送时固定透传 inputs.scene=GUIDE；
 * - 每次进入起一轮干净会话（与听汇报一致），返回再进时重新开一轮。
 */
defineOptions({ name: "AiGuidePage" });

const logger = createLogger("guide-page");
const { t } = useI18n();

const chatScope = provideChatScope("guide");
/**
 * 步骤卡左右滑动切步开关：只有本页 provide，GuideCheckBlock 才启用滑动手势。
 * 车载端 guide-pc 等其它页面不 provide（默认关闭），保持点击切步不变。
 */
provide("guide-check-swipe-step", true);
/**
 * 回答正文逐字揭示（打字机）：沿用听播页字幕的同一套手感，避免整段回答一次刷出来、
 * 列表高度瞬间撑高导致整屏跳动。首页 / 任务协同同样打开（同一套手感）；听汇报 / 车载 guide-pc 不开。
 */
provide("ai-answer-typewriter", true);
const userStore = useUserStore();
const chatStore = useChatStore(chatScope);
// 首包返回会话 ID 时保持组件与读秒，切换已有会话/重置才重新挂载列表。
const chatListKey = ref(0);
watch(() => chatStore.aiSessionId, (next, previous) => {
  if (previous != null && previous !== "" && String(next ?? "") !== String(previous)) {
    chatListKey.value += 1;
  }
});
// 注入 --safe-top-px：悬浮头部的高度补偿（--chat-header-height）要按真实状态栏算
const { safeAreaStyle } = useSafeArea();
/** 外观（设置弹层 → 深色）：与首页问答态同一套暗色底色 + 顶部渐隐，组件靠 :dark 各自切样式 */
const systemStore = useSystemStore();
const isDark = computed(() => systemStore.isDark);
/** 语音播报总开关（头部喇叭）：关掉后本页的「自动播报」整条链路都不动作，手动播报按钮照常 */
const settingsStore = useSettingsStore();
/**
 * 纯净模式（设置弹层 → 纯净模式）：与任务协同页一套口径，只管头部左上角那颗按钮。
 * - 开启：左侧 = 历史对话抽屉（纯净模式下没有别的入口进历史）；
 * - 关闭：左侧 = 返回上级页面。
 * 右上角两种模式都是「返回宿主首页」，见 onGoHome。
 */
const { pureMode } = storeToRefs(settingsStore);
/** 一键回到底部的箭头：深色模式换 arrow-down-dark.png（浅色箭头压在暗底上看不清） */
const scrollBottomIcon = computed(() => (isDark.value ? arrowDownDarkIcon : arrowDownIcon));
/**
 * 自动滚动的落点：回复内容末尾（不含参考来源）——参考来源不被贴底滚进视野，
 * 以内容块容器高度减去参考来源高度为准（见 ai-message-list 的 alignToReplyEnd）。
 * 回复里没有参考来源时，表现与原来的贴底一致。
 */
chatStore.setStopAtReplyEnd(true);
/**
 * 待机引导（Ardot 347:5392）：标题是固定问候语（操作手，你好。），
 * 其余文案不再写死在前端 JSON，而是用推荐页带过来的 deviceModel / experience / modelExperience 调
 * GET /recommended-questions/guide，用返回的 greeting 与 questions 动态渲染。
 * 没有这三个参数（例如从用户中心直接进入）时不展示引导区，只留聊天界面。
 */
/** 待机态取几条推荐问题（与推荐页一致，取一屏够看的量） */
const GUIDE_WELCOME_QUESTION_COUNT = 3;
const guideGreeting = ref("");
const guideQuestions = ref<string[]>([]);
/** 引导区拉取中：期间不渲染（避免先闪一屏空文案再变成接口文案） */
const guideWelcomeLoading = ref(false);
/** 推荐页带过来的上下文：机型 + 两轮经验 */
const guideRecommendContext = ref({ deviceModel: "", experience: "", modelExperience: "" });
const sessionStore = useSessionStore();
const chatHeader = ref<{ reloadSessions?: () => Promise<void> } | null>(null);
/** 输入栏实例：步骤卡拍照后把附件挂进输入栏并聚焦，不再直接发送 */
const chatInputRef = ref<{
  appendAttachments?: (meta: ChatMessageAttachment[]) => void;
  focusTextInput?: () => void;
  cancelDuplexPress?: () => void;
} | null>(null);
const sharePosterWrap = ref<unknown>(null);
const shareSheetBottomInset = ref("");
/**
 * 机型选中值（modelKey）：在「选择体验的设备」页选好后写进 store，
 * 本页不再弹卡片，直接读 store；未选择时不下发，选中后每次对话都作为 inputs.device_model 透传。
 */
const selectedDeviceModel = computed(() => userStore.selectedDeviceModelKey);
/** 指导步骤卡片（COMPONENT scene=guide / type=step）：随回答自动弹起，选完即回发下一轮 */
const guideStepPayload = ref<GuideStepPayload | null>(null);
const guideStepSheetVisible = ref(false);
/** 底部步骤白板实例：点核对卡步骤条时用它直接切到对应步 */
const guideStepSheetRef = ref<{ goToStep: (index: number) => void } | null>(null);
/** 请求白板显示的步骤下标（0 起）：点核对卡步骤条时带上，展开时按它定位 */
const guideStepRequestedIndex = ref(0);
/** 步骤卡片实时高度（px）：卡片展开时把列表底部 padding 顶起来，最后一条回答不会被盖住 */
const guideStepSheetHeight = ref(0);
/**
 * 当前要显示的那张核对卡属于哪一步（步骤 id）。
 *
 * 不用「第几张」：多步骤卡会被反复触发，每轮回答各带一张卡，序号法会把新一轮的卡
 * 算到第一张卡的位置上。按步骤 id 交给消息列表定位，重复触发时取最新那一轮的卡。
 */
const guideStepCardStepId = ref("");
/** 核对卡要顶到对话区顶部还缺的底部间距（px，由消息列表量出来） */
const guideStepCardSpace = ref(0);

const {
  messages,
  inputText,
  isLoading,
  aiSessionId,
  showQuickPrompts,
  showQuickList,
  awakeningLoading,
  scrollIntoView,
  pinnedToBottom,
  replyEndToken,
} = storeToRefs(chatStore);
const { sessions, isSessionSwitching } = storeToRefs(sessionStore);

const {
  chatViewportStyle,
  keyboardHeight,
  voiceKeyboardHeight,
  composerBottomInset,
  composerDockOffset,
  syncWindowHeight,
  setInputDockHeight,
  setTextInputFocused,
  setVoiceInputFocused,
} = useChatViewport({ recoverKeyboardOnBlur: () => systemStore.isIOS });
/**
 * 欢迎态 → 对话态：与首页同一套起飞动画。
 * 进页面先是整屏「Hey,SANI」欢迎层，点语音 / 键盘后中间 logo 飞到头部灵动岛、对话页淡入。
 */
const {
  stage: pageStage,
  leaving: welcomeLeaving,
  landed: welcomeLanded,
  flying: welcomeFlying,
  logoStyle: welcomeLogoStyle,
  showWelcome,
  chatEnterDelayMs,
  goToChat,
  enterChatNow,
  backToWelcome,
} = useWelcomeStage();
/** 对话页整体淡入：保留原有 chatViewportStyle，只加一个动画延迟变量 */
const chatEnterStyle = computed(() => ({
  ...chatViewportStyle.value,
  "--chat-enter-delay": `${chatEnterDelayMs.value}ms`,
}));
// 提前到 useChatSend 之前：onAiAnswerDelta 回调里要用实时 TTS 做流式听播。
const { onTtsClick: onHistoryTtsClick, releaseAudio: stopHistoryTts, activeMessageId: historyTtsMessageId } = useChatTts(chatScope);
const realtimeTts = useRealtimeTts(chatScope);
const duplex = useDuplexVoice({
  cancelManual() {
    const released = resetVoiceQuery();
    stopHistoryTts();
    return released;
  },
  submit: text => { void sendMessage({ text, markPreviousStopped: true }); },
  setGain: gain => realtimeTts.setPlaybackGain(gain),
  playbackText: () => realtimeTts.playbackText.value,
  playbackActive: () => realtimeTts.playing.value,
  sessionId: () => chatStore.aiSessionId,
});
const { active: duplexActive, starting: duplexStarting, listening: duplexListening, transcript: duplexTranscript } = duplex;
const duplexStatus = computed(() => {
  if (duplexStarting.value) return t('duplex-starting');
  return duplexActive.value ? duplexTranscript.value || t('duplex-listening') : '';
});

/**
 * 播报声纹的弧段端点（0 = 右中，90 = 顶中，180 = 左中，270 = 底中，角度递增即沿边绕行）。
 * 120 → 60 走 3/4 圈：左 → 底 → 右，顶部留 60° 缺口，正好是「左右 + 底部」三条边。
 * colorSpeed 归零：颜色固定成「左紫 → 蓝 → 蓝紫 → 右粉」，不随动画旋转。与首页同一份参数。
 */
const TTS_RIPPLE_APPEARANCE = { startAngle: 120, endAngle: 60, colorSpeed: 0 };
/**
 * 是否正在语音播报（页面左右下边缘声纹的显示时机）：
 * 实时流式听播（realtimeTts.playing）或整段播报（消息上的 ttsPlaying）任一在播都算。
 */
const isTtsPlaying = computed(() =>
  Boolean(realtimeTts.playing.value)
  || chatStore.messages.some(message => message.role === "ai" && message.ttsPlaying),
);
 
const { sendMessage: sendChatMessage, sendQuickPrompt, sendAskSlotSelection, beginAsrPlaceholder, discardAsrPlaceholder, stopGenerating, cancelActiveStream } = useChatSend(chatScope, {
  scene: "GUIDE",
  // 发送后强制回底（走 scrollToBottom(true)，不再传 keepScrollOnSend 保留阅读位置）；
  // 回复里的核对卡仍由 focusStepBlock 在卡片出现 / 翻页时顶到对话区最上方（见 onGuideStepOpen）。
  // 机型在「选择体验的设备」页、讲解模式在「选择身份」页，各自写进 store，这里每次发送时现取，
  // 避免切会话或来回进出页面后带上旧值
  getExtraInputs: () => ({
    ...(selectedDeviceModel.value ? { device_model: selectedDeviceModel.value } : {}),
    ...(userStore.operatorRole?.roleKey ? { operator_role: userStore.operatorRole.roleKey } : {}),
  }),
  // 显式下发的 voice 播报稿按流式增量进入队列。
  onAiAnswerDelta({ aiMsgId, delta, ended }) {
    const message = chatStore.messages.find(item => item.id === aiMsgId);
    if (!message) return;
    realtimeTts.feedAnswerDelta(message, delta, ended);
  },
  /**
   * 开场引导卡（COMPONENT scene=guide / type=lead）：「你好，我是 SANI…」这段正文是整块下发的，
   * 不走 answer delta，流式那条线永远拿不到它 —— 回答完成时补一次自动播报，把正文念出来。
   *
   * 多步骤卡的消息不在这里补（播报归卡片管）；已经有 answer 正文的也不补（流式那条线念过了，
   * 再播一次会把刚播的打断重来）。
   */
  onAiMessageComplete({ aiMsgId }) {
    const index = chatStore.messages.findIndex(item => item.id === aiMsgId);
    if (index < 0) return;
    const message = chatStore.messages[index];
    const blocks = message.blocks || [];
    if (!blocks.some(block => block?.type === "guide-lead") || message.speechText) return;
    if (blocks.some(block => block?.type === "guide-step")) return;
    if (blocks.some(block => block?.type === "answer" && String(block.payload?.content || "").trim())) return;
    // 语音播报总开关关掉：不自动补播
    if (!settingsStore.autoTtsEnabled) return;
    void realtimeTts.togglePlay(message);
  },
  // 与首页同一套滚动：发送时只登记本轮的提问（消息列表据此加大顶部呼吸位），
  // 回答边写边贴底跟随，本轮提问顶到头部下沿就停住（见 ai-message-list 的 alignToReplyEnd）
  alignSentMessageToTop: true,
});

/**
 * 初始化介绍的口播：走 usePlainTts（按句切分 → /speech/tts/v2/stream）。
 * mock 消息没有服务端 messageId，走不了 useChatTts / 实时听播那两套，所以这里单独一套。
 */
const introTts = usePlainTts();

/** 补播监听的事件：个别 WebView 会拦掉无用户手势的自动播放，等第一次触摸再补一次 */
const INTRO_GESTURE_EVENTS = ["touchstart", "pointerdown"] as const;
let introGestureRetry: (() => void) | null = null;

function disarmIntroVoiceRetry() {
  const handler = introGestureRetry;
  if (!handler) return;
  introGestureRetry = null;
  INTRO_GESTURE_EVENTS.forEach(name => document.removeEventListener(name, handler));
}

/** 给刚发起的一段口播挂上「首触补播」：已经出声就什么都不做 */
function armIntroVoiceRetry(replay: () => void) {
  disarmIntroVoiceRetry();
  const handler = () => {
    disarmIntroVoiceRetry();
    if (introTts.started.value) return;
    replay();
  };
  introGestureRetry = handler;
  INTRO_GESTURE_EVENTS.forEach(name => document.addEventListener(name, handler, { once: true, passive: true }));
}

/** 播报初始化介绍的正文（从 mock 内容里取）；带 messageId 时把气泡上的播报态也点起来 */
function speakInitIntro(speech: string, messageId?: string) {
  const text = String(speech || "").trim();
  if (!text) return;
  if (messageId) chatStore.patchMessageById(messageId, { ttsLoading: true });
  introTts.speak(text);
  armIntroVoiceRetry(() => introTts.speak(text));
}

/**
 * 初始化 mock 消息的播报开关：这类消息没有服务端 messageId，走不了 useChatTts，
 * 复用开场白这套 plain tts；再点一次就是停。
 */
function toggleMockIntroTts(message: UiChatMessage) {
  const speech = String(message.mockSpeech || getInitIntroSpeech(message.blocks || [])).trim();
  if (!speech) return;
  if (introTts.playing.value) {
    introTts.stop();
    chatStore.patchMessageById(message.id, { ttsPlaying: false, ttsLoading: false });
    return;
  }
  speakInitIntro(speech, message.id);
}

/**
 * plain tts 不维护消息上的播报态：按引擎的 playing 回填到气泡，
 * 自动开场白与手动点播报都能看到 spinner / 声波，播完自动回落。
 */
watch(
  () => introTts.playing.value,
  (playing) => {
    const target = chatStore.messages.find(item => item.role === "ai" && item.mockSpeech && (item.ttsPlaying || item.ttsLoading));
    if (!target) return;
    chatStore.patchMessageById(target.id, playing
      ? { ttsPlaying: true, ttsLoading: false }
      : { ttsPlaying: false, ttsLoading: false });
  },
);

/** 停掉本页两套听播引擎（实时流式 + 历史整段）：换交互 / 离开页面时统一走这里。 */
function stopSceneTts() {
  realtimeTts.stop();
  stopHistoryTts();
  // 初始化介绍的口播也一起停：用户开口 / 发送时不该还念着开场白
  introTts.stop();
  disarmIntroVoiceRetry();
}

/**
 * 发送新消息（文字会话 / 语音确认发送共用 @send 出口）时立刻停掉正在进行的听播。
 * 同步停、不依赖 activeRequestSeq watcher —— 发出去的瞬间就安静。
 */
function sendMessage(payload?: Parameters<typeof sendChatMessage>[0]) {
  stopSceneTts();
  return sendChatMessage(payload);
}

/**
 * 按住说话 / 再次识别按下的瞬间停掉听播。此时录音刚开始、请求还没发出，
 * activeRequestSeq watcher 不会动 —— 但旧播报继续响会盖住用户对着麦克风说话，
 * 还会被录进 ASR 里，必须按下即停。
 */
function stopSceneTtsOnVoiceStart() {
  void duplex.stop();
  stopSceneTts();
}

/**
 * 本轮实时转写文本：录音期间逐字刷新，只长在顶部浮动条上，不进消息列表。
 * 与首页一致：不做占位气泡，实时文字走页面级 .voice-live 浮动条。
 */
const voiceTranscript = ref("");
/** 实时文字的实测高度（px）：两行封顶后是定值（含底部渐隐带），列表按它让位 */
const voiceLiveHeight = ref(0);
let voiceArrivalOrigin: VoiceMessageOrigin | null = null;
let cancelVoiceArrival: (() => void) | null = null;
/**
 * 「识别中」实时转写文字的出场闸门（文字铺在对话页顶部那一条上，不再是消息气泡）。
 * 从欢迎层起飞时先关上：这行文字要等中间图标飞进灵动岛、落位动效彻底收尾之后才出现，
 * 否则它会和图标动效叠在一起（看起来像被图标压住半截）。
 * 对话页里直接说话不经过起飞，保持 true 立即显示。
 */
const asrTipReady = ref(true);

/**
 * 实时文字的落点锚：上一轮登记过的那条提问（pinMessageId），
 * 取不到（或已不在当前会话里）就退回最后一条用户消息。
 * 拿不到锚点时（第一次提问 / 空会话）返回空串：没有可隐藏的旧提问。
 */
function resolveVoiceAnchorId() {
  const pinned = String(chatStore.pinMessageId || "");
  const messages = chatStore.messages || [];
  if (pinned && messages.some(item => String(item?.id ?? "") === pinned)) return pinned;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user" && !message.asrPending) return String(message.id || "");
  }
  return "";
}

/**
 * 「点击说话」语音链路（录音条 + 实时字幕）：与首页同一套实现。
 * 实时文字走页面级 .voice-live 浮动条（不进消息列表占位气泡），
 * 录音、识别、静音收尾、流式降级原生录音全在 hook 里。
 */
const {
  voiceQueryActive,
  voiceLevel,
  voiceSeconds,
  voiceFinishing,
  startVoiceQuery,
  stopVoiceQuery,
  cancelVoiceQuery,
  resetVoiceQuery,
} = useVoiceQuery({
  isHolding: () => voiceHoldActive.value,
  beginPlaceholder: () => {
    // 与首页一致：不插「识别中」占位气泡，实时文字由 .voice-live 浮动条承载。
    // 返回一个虚拟 id 让 hook 的 onPartial 守卫通过（partial 不回填气泡，而是写 voiceTranscript）；
    // 同时把「上一轮提问」登记为 pin 目标，消息列表据此隐藏它、把位置让给浮动条。
    const anchorId = resolveVoiceAnchorId();
    if (anchorId) {
      chatStore.setPinnedToBottom(true);
      chatStore.setPinMessage(anchorId);
      chatStore.setCapRoundAtTop(true);
    }
    return "__voice-floating__";
  },
  patchPlaceholder: (_id, text) => { voiceTranscript.value = text; },
  pinPlaceholder: () => {
    const anchorId = resolveVoiceAnchorId();
    if (anchorId) chatStore.pinMessageToTop(anchorId);
  },
  discardPlaceholder: () => { voiceTranscript.value = ""; },
  onBeforeSubmit: () => {
    voiceArrivalOrigin = readVoiceMessageOrigin(typeof document === "undefined"
      ? null : document.querySelector(".voice-live__text"));
  },
  submit: async text => {
    const origin = voiceArrivalOrigin;
    voiceArrivalOrigin = null;
    // 说完：先清浮动条文字，再走正常发送链路（提问由 sendQuickPrompt 落成正式气泡）
    voiceTranscript.value = "";
    sendQuickPrompt(text);
    const messageId = chatStore.pinMessageId;
    const requestSeq = chatStore.activeRequestSeq;
    await nextTick();
    await nextTick();
    if (!messageId || requestSeq !== chatStore.activeRequestSeq || typeof document === "undefined") return;
    const body = document.getElementById(chatMessageAnchorDomId(messageId))
      ?.querySelector<HTMLElement>(".ai-bubble-v2__body") || null;
    cancelVoiceArrival?.();
    cancelVoiceArrival = animateVoiceMessageArrival(body, origin);
  },
  // 开口前先掐掉正在播的回答，避免外放被麦克风收进 ASR
  onStart: async () => { await duplex.stop(); stopSceneTts(); },
});

/**
 * 实时文字随「录音中 + 起飞已落位」出现 / 消失：出现时开始量高，收起时让位归零。
 * 必须放在 useVoiceQuery 之后（getter 里要用到 voiceQueryActive）。
 */
watch(
  () => voiceQueryActive.value && asrTipReady.value,
  (visible) => {
    if (visible) {
      // 高度由共用字幕组件上报。
      return;
    }
    // 收起（取消 / 说完 / 离开页面）：清掉文字并收回列表让出的高度
    voiceTranscript.value = "";
    voiceLiveHeight.value = 0;
  },
  { flush: "post" },
);

// 「再次发起其他提问 / 切换会话 / 停止生成」时立刻停掉正在进行的听播（同首页）：
// activeRequestSeq 在新请求开始和取消/重置时都会变化，一个 watcher 兜底覆盖全部入口。
watch(() => chatStore.activeRequestSeq, () => {
  stopSceneTts();
});



/**
 * 作业指导是「核对卡顶到对话区最上方」的阅读方式，所以核对卡一旦置顶就不能再被流式追加拽走：
 * 关掉「贴底跟随」这件事只在 focusGuideStepCardAtTop 里做（见下），也就是真的把某张核对卡
 * 顶到对话区顶部时才关。
 *
 * 不能像以前那样「请求一开始就一律关掉」：发送时那次强制回底（scrollToBottom(true)）会因此作废
 * ——消息列表量 DOM 对齐时 pinned 已经是 false，回复只在可视区外面往下写，表现就是「回复不滚动」。
 * 用户自己滑到底部时，列表会重新上报 pinned（@pinned-change），跟随照旧。
 */
const {
  iconCopyImage,
  iconSaveImage,
  shareSheetVisible,
  shareSelectedIndexes,
  shareSuppressHighlight,
  sharePosterVisible,
  sharePosterDataUrl,
  sharePosterGenerating,
  shareSheetOptions,
  shareSelectAllDisabled,
  shareSelectedRoundCount,
  shareAllChecked,
  onShareClick,
  onShareSelectToggle,
  onShareSelectAll,
  closeShareSheet,
  onShareSheetOption,
  onCopyMessage,
  closeSharePosterModal,
  onSaveSharePoster,
  onCopySharePoster,
} = useChatShare(sharePosterWrap, chatScope);
const { badFeedbackSheetVisible, onFeedbackChange, onBadFeedbackConfirm, onBadFeedbackClose } = useChatFeedback(chatScope);

const { assistantNavigationPayload, assistantNavigationVisible, onAssistantNavigationOpen, onAssistantNavigationConfirm } = useAssistantNavigation(text => sendMessage({ text }), {
  // 进维修助理 / 配件助手是 pushWindow 开新 webview，本页不会 onHide：离开前先掐掉自动听播
  onLeavePage: () => realtimeTts.stopForSceneLeave(),
});

/**
 * 追问卡（COMPONENT scene=ask / type=slot）：与首页同一套口径。
 *
 * - 单题选择题由答题气泡内联渲染（AskSlotBlock），点选项直接当一次提问发出去；
 * - 多选 / 填空 / 多步骤表单在气泡里排不下，仍由页面弹底部抽屉（AiSlotDrawer）。
 */
const askSlotQueue = ref<AskSlotPayload[]>([]);
const askSlotDrawerVisible = ref(false);
const askSlotDrawerHeight = ref(0);

function onAskSlotOpen(slot: AskSlotPayload) {
  const incoming = Array.isArray(slot.slots) && slot.slots.length ? slot.slots : [slot];
  incoming.forEach((item) => {
    const existingIndex = askSlotQueue.value.findIndex(existing => existing.slot_name === item.slot_name);
    askSlotQueue.value = existingIndex < 0
      ? [...askSlotQueue.value, item]
      : askSlotQueue.value.map((existing, index) => index === existingIndex ? item : existing);
  });
  askSlotDrawerVisible.value = true;
}

function closeAskSlotDrawer() {
  askSlotDrawerVisible.value = false;
}

/** 抽屉高度量出来了：底部间距随之变化，贴一次底把内容抬到卡片上方 */
function onAskSlotDrawerHeightChange(height: number) {
  askSlotDrawerHeight.value = height;
  if (askSlotDrawerVisible.value && height > 0) nextTick(() => chatStore.scrollToBottom(true));
}

function onAskSlotSubmit(payload: AskSlotSubmitPayload) {
  closeAskSlotDrawer();
  askSlotQueue.value = [];
  sendAskSlotSelection(payload);
}

/** 内联选项点中：不本地改选中态，直接把这一项当成一次提问再发出去 */
function onAskSlotPick(payload: { slot: AskSlotPayload; option: AskSlotOption }) {
  sendAskSlotSelection({ slot: payload.slot, selectedOptions: [payload.option] });
}

const messageBottomInset = computed(() => {
  if (shareSheetVisible.value) return shareSheetBottomInset.value;
  // 追问抽屉贴底展开
  if (askSlotDrawerVisible.value && askSlotDrawerHeight.value > 0) {
    return `${askSlotDrawerHeight.value}px`;
  }
  // 步骤卡 / 追问卡贴底展开：列表底部既要让开卡片高度，也要留够把核对卡顶到对话区最上方的间距
  if (guideStepSheetVisible.value && guideStepSheetHeight.value > 0) {
    return `${Math.max(guideStepSheetHeight.value, guideStepCardSpace.value)}px`;
  }
  if (guideSuggestionSheetVisible.value && guideSuggestionSheetHeight.value > 0) {
    return `${guideSuggestionSheetHeight.value}px`;
  }
  // 导航、输入栏都是 fixed，列表要用 padding 把最后一条抬到它们上方
  if (showQuickPrompts.value) return `calc(${composerBottomInset.value} + 72rpx)`;
  return composerBottomInset.value;
});
const navOffsetStyle = computed(() => ({ bottom: composerDockOffset.value }));

/**
 * 把当前显示的那张核对卡（对话区的 .chat-box__card）顶到对话区最上方。
 * 步骤卡出现、翻页、卡片高度变化后都用它：卡片顶在上方才整张可见。
 *
 * keepPosition=true 是例外：点步骤条 / 左右滑动切步只是横向换一步看，
 * 视口原地不动（卡片重挂载后若再顶置，内容少的一步会往下跳、内容多的一步会往上跳）。
 * 只有「已经确认，进入下一步」这种往下推进的翻页才顶置。
 */
function focusGuideStepCardAtTop(payload?: { keepPosition?: boolean }) {
  if (payload?.keepPosition) return;
  // 顶成功了才关掉贴底跟随：卡片还没渲染出来（focusStepBlock 没命中）时保持跟随，
  // 否则流式回答会停在可视区外面，看着就是「回复不滚动」。
  const stepId = String(guideStepCardStepId.value || "").trim();
  if (stepId && chatStore.focusStepBlock(stepId)) chatStore.setPinnedToBottom(false);
}

/**
 * 自动弹层的延时：答案生成结束后再等 5s 再弹，避免答案刚出来就被浮层盖住。
 * 定时器必须放在页面层——生成结束时气泡正文会被整体卸载（见 ai-bubble-v2 的 hideBody），
 * 挂在卡片组件里的定时器会跟着组件一起销毁，卡片就永远等不到自动弹起。
 */
const AUTO_OPEN_DELAY_MS = 5000;
let autoOpenTimer: ReturnType<typeof setTimeout> | null = null;
let pendingAutoOpen: (() => void) | null = null;

function armAutoOpenTimer() {
  if (!pendingAutoOpen || autoOpenTimer) return;
  autoOpenTimer = setTimeout(() => {
    autoOpenTimer = null;
    const run = pendingAutoOpen;
    pendingAutoOpen = null;
    run?.();
  }, AUTO_OPEN_DELAY_MS);
}

/**
 * 自动弹层：生成中先挂起，等 loading 变 false 后再计时 5s。
 *
 * 排期时记下当前请求序号：这一轮被「停止生成 / 重新发送 / 切会话」作废后
 * （activeRequestSeq 会变，见 stores/modules/chat 的 nextRequestSeq / invalidateActiveRequest），
 * 到点也不再弹 —— 否则旧卡片会在新一轮对话上盖出来。只丢弃这一张卡片，不影响请求本身。
 */
function scheduleAutoOpen(open: () => void) {
  const requestSeq = chatStore.activeRequestSeq;
  pendingAutoOpen = () => {
    if (chatStore.activeRequestSeq !== requestSeq) return;
    open();
  };
  if (isLoading.value) return;
  armAutoOpenTimer();
}

watch(isLoading, (loading) => {
  if (!loading) armAutoOpenTimer();
});

function clearAutoOpenTimer() {
  if (autoOpenTimer) {
    clearTimeout(autoOpenTimer);
    autoOpenTimer = null;
  }
  pendingAutoOpen = null;
}

/**
 * 用户中断 / 重新发送 / 切换会话时立刻作废待弹的选项卡片（步骤卡 / 追问卡）：
 * activeRequestSeq 在新请求开始、取消（停止生成）、重置会话时都会变，
 * 一个 watcher 覆盖全部入口；这里只清「延时弹卡」的定时器，不碰在途请求 ——
 * 新一轮的卡片照旧由 scheduleAutoOpen 重新挂在生成结束之后。
 */
watch(() => chatStore.activeRequestSeq, () => {
  clearAutoOpenTimer();
});

/** 步骤卡片：单步是多轮追问（点一下直接发），多步选好后确认，统一按普通问题发送。 */
function onGuideStepOpen(payload: GuideStepPayload, auto = false) {
  // 自动弹起：等答案生成结束再延时；手动点卡片立即打开
  if (auto) {
    scheduleAutoOpen(() => openGuideStepSheet(payload));
    return;
  }
  openGuideStepSheet(payload);
}

/** 真正打开步骤卡白板（自动 / 手动共用） */
function openGuideStepSheet(payload: GuideStepPayload) {
  guideStepPayload.value = payload;
  guideStepRequestedIndex.value = 0;
  guideStepSheetVisible.value = true;
  // 这一轮的核对卡：按本轮第一步定位（每轮回答各带一套自己的卡，取最新那一轮）
  guideStepCardStepId.value = String(payload?.steps?.[0]?.id || "");
  // 步骤卡弹出：把这一步的核对卡滚到对话区顶部
  nextTick(() => focusGuideStepCardAtTop());
}

/**
 * 多步骤卡的回答不渲染气泡（见 ai-bubble-v2 的 hideBody），卡片组件也就不会挂载，
 * 它自己 onMounted 里的自动弹起不会触发 —— 自动弹起改在这里盯最后一条 AI 消息的 guide-step 块：
 * 出现即排期（生成结束后再等 5s，见 scheduleAutoOpen），同一张卡只弹一次。
 * 历史消息的块不带 auto_open，不会触发，也不会把历史卡片弹出来。
 *
 * 去重键必须是「消息 + 块」：块 id 是按内容生成的（guide-step-<标题>），
 * 同一个问题问两次会拿到一模一样的块 id，只用块 id 会把第二次的卡当成「已经弹过」，
 * 结果白板还停在上一次那张卡翻到的步骤上（下标、语音、滚动全错位）。
 */
/**
 * 多步骤卡改为气泡内联展示（标题 + 进度 + 步骤标题 + 讲解 + 确认问题 + A/B/C 选项），
 * 不再弹底部白板：白板里的「确认 / 拍照 / 输入框」三块能力都已经搬到卡片里。
 * 需要回退到白板时把这里改成 false。
 */
const INLINE_STEP_CARD = true;

const autoOpenedStepCardIds = new Set<string>();
watch(
  () => {
    const list = chatStore.messages;
    const last = list[list.length - 1];
    if (!last || last.role !== "ai") return null;
    const block = (last.blocks || []).find(item => item?.type === "guide-step" && item.payload?.auto_open === true);
    if (!block) return null;
    // 优先本地 id（消息一创建就有、不会中途变），服务端 messageId 兜底
    const messageKey = String(last.id || last.messageId || "");
    const blockKey = String(block.id || "");
    return { key: `${messageKey}::${blockKey}`, payload: block.payload as GuideStepPayload };
  },
  (current) => {
    // 内联卡片模式：卡片就在对话里，不再自动弹底部白板
    if (INLINE_STEP_CARD) return;
    if (!current || !current.key) return;
    // 键里带消息身份：块 id 撞车（同一个问题问两次）也不能被当成弹过
    if (autoOpenedStepCardIds.has(current.key)) return;
    autoOpenedStepCardIds.add(current.key);
    // 白板还开着：新卡一出现就立刻切到它（换内容 + 归零下标 + 滚动），
    // 别干等 5 秒还停在上一张卡的步骤上；白板本来就盖着，切内容不会影响「刚生成的答案」。
    if (guideStepSheetVisible.value) {
      openGuideStepSheet(current.payload);
      return;
    }
    scheduleAutoOpen(() => openGuideStepSheet(current.payload));
  },
);

function onGuideStepSubmit(query: string) {
  guideStepSheetVisible.value = false;
  sendQuickPrompt(query);
}

function onGuideStepHeightChange(height: number) {
  guideStepSheetHeight.value = height;
  // 卡片高度 / 底部间距刚生效，按当前步骤重新对齐到对话区顶部
  if (guideStepSheetVisible.value) nextTick(() => focusGuideStepCardAtTop());
}

/** 核对卡高度量出来了（底部间距跟着变），再对齐一次对话区顶部 */
function onGuideStepCardSpaceChange(space: number) {
  guideStepCardSpace.value = space;
  if (guideStepSheetVisible.value) nextTick(() => focusGuideStepCardAtTop());
}

/**
 * 步骤卡的附件按钮：选完不直接发送——收起步骤卡、把附件挂到输入栏并聚焦输入框，
 * 用户补一句说明或直接点发送，都走原来的对话发送链路。
 */
/**
 * 步骤卡片展开 / 翻页时，把这一步对应的核对卡（最新那一轮）顶到对话区顶部。
 * 切步第一时间关掉贴底跟随：换卡那帧旧卡卸载、新卡挂载会让内容高度变化，
 * 若还贴着底，content-grow 会把视口先拽到回复末尾「向下滚一下」，再被顶到顶拉回来；
 * 用户主动切步就是要看这一步，跟随理应先让位。
 */
function onGuideStepChange(step: GuideStepItem | null) {
  const stepId = String(step?.id || "").trim();
  if (!stepId) return;
  const steps = guideStepPayload.value?.steps || [];
  const index = steps.findIndex(item => String(item?.id || "") === stepId);
  if (index >= 0) guideStepCardStepId.value = stepId;
  chatStore.setPinnedToBottom(false);
  nextTick(() => focusGuideStepCardAtTop());
}

/**
 * 按 step_id 回溯这次点击所属那一轮的步骤数据（气泡里的 guide-step）。
 * 点核对卡时「当前这轮」不一定在 guideStepPayload 里（历史会话不带 auto_open、
 * 或用户没点开过「操作步骤」入口），所以从消息里按 step_id 反查，取最后一条匹配的。
 */
function resolveGuidePayload(stepId: string): GuideStepPayload | null {
  const id = String(stepId || "").trim();
  for (let index = chatStore.messages.length - 1; index >= 0; index -= 1) {
    const blocks = chatStore.messages[index]?.blocks || [];
    for (const block of blocks) {
      if (block?.type !== "guide-step") continue;
      const steps = Array.isArray(block.payload?.steps) ? block.payload.steps as GuideStepItem[] : [];
      if (!id || steps.some(step => String(step?.id || "") === id)) return block.payload as GuideStepPayload;
    }
  }
  return null;
}

/**
 * 点核对卡上的步骤条某一段：切到该步（1 起），并把底部步骤白板打开到同一步
 * （参考任务协同多步骤卡的「上一题/下一题」随意切换）。
 * 步骤数据优先用「当前这轮」，取不到就按 step_id 回溯；再取不到就只切核对卡。
 */
function onGuideCheckStepSelect(payload: GuideStepSelectEvent) {
  const target = Math.max(1, Math.round(Number(payload?.index) || 1));
  const resolved = resolveGuidePayload(payload?.stepId || "") || guideStepPayload.value;
  const steps = (resolved?.steps || []) as GuideStepItem[];
  if (!steps.length) return;
  guideStepPayload.value = resolved as GuideStepPayload;
  const index = Math.min(target, steps.length) - 1;
  // 先把核对卡切过去：按点击那一段的步骤 id 定位（同一份指导重复触发时切最新那一轮）
  const nextStepId = String(steps[index]?.id || payload?.stepId || "");
  // 真换了步骤才停旧语音：新一步的卡挂载后会按翻页标记接着播（见 GuideCheckBlock 的 onMounted）；
  // 目标步和当前步是同一个时卡不会重挂载，停了就再也起不来，所以这里保持原语音
  if (nextStepId && nextStepId !== String(guideStepCardStepId.value || "")) realtimeTts.stop();
  guideStepCardStepId.value = nextStepId;
  guideStepRequestedIndex.value = index;
  // 切步先关贴底跟随：关晚了换卡那帧 content-grow 会把视口先拽到回复末尾。
  // 点步骤条是横向换一步看，卡片重挂载后不顶置（卡片带 keepPosition，见 focusGuideStepCardAtTop），
  // 视口保持在原地；只有「已经确认，进入下一步」的翻页才会顶到对话区顶部。
  chatStore.setPinnedToBottom(false);
  // 内联卡片模式：卡片自己翻页，只切对话里那张卡，不弹白板
  if (INLINE_STEP_CARD) return;
  guideStepSheetVisible.value = true;
  // 白板已展开时 stepIndex 可能没变化（比如又切回上一步），用方法兜底再切一次
  nextTick(() => guideStepSheetRef.value?.goToStep(index));
}

/**
 * 点击追问后先移除它所属回答的追问列表，再按普通问题走完整发送链路。
 * 开场引导卡（guide-lead）点选后**不做任何改动**：卡片保留在对话上下文里
 * （选项仍可点），既不隐藏也不转只读态——它作为「选择机型」的常驻入口，
 * 每一轮对话都留在消息列表中。只对 suggestion / guide-suggestion 的
 * suggestion 块维持原逻辑（点选后移除该块）。
 */
function onGuideSuggestionTap(suggestion: string, messageIndex: number) {
  const message = chatStore.messages[messageIndex];
  if (message?.role === "ai" && Array.isArray(message.blocks)) {
    const blockIndex = message.blocks.findIndex(block => block.type === "suggestion");
    if (blockIndex >= 0) message.blocks.splice(blockIndex, 1);
  }
  sendQuickPrompt(suggestion);
}

/**
 * 多轮追问卡（COMPONENT scene=guide / type=suggestion）：options 是并行分支，
 * 点哪一项就把那一项作为下一轮提问发出去（与按顺序推进的步骤卡区分开）。
 */
const guideSuggestionPayload = ref<GuideSuggestionPayload | null>(null);
const guideSuggestionSheetVisible = ref(false);
/** 追问卡实时高度（px）：同步骤卡，展开时给列表底部让位 */
const guideSuggestionSheetHeight = ref(0);

function onGuideSuggestionOpen(payload: GuideSuggestionPayload, auto = false) {
  // 自动弹起：等答案生成结束再延时；手动点文本立即打开
  if (auto) {
    scheduleAutoOpen(() => openGuideSuggestionSheet(payload));
    return;
  }
  openGuideSuggestionSheet(payload);
}

function openGuideSuggestionSheet(payload: GuideSuggestionPayload) {
  guideSuggestionPayload.value = payload;
  guideSuggestionSheetVisible.value = true;
}

function onGuideSuggestionSubmit(query: string) {
  guideSuggestionSheetVisible.value = false;
  sendQuickPrompt(query);
}

function onGuideSuggestionHeightChange(height: number) {
  guideSuggestionSheetHeight.value = height;
}

/**
 * 这条消息正在播报的步骤：多步骤卡的回答只播当前这一步，
 * 翻页后同一条消息换了步骤，点播报要念新的一步（不是把 5 步全念一遍）。
 */
function resolveActiveStepId(msg: UiChatMessage | undefined) {
  const cards = (msg?.blocks || []).filter(block => block?.type === "guide-check");
  if (!cards.length) return "";
  const current = String(guideStepCardStepId.value || "");
  if (current && cards.some(card => String(card.payload?.step_id || "") === current)) return current;
  return String(cards[0]?.payload?.step_id || "");
}

/** 新生成消息实时播放，历史消息播放已合成的整段语音。 */
function onTtsClick(index: number, textOverride = "") {
  const msg = chatStore.messages[index];
  // 初始化 mock 消息：没有服务端 id，走开场白那套 plain tts
  if (msg?.mockSpeech) {
    toggleMockIntroTts(msg);
    return;
  }
  const messageId = msg?.messageId;
  if (messageId == null || msg?.sessionId == null) return;
  // 小结这类「要念的文本不在消息正文里」的播报用独立判重键，免得和步骤播报互相停
  const stepId = textOverride ? "summary" : resolveActiveStepId(msg);

  // 同一目标再点一次 = 停止；换了步骤（卡片翻页）不算重复点击
  const sameRealtimeTarget = realtimeTts.playingMessageId.value === messageId
    && String(realtimeTts.playingStepId.value || "") === stepId;
  if (sameRealtimeTarget) {
    realtimeTts.stop();
    return;
  }
  if (historyTtsMessageId.value === messageId && !stepId) {
    stopHistoryTts();
    return;
  }

  realtimeTts.stop();
  stopHistoryTts();
  if (duplexActive.value || duplexStarting.value || msg.ttsPlaybackMode === "realtime") {
    void realtimeTts.togglePlay(msg, stepId, textOverride);
    return;
  }
  void onHistoryTtsClick(index);
}

/** 已自动播报过核对卡的消息 id：同一条消息只自动播一次 */
const autoSpokenCheckMessageIds = new Set<string>();

/**
 * 核对卡（guide-check）渲染出来就自动播报（不等底部步骤卡弹出）：
 * 监听最后一条 AI 消息「生成中 → 生成完」的瞬间，只有这一刻满足「气泡正文为空 + 带核对卡」才播一次。
 * 历史加载的消息直接就是 done、没有 loading 过渡，不会被误触发；
 * 播报文本走 realtimeTts.togglePlay → extractAnswerText 里的核对卡（标题 + 步骤正文）兜底。
 */
watch(
  () => {
    const list = chatStore.messages;
    const last = list[list.length - 1];
    if (!last || last.role !== "ai") return "";
    return `${String(last.id)}:${last.loading ? "loading" : "done"}`;
  },
  (state, prev) => {
    if (!prev?.endsWith(":loading") || !state.endsWith(":done")) return;
    const list = chatStore.messages;
    const last = list[list.length - 1];
    if (!last || last.role !== "ai" || !last.ttsEnabled) return;
    const blocks = last.blocks || [];
    if (!blocks.some(block => block?.type === "guide-check")) return;
    // 分步骤卡消息：播报归卡片管（念当前步骤），speechText 是老师傅导语（新手模式应忽略），
    // 不能按「有播报稿就不播」短路；无步骤卡时才按 speechText 判断。
    if (last.speechText && !blocks.some(block => block?.type === "guide-check" || block?.type === "guide-step")) return;
    // answer 正文已有内容时走 onAiAnswerDelta 的流式听播，这里不重复播
    if (blocks.some(block => block?.type === "answer" && String(block.payload?.content || "").trim())) return;
    const key = String(last.messageId ?? last.id);
    if (autoSpokenCheckMessageIds.has(key)) return;
    autoSpokenCheckMessageIds.add(key);
    // 只播当前这一步（默认第一步）：不传 stepId 会把多步骤卡的每一张核对卡
    // 标题+正文全部拼在一起念（见 useRealtimeTts 的 extractAnswerText），
    // 与手动点播报只念当前步骤的口径不一致，表现为「第一次播报内容比手动点击长一大截」。
    // 语音播报总开关关掉：核对卡出来后不再自动念
    if (!settingsStore.autoTtsEnabled) return;
    // 新消息落列时把「当前步骤」归一到这条消息的第一步：内联卡片模式（INLINE_STEP_CARD）
    // 不会走 openGuideStepSheet 重置 guideStepCardStepId，全局会残留上一条消息翻页到的步骤
    // （如第 4 步），resolveActiveStepId 据此误播到第 4 步、而 UI 默认显示第 1 步 —— 错位。
    // 用户主动翻页（onGuideStepChange）仍会更新它，同一条消息的手动播报不受影响。
    const checkCards = blocks.filter(block => block?.type === "guide-check");
    if (checkCards.length) guideStepCardStepId.value = String(checkCards[0]?.payload?.step_id || "");
    void realtimeTts.togglePlay(last, resolveActiveStepId(last));
  },
);

const localizedQuickPrompts = computed(() => chatStore.quickPrompts.map(item => t(item)));
/** 有 greeting 或有推荐问题时才渲染引导区（接口没给就走纯聊天界面） */
const hasGuideWelcome = computed(() => Boolean(guideGreeting.value) || guideQuestions.value.length > 0);
const showSceneWelcome = computed(() => (
  !messages.value.length && !isSessionSwitching.value && !guideWelcomeLoading.value && hasGuideWelcome.value
));

watch(() => chatStore.messages.length, (length) => {
  // 会话里已经有内容（历史会话 / 推荐页带过来的问题 / 语音占位气泡）：不再停在欢迎层
  if (length) enterChatNow();
  void nextTick(() => chatStore.scrollToBottom());
});

watch(shareSheetVisible, async (visible) => {
  if (!visible) {
    shareSheetBottomInset.value = "";
    return;
  }

  await nextTick();
  uni.createSelectorQuery()
    .select(".share-sheet")
    .boundingClientRect((rect) => {
      const height = Array.isArray(rect) ? rect[0]?.height : rect?.height;
      shareSheetBottomInset.value = height ? `${height}px` : "";
    })
    .exec();
});

function onWelcomeDuplexToggle() {
  duplex.toggle();
  markWelcomeDone();
  void goToChat({ holdMs: 0 });
}

/**
 * 欢迎层「点击说话」：起飞的同时把语音会话跑起来，
 * 用户在飞行动画里开口也不会丢（ready 前的音频由会话自己缓存）。
 */
async function onWelcomeStart() {
  markWelcomeDone();
  // 起飞前先关上「识别中」文字：语音链路是异步的，慢一点就会抢在动效前面冒出文字
  asrTipReady.value = false;
  const recording = startVoiceQuery();
  // goToChat 在 logo 落位、动效收尾后才 resolve，此时再放行实时文字
  await goToChat({ holdMs: WELCOME_LISTEN_HOLD_MS });
  asrTipReady.value = true;
  await recording;
}

/** 欢迎层「键盘」：同一套抛物线把 logo 送上去，落位后再聚焦输入框（键盘由此弹出） */
async function onWelcomeText() {
  markWelcomeDone();
  await goToChat();
  chatInputRef.value?.focusTextInput?.();
}

function startNewConversation() {
  // 已经是一轮空白会话就别再重置了，重复点击给个明确反馈
  if (!chatStore.messages.length && !chatStore.aiSessionId) {
    uni.showToast({ title: t("already-new-conversation"), icon: "none" });
    return;
  }
  // 正在生成时切走：先掐掉在途请求，否则回包会继续往新会话里写
  cancelActiveStream();
  chatStore.resetConversation();
  // 待填的追问属于上一轮，跟着一起清掉
  askSlotQueue.value = [];
  askSlotDrawerVisible.value = false;
  askSlotDrawerHeight.value = 0;
  nextTick(() => chatStore.scrollToBottom(true));
  // 新对话重新回到整屏欢迎层（与刚进页面一致）
  backToWelcome();
}

function onBack() {
  backFromScene();
}

/* ---------------- 遥控器（Android TV / 蓝牙遥控器） ---------------- */

/**
 * 遥控器接管开关：本页可见且没有浮层挡住时才注册（与首页同一套时序）。
 * 注册成功后原生侧会拦截遥控器按键（含返回键），被压栈 / 卸载必须注销，
 * 所以初值给 false，跟着下面的 onShow / onHide / onUnload 走。
 */
const remoteKeyActive = ref(false);
/**
 * 本页是否被站内路由压栈隐藏（onHide 置 true，onShow 置回 false）。
 *
 * 「页面重新可见 / 原生 resume」是全局信号，页面栈里**所有**页面都会收到：本页如果在
 * 首页之上（首页 → 作业指导），关掉容器回来时首页也会收到 visibilitychange，
 * 两页同时把遥控器接管抢回来，音量键被各接一次 —— 一次语音输入起两轮，播报播两段。
 * 被压栈时 onHide 必定触发，标记为 true，兜底逻辑据此把自己排除掉。
 */
let pagePushedAway = false;
/** 连按保护：startVoiceQuery 起手要先等双工释放，这段时间 voiceQueryActive 还是 false，挡住第二次 */
let remoteKeyStarting = false;

/**
 * 遥控器音量加 / 音量减 / 静音键 = 输入栏的「点击说话」：
 * - 欢迎层：起飞进对话并同时起一轮录音（与点按钮同一时序）；
 * - 对话态：直接起一轮录音，说完静音自动收尾；
 * - 已在录音：再按一次 = 说完了（等同录音条上的 ↑ 发送）；
 * - 生成中 / 双工模式：不抢，交给原链路。
 */
function onRemoteKeyConfirm() {
  if (voiceQueryActive.value) {
    // stopVoiceQuery 自带「正在收尾就不重复发 finish」的保护
    stopVoiceQuery();
    return;
  }
  if (remoteKeyStarting || isLoading.value || duplexActive.value) return;
  remoteKeyStarting = true;
  const starting = pageStage.value === "welcome" ? onWelcomeStart() : startVoiceQuery();
  void Promise.resolve(starting).finally(() => {
    remoteKeyStarting = false;
  });
}

/** 遥控器返回键：注册后原生不再处理返回键，必须自己给退路（录音中先取消这一轮） */
function onRemoteKeyBack() {
  if (voiceQueryActive.value) {
    cancelVoiceQuery();
    return;
  }
  onBack();
}

const remoteKey = useRemoteKey({
  enabled: computed(() => remoteKeyActive.value && !shareSheetVisible.value),
  onConfirm: onRemoteKeyConfirm,
  onBack: onRemoteKeyBack,
});

/**
 * 从容器（甘特离线包 / 场景窗口）回到本页时，重新打开遥控器接管并重建原生监听。
 *
 * 只把开关置回 true 不够：安卓用 openH5Container 打开容器时**不经过 uni 路由**，
 * onHide 不会触发，开关一直是 true —— 赋同样的值不产生变化，`useRemoteKey` 内部的
 * watch 不会 fire，而原生侧监听在容器切换后已经失效。所以这里必须显式 sync()，
 * 把「订阅 + 注册」重建一遍，否则回来之后音量键（语音输入）就再也注册不回来。
 */
function restoreRemoteKey(source: string) {
  const changed = !remoteKeyActive.value;
  remoteKeyActive.value = true;
  logger.info("恢复遥控器接管", { source, changed });
  void remoteKey.sync(source);
}

/**
 * 只有本页确实在前台时才把遥控器接管抢回来。
 *
 * 可见性 / resume 是全局事件，被压栈的页面同样收得到（见 pagePushedAway 的说明）：
 * 不加这道门，栈顶页面关掉容器回来时，压栈的首页会一起恢复注册，
 * 音量键被两页重复接住 —— 一次语音输入起两轮，播报播两段。
 * 真正回到本页时 onShow 会把 remoteKeyActive 置 true，不依赖这里。
 */
function restoreRemoteKeyIfActive(source: string) {
  if (pagePushedAway) {
    logger.debug("本页已被压栈，跳过遥控器恢复", { source });
    return;
  }
  restoreRemoteKey(source);
}

/**
 * 页面重新可见 = 上层容器已经关掉。安卓容器切换不保证走 onShow，也不一定推原生 resume，
 * 可见性变化 + window.focus（hook 内部已接）是这条路径上最可靠的信号。
 */
function handleHostVisible() {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  // 用 IfActive：本页若只是被压栈（更上层的页面在看），不能跟着抢遥控器
  restoreRemoteKeyIfActive("visibilitychange");
}

/**
 * 右上角房子按钮「返回主页」：调用宿主原生 goHome 回 App 首页
 * （宿主没有这个 JSAPI 时依次退到 popWindow、history.back），
 * 回首页前的游客态清理见 utils/exit-mini-program。
 */
function onGoHome() {
  exitMiniProgram("goHome");
}

/**
 * 长按顶部三角图标 5 秒：回到首页初始「你好三一」页。
 * 首页本身是「初始页 / 对话页」两个态（pageStage）：清掉「欢迎页已完成」标记后重载首页，
 * 首页 onLoad 的 syncPageStage 才会落到 welcome 态（否则会因标记残留 / 旧实例仍停在对话态）。
 */
function onRestartToStart() {
  try {
    uni.removeStorageSync(AI_ASK_WELCOME_DONE_KEY);
  } catch (error) {
    logger.warn("failed to clear welcome flag", error);
  }
  uni.redirectTo({ url: "/pages/index/index" });
}

/**
 * 历史抽屉分页取数。z-paging 每翻一页回调一次，实现落在 sessionStore 里。
 */
function getAISessionList(pageNo = 1, pageSize = 20) {
  return sessionStore.loadSessions(pageNo, pageSize);
}

function toggleQuickList(show: boolean) {
  if (chatStore.messages.length > 0 && show) return;
  chatStore.showQuickList = show;
}

async function openLocalHistory(id: string | number, force = false) {
  if (!force && String(chatStore.aiSessionId) === String(id) && chatStore.messages.length) return;
  cancelActiveStream();
  // 打开历史会话是「直接进对话」，不播欢迎层的起飞动画
  enterChatNow();
  chatStore.showQuickPrompts = false;
  chatStore.showQuickList = false;
  chatStore.messages = [];
  sessionStore.isSessionSwitching = true;
  chatStore.aiSessionId = id;
  try {
    await sessionStore.loadHistory(id, chatStore);
  } catch (error) {
    logger.error("caught error", error);
    uni.showToast({ title: t("load-history-failed"), icon: "none" });
  } finally {
    sessionStore.isSessionSwitching = false;
  }
}

function onSessionClick(session: { sessionId?: string | number; id?: string | number; inputs?: Record<string, unknown> }) {
  const id = getSessionId(session);
  if (!id) return;
  if (navigateToSessionScene(session, "GUIDE")) return;
  if (String(chatStore.aiSessionId) === String(id)) return;
  void openLocalHistory(id);
}

/**
 * 删除 / 批量删除的二次确认已经由历史抽屉里的自定义弹窗完成（ai-chat-header 的
 * history-delete-confirm → confirmDelete），这里只负责执行删除，不再弹 uni.showModal。
 */
async function onSessionDelete(session: { id?: string | number }) {
  const id = session?.id;
  if (!id) return;
  try {
    await sessionStore.removeSession(id);
    await chatHeader.value?.reloadSessions?.();
    if (String(chatStore.aiSessionId) === String(id)) chatStore.resetConversation();
    uni.showToast({ title: t("delete-success"), icon: "none" });
  } catch (error) {
    logger.error("caught error", error);
    uni.showToast({ title: t("delete-failed"), icon: "none" });
  }
}

async function onSessionDeleteBatch(ids: Array<string | number>) {
  const uniqueIds = Array.from(new Set((ids || []).map(id => String(id))));
  if (!uniqueIds.length) return;
  try {
    const result = await sessionStore.removeSessions(uniqueIds);
    await chatHeader.value?.reloadSessions?.();
    // 只有当前会话确实删掉了才清空：部分失败时它可能还在 failed 里
    const currentId = String(chatStore.aiSessionId || "");
    const failedIds = (result?.failed || []).map(id => String(id));
    if (currentId && uniqueIds.includes(currentId) && !failedIds.includes(currentId)) {
      chatStore.resetConversation();
    }
    uni.showToast({ title: t("delete-success"), icon: "none" });
  } catch (error) {
    logger.error("caught error", error);
    uni.showToast({ title: t("batch-delete-failed"), icon: "none" });
  }
}

async function onSessionRename(session: { id?: string | number; name?: string }) {
  const id = session?.id;
  const name = (session?.name || "").trim();
  if (!id || !name) return;
  try {
    await sessionStore.renameSession(id, name);
    uni.showToast({ title: t("rename-success"), icon: "none" });
  } catch (error) {
    logger.error("caught error", error);
    uni.showToast({ title: t("rename-failed"), icon: "none" });
  }
}

async function loadAwakeningPrompt() {
  if (!userStore.visitorRole || userStore.awakeningPrompt) return;
  chatStore.awakeningLoading = true;
  try {
    userStore.setAwakeningPrompt(await getTodayAwakeningPrompt() ?? null);
  } catch (error) {
    logger.warn("failed to load awakening prompt", error);
    userStore.setAwakeningPrompt(null);
  } finally {
    chatStore.awakeningLoading = false;
  }
}

/**
 * 一键回到底部（与首页一致）：没贴底时出现，回到底部（含发送后强制贴底）自动消失。
 * 分享选择态、贴底卡片（步骤卡 / 建议卡）展开时不显示，避免和这些浮层抢位置。
 */
const showScrollToBottom = computed(
  () =>
    !shareSheetVisible.value
    && !guideStepSheetVisible.value
    && !guideSuggestionSheetVisible.value
    && !askSlotDrawerVisible.value
    && !pinnedToBottom.value
    && (messages.value?.length || 0) > 0,
);

function onScrollToBottomTap() {
  // 落点是「真末尾」（含最后一条消息的操作栏 / 参考来源），不能用 scrollToBottom：
  // 本页开着 stopAtReplyEnd，那条落点会把尾部操作栏留在输入栏下面，看起来没到底
  chatStore.jumpToBottom();
}

/**
 * 内容长高后的贴底跟随（消息列表 ResizeObserver 回调）。
 *
 * 打字机逐字增长会让正文每 40ms 变一次高度，而消息列表每收到一次 content-grow 就会
 * 走一遍 scrollToBottom → replyEndToken → alignToReplyEnd（内含 150/450/900ms 三次补量），
 * 一秒几十次滚动对齐既费 DOM 查询又容易和「提问顶到头部下沿」的垫白互相拉扯。
 * 这里做 100ms 节流：跟手程度不受影响，滚动对齐频率降到每秒 10 次以内。
 */
const CONTENT_GROW_THROTTLE_MS = 100;
let contentGrowTimer: ReturnType<typeof setTimeout> | null = null;
/** 节流窗口内又被撑高过：窗口结束时补一次，保证最后一次贴底不会被丢掉 */
let contentGrowPending = false;
function onContentGrow() {
  if (contentGrowTimer) {
    contentGrowPending = true;
    return;
  }
  contentGrowTimer = setTimeout(() => {
    contentGrowTimer = null;
    void chatStore.scrollToBottom();
    if (contentGrowPending) {
      contentGrowPending = false;
      onContentGrow();
    }
  }, CONTENT_GROW_THROTTLE_MS);
}
onUnmounted(() => {
  contentGrowPending = false;
  if (!contentGrowTimer) return;
  clearTimeout(contentGrowTimer);
  contentGrowTimer = null;
});

/**
 * 消息列表上报贴底状态，不能直接绑 setPinnedToBottom：
 * 用户自己滑回底部时要把本轮的「提问封顶」一起撤掉，
 * 否则下一帧内容长高，对齐又会把视图拽回提问那边（表现为「滑到底又弹回去」）。
 */
function onPinnedChange(pinned: boolean) {
  chatStore.setPinnedToBottom(pinned);
  // 封顶模式下「滚到底」就是回到本轮提问的落点，撤封顶会把视图再拽回顶部（见首页同函数）
  if (pinned && chatStore.capRoundAtTop) return;
  if (pinned) chatStore.setCapRoundAtTop(false);
}

async function onScrollTop() {
  if (!chatStore.aiSessionId) return;
  try {
    await sessionStore.loadMoreHistory(chatStore);
  } catch (error) {
    logger.error("failed to load more history", error);
    uni.showToast({ title: t("load-history-failed"), icon: "none" });
  }
}

/** query 值解码：uni 一般已解码，H5 直开 URL / 宿主拼参时可能还是编码态，这里兜一次 */
function decodeQueryValue(value: string) {
  const text = String(value || "").trim();
  if (!/%[0-9A-F]{2}/i.test(text)) return text;
  try {
    return decodeURIComponent(text).trim();
  }
  catch {
    return text;
  }
}

/** 从 onLoad options 或当前 URL 里取一个 query 参数 */
function readQueryValue(options: Record<string, unknown> | null | undefined, key: string) {
  const raw = options?.[key];
  if (raw != null && String(raw).trim()) return decodeQueryValue(String(raw));

  if (typeof location === "undefined") return "";
  const search = new URLSearchParams(location.search || "");
  const fromSearch = search.get(key);
  if (fromSearch) return decodeQueryValue(fromSearch);
  const hash = String(location.hash || "");
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  return query ? decodeQueryValue(new URLSearchParams(query).get(key) || "") : "";
}

/** 推荐页带过来的上下文：机型 + 两轮经验（决定待机态拉哪一套文案） */
function readGuideRecommendContext(options?: Record<string, unknown> | null) {
  return {
    deviceModel: readQueryValue(options, "deviceModel"),
    experience: readQueryValue(options, "experience"),
    modelExperience: readQueryValue(options, "modelExperience"),
  };
}

/**
 * 待机态动态文案：GET /recommended-questions/guide（greeting + questions）。
 * 机型 / 经验缺一个就不发请求，引导区不展示（例如从用户中心直接进来）。
 */
async function loadGuideRecommend() {
  const { deviceModel, experience, modelExperience } = guideRecommendContext.value;
  if (!deviceModel || !experience) return;

  guideWelcomeLoading.value = true;
  try {
    const data = await getRecommendedGuideQuestions({
      deviceModel,
      experience,
      ...(modelExperience ? { modelExperience } : {}),
      count: GUIDE_WELCOME_QUESTION_COUNT,
      offset: 0,
    });
    guideGreeting.value = String(data?.greeting || "").trim();
    guideQuestions.value = (Array.isArray(data?.questions) ? data.questions : [])
      .map(item => String(item || "").trim())
      .filter(Boolean);
  }
  catch (error) {
    logger.warn("failed to load guide recommended questions", error);
  }
  finally {
    guideWelcomeLoading.value = false;
  }
}

/** 等 `/settings` 决定纯净模式的上限（ms）：超时先放行欢迎层，避免整页一直空着 */
const WELCOME_DECISION_TIMEOUT_MS = 800;

/**
 * 欢迎层的渲染闸门：设置（纯净模式）没拉回来之前先不铺整屏欢迎层。
 *
 * 非纯净模式要直接进自我介绍（mock 内容直接落消息），先铺一层「Hey,SANI」再跳会明显闪一下；
 * 而纯净模式到底开没开取决于 `/settings`，不能凭首帧的默认值拍板，所以整层等这个标记落地再渲染。
 */
const welcomeDecisionReady = ref(false);

/**
 * 初始化自我介绍：只在「新开一轮会话」时触发（打开历史会话不走）。
 *
 * 现在**不走介绍接口**：直接取 `mock/init-intro` 里的内容，落成一条 AI 消息。
 * 非纯净模式下**不停留欢迎层**：进来就直接是对话页 + 自我介绍（走助手胶囊、语音输入这些入口跳过来时，
 * 先铺一帧「Hey,SANI」再切走会明显闪一下）。用户提问气泡不显示。
 *
 * - 纯净模式保留原逻辑：什么都不出，停在欢迎层等用户开口；
 * - 消息列表里已经有内容（用户已经自己开口）：mock 不插队，只把页面切到对话态；
 * - mock 里原本就没有 tips（「正在思考」这类过程提示），这里再兜一道，别的对话的 tips 照常显示；
 * - 语种按 `header.Lang` 取；guide 只有一套文案（中英文各一份），task 是三套随机挑一套。
 */
function showInitIntro() {
  const start = () => {
    welcomeDecisionReady.value = true;
    if (pureMode.value) return;
    // 一次取齐「渲染用 blocks + 口播文本」，task 的随机套数在这里定下来，后面不再换
    const intro = getInitIntroContent("guide", String(systemStore.header?.Lang || ""));
    const blocks = intro.blocks;
    if (!blocks.length) return;
    const messageId = `ai-intro-${Date.now()}`;
    // 用户已经自己开口：不再插这条 mock（否则会插到他的提问之后）
    if (!chatStore.messages.length) {
      chatStore.messages.push({
        id: messageId,
        role: "ai",
        content: "",
        // 初始化这轮没有流式过程，tips 一律不落
        blocks: blocks.filter(block => block.type !== "tips"),
        loading: false,
        interrupted: false,
        sessionId: null,
        // 纯前端 mock：没有服务端消息 id，点播报走 plain tts（见 toggleMockIntroTts）
        messageId: null,
        ttsEnabled: true,
        // Voice 文案单独带在消息上：task 的口播与气泡正文不是同一段话
        mockSpeech: intro.speech,
        processStatus: { phase: "succeeded" },
      });
    }
    // 不走欢迎层的起飞动画，直接切到对话页（onLoad 里同步执行，首帧就是自我介绍）
    enterChatNow();
    /**
     * 开场白跟着念出来：guide 念引导卡正文，task 念这套文案的 Voice 文本。
     * 必须等这一拍落定再开口：onLoad 里的 resetConversation() 会改一次 activeRequestSeq，
     * 它对应的 watch（stopSceneTts → introTts.stop）是在下一个微任务里跑的 ——
     * 口播若在这里同步发起，刚发出的 speech/tts/v2/stream 会被那一拍立刻 abort，
     * Network 里就是一串「已取消」的 stream，口播一声不出。
     */
    void nextTick(() => speakInitIntro(intro.speech, messageId));
  };
  // 设置由 App.vue 异步拉取（不 await 首屏），进页面时纯净模式可能还没落地；
  // 没落地就等它回来再判断，否则纯净模式会被当成关闭。闸门挡住欢迎层，避免先闪一下。
  if (settingsStore.loaded) {
    start();
    return;
  }
  // 等 `/settings` 不能无限等：超时先把欢迎层放出来，别让整页一直空着。
  const timer = setTimeout(() => {
    welcomeDecisionReady.value = true;
  }, WELCOME_DECISION_TIMEOUT_MS);
  void settingsStore.load().then(() => {
    clearTimeout(timer);
    start();
  });
}

/** 进入即起一轮干净会话（返回首页再进会重新开一轮）；发送场景由 useChatSend 固定为 GUIDE。 */
onLoad((options) => {
  syncWindowHeight();
  const sessionId = readSessionIdFromOptions(options) || peekPendingHistorySession("GUIDE");
  if (sessionId) {
    // 历史会话不走初始化内容：欢迎层的闸门直接放开（这里本来就 enterChatNow，不会铺欢迎层）
    welcomeDecisionReady.value = true;
    void openLocalHistory(consumePendingHistorySession("GUIDE") || sessionId, true);
    return;
  }
  // 进入即起一轮干净会话（返回首页再进会重新开一轮）；发送场景由 useChatSend 固定为 GUIDE。
  chatStore.resetConversation();
  chatStore.showQuickPrompts = false;
  chatStore.showQuickList = false;
  // 每次进入保留欢迎首页；纯净模式只在开始对话后显示顶部菜单。
  guideRecommendContext.value = readGuideRecommendContext(options);
  void loadGuideRecommend();
  // 新会话先让 AI 自我介绍（历史会话上面已经 return，不会重复出内容）。
  showInitIntro();
});

onMounted(() => {
  syncWindowHeight();
  loadAwakeningPrompt();
  // 安卓离线包（openH5Container）关容器回来时既不一定走 onShow、也不一定收到原生 resume，
  // 可见性变化是遥控器接管恢复的唯一稳定信号
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", handleHostVisible);
});

onShow(() => {
  syncWindowHeight();
  // 回到本页：解除「被压栈」标记，可见性 / resume 兜底重新对本页生效
  pagePushedAway = false;
  // 页面可见才接管遥控器：注册后原生会拦截按键（含返回键），压在栈里时必须放回去。
  // 这里只改开关：useRemoteKey 内部 onShow 会 sync 一次，不必重复注册。
  remoteKeyActive.value = true;
  const sessionId = consumePendingHistorySession("GUIDE");
  if (sessionId) void openLocalHistory(sessionId, true);
});

/**
 * 原生 resume：本页打开的场景页是独立 webview（pushWindow），关窗回来时本页一直在，
 * 不一定会走 onShow。这里补一次待打开会话的消费，重复调用有 peek 判空，安全；
 * 遥控器接管一并恢复（含重建原生注册）。
 */
const stopNativeResume = onNativeEvent("resume", () => {
  // 用 IfActive：resume 是全局事件，被压栈的页面（首页）也会收到
  restoreRemoteKeyIfActive("resume");
  const sessionId = consumePendingHistorySession("GUIDE");
  if (sessionId) void openLocalHistory(sessionId, true);
});

// 离开页面时停止听播：navigateTo 进入别的页面时本页只是被压栈隐藏、组件并不卸载，
// 两个 TTS hook 自带的 onBeforeUnmount 清理不会触发，必须挂在 onHide / onUnload 上。
onHide(() => {
  chatInputRef.value?.cancelDuplexPress?.();
  // 记下「本页被压栈」：此后全局的可见性 / resume 恢复都要跳过本页，遥控器交给子页面
  pagePushedAway = true;
  // 遥控器按键还给系统：被压栈后继续拦截，子页面与系统返回键都会失灵
  remoteKeyActive.value = false;
  cancelVoiceArrival?.();
  cancelVoiceArrival = null;
  voiceArrivalOrigin = null;
  stopSceneTts();
  clearAutoOpenTimer();
  // 页面被盖住时正在录音：直接断流，别让麦克风在后台继续采
  resetVoiceQuery();
});
onUnload(() => {
  remoteKeyActive.value = false;
  cancelVoiceArrival?.();
  cancelActiveStream();
  stopSceneTts();
  clearAutoOpenTimer();
  stopNativeResume();
  resetVoiceQuery();
  disarmIntroVoiceRetry();
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", handleHostVisible);
});
const voiceHoldActive = ref(false);
const voiceHoldCancelPending = ref(false);
const startWelcomeVoiceFromGesture = useVoiceQueryGesture({
  active: voiceQueryActive,
  holding: voiceHoldActive,
  cancelPending: voiceHoldCancelPending,
  start: onWelcomeStart,
  send: stopVoiceQuery,
  cancel: cancelVoiceQuery,
});
const startVoiceQueryFromGesture = useVoiceQueryGesture({
  active: voiceQueryActive,
  holding: voiceHoldActive,
  cancelPending: voiceHoldCancelPending,
  start: startVoiceQuery,
  send: stopVoiceQuery,
  cancel: cancelVoiceQuery,
});
</script>

<template>
  <view class="ai-page" :class="{ 'ai-page--dark': isDark }" :style="safeAreaStyle">
    <AiVoiceHoldOverlay
      :active="voiceHoldActive"
      :cancel-pending="voiceHoldCancelPending"
      :dark="isDark"
    />
    <AiChatHeader
      v-if="!pureMode || pageStage === 'chat'"
      :show-island="pageStage === 'chat'"
      :duplex-status="duplexStatus"
      ref="chatHeader"
      v-model:sessions="sessions"
      class="ai-page__header"
      plain-bg
      :load-sessions="getAISessionList"
      :selected-session-id="aiSessionId"
      :generating="isLoading"
      :realtime-tts-playing="realtimeTts.playing.value"
      :share-mode="shareSheetVisible"
      :share-select-all-disabled="shareSelectAllDisabled"
      :share-all-checked="shareAllChecked"
      :share-selected-round-count="shareSelectedRoundCount"
      :voice-listening="voiceQueryActive || duplexListening"
      :island-hidden="welcomeLeaving && !welcomeLanded"
      restartable
      :back-on-left="!pureMode"
      close-on-right
      round-buttons
      @back="onBack"
      @close="onGoHome"
      @restart="onRestartToStart"
      @new-conversation="startNewConversation"
      @session-click="onSessionClick"
      @session-delete="onSessionDelete"
      @session-delete-batch="onSessionDeleteBatch"
      @session-rename="onSessionRename"
      @share-select-all="onShareSelectAll"
    />

    <!-- 欢迎层：与首页初始页同款（Hey,SANI + logo + 点击说话 / 键盘）；
         起飞动画期间继续挂载，logo 滑到顶部灵动岛再收起 -->
    <AiWelcome
      v-if="(showWelcome && welcomeDecisionReady) || voiceHoldActive"
      :leaving="welcomeLeaving || !showWelcome"
      :flying="welcomeFlying"
      :landed="welcomeLanded || !showWelcome"
      :holding="voiceHoldActive"
      :logo-style="welcomeLogoStyle"
      :dark="isDark"
      duplex-enabled
      :duplex-active="duplexActive"
      :duplex-starting="duplexStarting"
      @duplex-toggle="onWelcomeDuplexToggle"
      @start-chat="startWelcomeVoiceFromGesture"
      @start-text="onWelcomeText"
    />
    <!-- 对话页：与欢迎层同时存在，整体淡入 -->
    <view
      v-if="pageStage === 'chat'"
      class="ai-page__chat ai-page__chat--enter"
      :class="{ 'ai-page__chat--duplex': duplexStatus && !shareSheetVisible }"
      :style="chatEnterStyle"
    >
      <view class="ai-chat-glow ai-chat-glow--blue" />
      <view class="ai-chat-glow ai-chat-glow--red" />
      <!-- 顶部毛玻璃渐隐：与首页对话页同一层，状态栏 / 头部区域半透明，内容滚上来只会被虚化 -->
      <view class="ai-page__top-fade" />
      <!-- Header：悬浮在内容之上（不占布局），消息可以滚到它下面，由 .ai-page__top-fade 做毛玻璃渐隐 -->

      <!-- 待机引导（Ardot 347:5392）：标题 + greeting + 推荐问题；
           greeting / 问题来自 /recommended-questions/guide，标题是固定问候语 -->
      <view v-if="showSceneWelcome" class="guide-welcome">
        <text class="guide-welcome__title">
          {{ t("guide-welcome-title") }}
        </text>
        <text v-if="guideGreeting" class="guide-welcome__greeting">
          {{ guideGreeting }}
        </text>
        <template v-if="guideQuestions.length">
          <text class="guide-welcome__label">
            {{ t("guide-welcome-ask-label") }}
          </text>
          <view class="guide-welcome__list">
            <view
              v-for="question in guideQuestions"
              :key="question"
              class="guide-welcome__row"
              @tap="sendQuickPrompt(question)"
            >
              <text class="guide-welcome__question">
                {{ question }}
              </text>
            </view>
          </view>
        </template>
      </view>
      <AiMessageList
        :key="chatListKey"
        top-inset="var(--chat-top-inset, 300rpx)"
        :dark="isDark"
        :messages="messages"
        :quick-prompts="localizedQuickPrompts"
        :show-quick-prompts="showQuickPrompts"
        :show-business-overview="false"
        :scroll-into-view="scrollIntoView"
        :reply-end-token="replyEndToken"
        :bottom-jump-token="chatStore.jumpToBottomToken"
        :pin-message-token="chatStore.pinMessageToken"
        :pin-message-id="chatStore.pinMessageId"
        :cap-round-at-top="chatStore.capRoundAtTop"
        :show-quick-list="showQuickList"
        :selected-indexes="shareSelectedIndexes"
        :select-mode="shareSheetVisible"
        :suppress-highlight="shareSuppressHighlight"
        :bottom-inset="messageBottomInset"
        :step-card-step-id="guideStepCardStepId"
        :card-pin-token="chatStore.cardPinToken"
        :card-pin-dom-id="chatStore.cardPinDomId"
        :pin-step-card="guideStepSheetVisible"
        :compact-guide-card="true"
        @card-space-change="onGuideStepCardSpaceChange"
        @content-grow="onContentGrow"
        :awakening="userStore.awakeningPrompt"
        :awakening-loading="awakeningLoading"
        :pinned-to-bottom="pinnedToBottom"
        :asr-tip-ready="asrTipReady"
        :top-aligned="true"
        :voice-top-pad="voiceLiveHeight"
        :realtime-tts-message-key="realtimeTts.playingMessageKey.value"
        :realtime-tts-playing="realtimeTts.playing.value"
        @quick-prompt="sendQuickPrompt"
        @suggestion-tap="onGuideSuggestionTap"
        @guide-step-open="onGuideStepOpen"
        @guide-suggestion-open="onGuideSuggestionOpen"
        @guide-check-step-select="onGuideCheckStepSelect"
        @step-card-ready="focusGuideStepCardAtTop"
        @assistant-navigation-open="onAssistantNavigationOpen"
        @assistant-navigation-confirm="onAssistantNavigationConfirm"
        @ask-slot-open="onAskSlotOpen"
        @ask-slot-pick="onAskSlotPick"
        @ask-slot-submit="onAskSlotSubmit"
        @tts-click="onTtsClick"
        @tts-stop="stopSceneTts"
        @feedback-change="onFeedbackChange"
        @share-click="onShareClick"
        @copy-click="onCopyMessage"
        @select-toggle="onShareSelectToggle"
        @scroll-top="onScrollTop"
        @pinned-change="onPinnedChange"
      />
      <!-- 录音中的实时转写：铺在提问气泡的同一个落点（头部下沿）上，纯文字、没有气泡外壳，
           文字从左往右长出来；说完才收成正式提问气泡。
           与首页同款：点下说话时会先把上一轮提问顶到这个落点（历史回复整体往上拉走），
           再由列表把那条提问临时隐藏、把位置让给这段文字（voiceTopPad 同步它的高度），
           所以实时文字背后不会有任何正文，下面的回复也只按文字长短往下让位。
           只露最后两行：超出的旧文字被裁在框顶外，最新的始终贴在下面；
           外框那层页面底色渐隐负责盖住头部留白条里透出来的上一条回答 -->
      <AiVoiceTranscript
        v-if="voiceQueryActive && asrTipReady"
        :text="voiceTranscript"
        :dark="isDark"
        @height-change="voiceLiveHeight = $event"
      />
      <!-- 一键回到底部（与首页一致）：离底时出现，贴底自动隐藏；
           垂直位置 = 输入栏高（含键盘抬起）+ 24rpx 间隙；水平居中，只放 arrow-down.png -->
      <view
        v-if="showScrollToBottom"
        class="chat-scroll-bottom"
        :style="{ bottom: `calc(${composerBottomInset} + 24rpx)` }"
        @tap="onScrollToBottomTap"
      >
        <image
          class="chat-scroll-bottom__chevron"
          :src="scrollBottomIcon"
          mode="aspectFit"
        />
      </view>
      <view v-if="isSessionSwitching" class="session-loading">
        <view class="session-loading__spinner" />
      </view>

      <view v-if="shareSheetVisible" class="share-sheet-modal">
        <view class="share-sheet" @tap.stop>
          <text class="share-sheet__title">
            {{ t("share-to") }}
          </text>
          <view class="share-sheet__options">
            <view
              v-for="item in shareSheetOptions"
              :key="item.key"
              class="share-sheet__option"
              :class="{
                'share-sheet__option--disabled':
                  item.key === 'share-image' && shareSelectedIndexes.length === 0,
              }"
              @tap="
                item.key === 'share-image' && shareSelectedIndexes.length === 0
                  ? null
                  : onShareSheetOption(item)
              "
            >
              <view class="share-sheet__option-icon">
                <image :src="item.icon" mode="aspectFit" class="share-sheet__option-icon-img" />
              </view>
              <text class="share-sheet__option-label">
                {{ item.label }}
              </text>
            </view>
          </view>
          <view class="share-sheet__divider" />
          <view class="share-sheet__cancel-btn" @tap="closeShareSheet">
            <text class="share-sheet__cancel-text">
              {{ $t("cancel") }}
            </text>
          </view>
        </view>
      </view>

      <!-- 分享图片预览/生成 -->
      <view v-else-if="sharePosterVisible" class="share-poster-modal">
        <view class="share-poster-modal__mask" @tap="closeSharePosterModal" />
        <view class="share-poster-modal__card" @tap.stop>
          <view class="share-poster-modal__content">
            <view v-if="sharePosterGenerating" class="share-poster-modal__loading">
              <view class="share-poster-modal__loading-content">
                <view class="session-loading__spinner share-poster-modal__loading-spinner" />
                <text class="share-poster-modal__loading-text">
                  {{ t("share-poster-generating") }}
                </text>
              </view>
            </view>
            <scroll-view
              v-else-if="sharePosterDataUrl"
              class="share-poster-modal__scroll-img"
              scroll-y
              :scroll-with-animation="true"
            >
              <view class="share-poster-modal__img-center">
                <image class="share-poster-modal__img" :src="sharePosterDataUrl" mode="widthFix" />
              </view>
            </scroll-view>
          </view>

          <view class="share-poster-modal__bottom">
            <view class="share-poster-modal__bottom-action-wrap">
              <view class="share-poster-modal__option" @tap="onSaveSharePoster">
                <view class="share-poster-modal__option-icon">
                  <image class="share-poster-modal__option-icon-img" :src="iconSaveImage" mode="aspectFit" />
                </view>
                <text class="share-poster-modal__option-label">
                  {{ t("share-save-image") }}
                </text>
              </view>
              <view class="share-poster-modal__option" @tap="onCopySharePoster">
                <view class="share-poster-modal__option-icon">
                  <image class="share-poster-modal__option-icon-img" :src="iconCopyImage" mode="aspectFit" />
                </view>
                <text class="share-poster-modal__option-label">
                  {{ t("share-copy-image") }}
                </text>
              </view>
            </view>
            <view class="share-poster-modal__divider" />
            <view class="share-poster-modal__cancel" @tap="closeSharePosterModal">
              <text class="share-poster-modal__cancel-text">
                {{ t("cancel") }}
              </text>
            </view>
          </view>
        </view>

        <view id="share-poster-wrap" ref="sharePosterWrap" class="share-poster-hidden">
          <ShareConversationPoster :messages="messages" :selected-indexes="shareSelectedIndexes" />
        </view>
      </view>

      <AiChatInput
        v-else
        :voice-query-active="voiceQueryActive"
        duplex-enabled
        :duplex-active="duplexActive"
        :duplex-starting="duplexStarting"
        @duplex-toggle="duplex.toggle"
        ref="chatInputRef"
        v-model="inputText"
        :dark="isDark"
        :is-loading="isLoading"
        :keyboard-height="keyboardHeight"
        :voice-keyboard-height="voiceKeyboardHeight"
        :compact-voice-listening="true"
        :tap-to-talk="true"
        :speaking="realtimeTts.playing.value"
        @send="sendMessage"
        @stop="stopGenerating"
        @voice-start="stopSceneTtsOnVoiceStart"
        @voice-restart="stopSceneTtsOnVoiceStart"
        @recognize-begin="beginAsrPlaceholder"
        @recognize-fail="discardAsrPlaceholder"
        @toggle-quick-list="toggleQuickList"
        @input-focus="setTextInputFocused(true)"
        @input-blur="setTextInputFocused(false)"
        @voice-input-focus="setVoiceInputFocused(true)"
        @voice-input-blur="setVoiceInputFocused(false)"
        @voice-query-start="startVoiceQueryFromGesture"
        @dock-height-change="setInputDockHeight"
      />

      <!-- 点击说话录音中：输入栏换成「取消 / 声纹 / 计时 + 发送」这一条（与首页同稿） -->
      <AiVoiceQueryBar
        v-if="voiceQueryActive && !shareSheetVisible"
        :level="voiceLevel"
        :seconds="voiceSeconds"
        :busy="voiceFinishing"
        :hold-to-send="voiceHoldActive"
        :cancel-pending="voiceHoldCancelPending"
        :dark="isDark"
        @cancel="cancelVoiceQuery"
        @submit="stopVoiceQuery"
      />

      <!-- 回答里的指导步骤卡片：选中步骤后自动收起并带上选择回发下一轮 -->
      <AiGuideStepSheet
        ref="guideStepSheetRef"
        v-model:visible="guideStepSheetVisible"
        :payload="guideStepPayload"
        :step-index="guideStepRequestedIndex"
        :keyboard-height="keyboardHeight"
        :allow-extras="false"
        @submit="onGuideStepSubmit"
        @height-change="onGuideStepHeightChange"
        @step-change="onGuideStepChange"
      />
      <AiGuideSuggestionSheet
        v-model:visible="guideSuggestionSheetVisible"
        :payload="guideSuggestionPayload"
        :keyboard-height="keyboardHeight"
        @submit="onGuideSuggestionSubmit"
        @height-change="onGuideSuggestionHeightChange"
      />
      <AiAssistantNavigationSheet
        v-model:visible="assistantNavigationVisible"
        :payload="assistantNavigationPayload"
        @confirm="onAssistantNavigationConfirm"
      />
      <!-- 追问抽屉：多选题 / 填空 / 多步骤表单在气泡里排不下，统一走底部抽屉 -->
      <AiSlotDrawer
        :slots="askSlotQueue"
        :dark="isDark"
        :visible="askSlotDrawerVisible"
        @close="closeAskSlotDrawer"
        @height-change="onAskSlotDrawerHeightChange"
        @submit="onAskSlotSubmit"
      />

      <AiBadFeedbackSheet
        :visible="badFeedbackSheetVisible"
        @close="onBadFeedbackClose"
        @confirm="onBadFeedbackConfirm"
      />
    </view>

    <!-- 语音播报声纹（与首页同一套动效）：播报期间沿屏幕左、底、右三边走渐变光带，
         纯装饰层，不吃点击；pixel-ratio 压到 1 是为了全屏逐像素运算别拖慢主线程 -->
    <AudioRipple
      v-if="isTtsPlaying"
      class="ai-page__tts-ripple"
      variant="output"
      preview="speech"
      :dark="isDark"
      :pixel-ratio="1"
      :output-appearance="TTS_RIPPLE_APPEARANCE"
    />
  </view>
</template>

<style lang="scss" scoped>
$color-text-primary: #1a1a1a;
$color-text-secondary: #6b6b6b;
$color-text-muted: #bababa;
$color-red-accent: #ff0000;
$color-red-btn: #fe0000;
$color-bg-phone: #fafafa;
$color-bg-voice: #f5f5f5;
$color-border-light: #efefef;
$color-white: #ffffff;

.ai-page {
  position: relative;
  min-height: 100vh;
  height: 100%;
  box-sizing: border-box;
  // 首帧兜底：深色下 index.html 内联脚本已把 --app-page-bg 设成 #0d0d0d，
  // 这里默认浅色 #fafafa 只在变量未设（浅色）时生效，避免新窗口冷启动闪白
  background: var(--app-page-bg, #fafafa);
  font-family: PingFang SC;
  overflow: hidden;
  overscroll-behavior: none;
}

/* 语音播报声纹（AudioRipple）：全屏铺满，只走左、底、右三边，压在内容之上但不吃点击
   （与首页 .ai-page__tts-ripple 同口径） */
.ai-page__tts-ripple {
  position: fixed;
  inset: 0;
  z-index: 1025;
  pointer-events: none;
}

.ai-page__chat {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  // 与 .ai-page 同一套首帧兜底：深色下由 --app-page-bg 直接给深色，不等 .ai-page--dark 类
  background: var(--app-page-bg, #fafafa);
  overflow: hidden;
  position: relative;
  // 顶部毛玻璃层的高度 = 悬浮头部在内容里的占位（与首页对话页同一个值）
  // 210rpx 略高于 200rpx 的实色头部：首条消息贴着头部下沿起步，上一轮的尾巴不会在灵动岛下面露一截
  --chat-top-inset: calc(constant(safe-area-inset-top) + 210rpx);
  --chat-top-inset: calc(env(safe-area-inset-top) + 210rpx);
  // 悬浮头部不占布局，需要给「欢迎区」补回来的实际头部高度：状态栏占位 + 栏高 50px
  --chat-header-height: calc(max(var(--safe-top-px, 0px), env(safe-area-inset-top)) + 100rpx);
}

.ai-page__chat--duplex {
  --chat-top-inset: max(calc(env(safe-area-inset-top, 0px) + 300rpx), calc(var(--safe-top-px, 0px) + 260rpx));
}

/* ===== 回答正文 / 多步骤卡的左右留白：与首页回复框完全一致，不再在本页单独覆盖 =====
   正文左缘 = .chat-box 横向 padding（左右各 40rpx，见 ai-message-list）
            + 回复框左右内边距（60rpx = 30px，见 ai-bubble-v2 的 AI 回答卡）
            = 左右各 100rpx（50px）；
   多步骤卡外框左缘 = .chat-box 横向 padding（40rpx）
            + .chat-box__card 横向 margin（60rpx，见 ai-message-list）
            = 同样 100rpx，卡片外框与上方正文左缘齐平。

   两页都靠共享样式算出来（首页 / 作业指导同一套值），所以这里不要再加 padding / margin 覆盖：
   之前本页把两层留白清零、对齐顶部圆钮的做法已被「回复框左右 30px」取代，
   再单独清零会让本页与首页分叉。 */

/* 欢迎层 → 对话页：整页淡入。
   点击就立即开始（--chat-enter-delay 现为 0），360ms 内铺满 —— 等图标起飞时
   对话页已经就位，logo 是飞在对话页之上的 */
.ai-page__chat--enter {
  animation: ai-page-chat-in 360ms cubic-bezier(0.22, 0.61, 0.36, 1) var(--chat-enter-delay, 0ms) both;
}

@keyframes ai-page-chat-in {
  from {
    opacity: 0;
  }

  to {
    opacity: 1;
  }
}

// 头部悬浮（与首页对话页一致）：不占布局高度，消息可以滚到它下面，透过 .ai-page__top-fade 的毛玻璃淡出；
// 同时要盖住消息列表和输入栏：历史抽屉、操作菜单都挂在它的层叠上下文里，
// 留在 z-index:1 会被后面的兄弟节点盖掉（气泡压在抽屉上就是这个原因）。
// 这里必须是 1010：历史抽屉（内部 1000）的层级帽由这一层决定，
// 底部 slot 抽屉是 1002，小于它就会被压住（附件弹窗 1020 仍在其上）
.ai-page > .ai-page__header {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  z-index: 1010;
  height: 200rpx;
}

// 顶部毛玻璃渐隐（与首页对话页同一层）：透明 + 背后模糊，状态栏与头部区域是半透明的，
// 内容滚到头部下面还能看见字，只是被虚化；「渐变」体现在模糊强度上，没有硬边。
.ai-page__top-fade {
  position: absolute;
  z-index: 1;
  top: 0;
  right: 0;
  left: 0;
  height: var(--chat-top-inset);
  pointer-events: none;
  backdrop-filter: blur(16rpx); // 8px
  -webkit-backdrop-filter: blur(16rpx);
  mask-image: linear-gradient(180deg, #000 0%, rgba(0, 0, 0, 0.7) 45%, rgba(0, 0, 0, 0) 100%);
  -webkit-mask-image: linear-gradient(180deg, #000 0%, rgba(0, 0, 0, 0.7) 45%, rgba(0, 0, 0, 0) 100%);
  background: linear-gradient(
    180deg,
    rgba(250, 250, 250, 0.34) 0%,
    rgba(250, 250, 250, 0.18) 48%,
    rgba(250, 250, 250, 0) 100%
  );
}

/* ===== 深色主题（与首页问答态同一口径）=====
   只替换底色与材质：页面底 #0D0D0D（对应浅色 #FAFAFA），顶部渐隐换成深色底，
   角落光晕在深色稿里是关掉的。组件内部样式各自通过 :dark 切换。 */
.ai-page--dark {
  background: #0d0d0d;

  .ai-page__chat {
    background: #0d0d0d;
  }

  .ai-page__top-fade {
    background: linear-gradient(
      180deg,
      rgba(13, 13, 13, 0.34) 0%,
      rgba(13, 13, 13, 0.18) 48%,
      rgba(13, 13, 13, 0) 100%
    );
  }

  .ai-chat-glow {
    display: none;
  }

  /* 深色模式：固定问候语 / 问题列表文字反白，保证在暗底上可读 */
  .guide-welcome__title,
  .guide-welcome__question {
    color: #fff;
  }

  .guide-welcome__greeting {
    color: #d9d9d9;
  }

  .guide-welcome__label {
    color: #a3a3a3;
  }



  /* 边缘流光在深色下同样保留：色值、厚度、流动都与浅色一致 */
}



.ai-chat-glow {
  position: absolute;
  z-index: 0;
  pointer-events: none;
  border-radius: 0;
  filter: none;
}

.ai-chat-glow--blue {
  top: 0;
  left: 0;
  width: 392rpx;
  height: 234rpx;
  background: radial-gradient(
    ellipse 196rpx 117rpx at 0 0,
    rgba(123, 167, 217, 0.12) 0%,
    rgba(123, 167, 217, 0) 100%
  );
}

.ai-chat-glow--red {
  top: 0;
  right: 0;
  width: 602rpx;
  height: 234rpx;
  background: radial-gradient(
    ellipse 301rpx 117rpx at 100% 0,
    rgba(254, 0, 0, 0.1) 0%,
    rgba(254, 0, 0, 0) 100%
  );
}

/* ===== 待机引导（Ardot 347:5392）=====
   画板 375×812：标题 y=178，往下依次是 greeting（说明）、「你可以这么问」与问题列表，
   左右留白 20（40rpx）。

   顶部留白与作业协同页（pages/task/index.vue 的待机内容）对齐：
   头部悬浮在内容之上（状态栏 + 栏高 50px，见 --chat-header-height），灵动岛（92）+ 下方
   「SANI」胶囊是绝对定位浮在内容之上，换算到内容区岛底 ≈ 84rpx、胶囊底 ≈ 136rpx。
   设计稿的 148rpx 会让标题顶只比胶囊低 12rpx（6px），视觉上贴着 logo；
   这里沿用 216rpx（头部高度之外），标题距胶囊底约 80rpx（40px）。 */
.guide-welcome {
  position: relative;
  z-index: 1;
  // 头部改成悬浮后不占布局，这里把它的实际高度补回来，欢迎区仍从头部下方起步
  // （216rpx 是原来「头部之下」再让出的距离，与作业协同页 .task-welcome 同一档）
  padding: calc(var(--chat-header-height) + 216rpx) 40rpx 0;
}

/* 固定问候语（Ardot 347:5392 Greeting Title）：28px Bold #0D0D0D，行高 41 */
.guide-welcome__title {
  display: block;
  color: #0d0d0d;
  font-family: "Source Han Sans CN", "PingFang SC", sans-serif;
  font-size: 56rpx; // 28
  font-weight: 700;
  line-height: 82rpx; // 41
}

/* 接口返回的 greeting（Ardot 347:5392 Greeting Sub）：14px Regular #5D5D5D，行高 22；
   与标题间距 13px —— 设计稿里问候语本身就是说明文案，不再是标题 */
.guide-welcome__greeting {
  display: block;
  margin-top: 26rpx; // 13
  color: #5d5d5d;
  font-family: "PingFang SC";
  font-size: 28rpx; // 14
  font-weight: 400;
  line-height: 44rpx; // 22
}

.guide-welcome__label {
  display: block;
  margin-top: 32rpx; // 16
  color: #8f8f8f;
  font-family: "PingFang SC";
  font-size: 28rpx; // 14
  font-weight: 500;
  line-height: 40rpx; // 20
}

/* 问题列表：首尾各一道 1px 分隔线，行高 52（上下内边距 16） */
.guide-welcome__list {
  margin-top: 28rpx; // 14
  border-top: 1px solid #f3f3f3;
  border-bottom: 1px solid #f3f3f3;
}

.guide-welcome__row {
  padding: 32rpx 0; // 16
  border-bottom: 1px solid #f3f3f3;

  &:last-child {
    border-bottom: 0;
  }

  &:active {
    opacity: 0.6;
  }
}

.guide-welcome__question {
  display: block;
  color: #0d0d0d;
  font-family: "PingFang SC";
  font-size: 28rpx; // 14
  font-weight: 400;
  line-height: 40rpx; // 20
}

// 一键回到底部（与首页同一套）：只剩 arrow-down.png 图本身（白底圆钮 / 阴影 / 描边全部去掉），水平居中。
// bottom 由行内样式给：composerBottomInset（输入栏高 + 键盘抬起）+ 24rpx 间隙
.chat-scroll-bottom {
  position: absolute;
  left: 50%;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  transform: translateX(-50%);
}

/* 箭头：直接用设计给的 arrow-down.png，显示框 64×64px（= 128rpx，1px = 2rpx） */
.chat-scroll-bottom__chevron {
  display: block;
  width: 128rpx; // 64px
  height: 128rpx; // 64px
}

.session-loading {
  position: absolute;
  left: 0;
  right: 0;
  top: 180rpx;
  bottom: 200rpx;
  z-index: 15;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.session-loading__spinner {
  width: 56rpx;
  height: 56rpx;
  border-radius: 50%;
  border: 6rpx solid rgba(95, 103, 117, 0.2);
  border-top-color: #c8201e;
  animation: session-spin 0.9s linear infinite;
}

/* 切历史会话时弹出的那个 loading 环：配色对齐播报页「正在加载偏好」的环
   （pages/podcast/index.vue 的 .preference-loading__indicator），同一套四色渐变
   #3D21CD → #1999FE → #C067FA → #FD90C4；环宽仍保持 6rpx（3px），
   用 padding 留环宽、mask 挖空中间。选择器限定在 .session-loading 内，
   分享海报复用同一个环时不跟着变色 */
.session-loading .session-loading__spinner {
  box-sizing: border-box;
  padding: 6rpx;
  border: 0;
  background-image: linear-gradient(90deg, #3d21cd 0%, #1999fe 48.72%, #c067fa 76%, #fd90c4 100%);
  /* 先写标准属性、再用 -webkit- 兜底：老 WebView 只认前缀版本 */
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
}

@keyframes session-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* Share sheet */
/* 分享面板必须盖住 header（1010）：历史抽屉与设置弹层都挂在 header 的层叠上下文里 */
.share-sheet-modal {
  position: fixed;
  inset: 0;
  z-index: 1030;
  pointer-events: none;
}

.share-sheet {
  position: absolute;
  pointer-events: auto;
  right: 0;
  bottom: 0;
  left: 0;
  box-sizing: border-box;
  border-top: 2rpx solid #eeeeee;
  border-radius: 32rpx 32rpx 0 0;
  background: #ffffff;
  box-shadow: 0 -12rpx 32rpx rgba(0, 0, 0, 0.1);
  padding: 40rpx 60rpx 32rpx;
}

.share-sheet__title {
  display: block;
  height: 40rpx;
  font-family: "PingFang SC";
  font-size: 28rpx;
  font-weight: 700;
  line-height: 40rpx;
  color: #1a1a1a;
}

.share-sheet__options {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  margin-top: 40rpx;
}

.share-sheet__option {
  width: 112rpx;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18rpx;
}

.share-sheet__option--disabled {
  opacity: 0.35;
  pointer-events: none;
}

.share-sheet__option-icon {
  width: 112rpx;
  height: 112rpx;
  border-radius: 50%;
  background: #f2f2f2;
  display: flex;
  align-items: center;
  justify-content: center;
}

.share-sheet__option-icon-img {
  width: 56rpx;
  height: 56rpx;
}

.share-sheet__option-label {
  height: 40rpx;
  font-family: "PingFang SC";
  font-size: 26rpx;
  font-weight: 700;
  line-height: 40rpx;
  color: #1a1a1a;
  text-align: center;
  white-space: nowrap;
}

.share-sheet__divider {
  height: 2rpx;
  margin-top: 34rpx;
  background: #e4e4e4;
}

.share-sheet__cancel-btn {
  height: 40rpx;
  margin-top: 28rpx;
  display: flex;
  align-items: center;
  justify-content: center;
}

.share-sheet__cancel-text {
  font-family: "PingFang SC";
  font-size: 28rpx;
  font-weight: 500;
  line-height: 40rpx;
  color: #999999;
}

/* Share Poster Modal */
/* 海报弹窗同样要盖住 header（1010） */
.share-poster-modal {
  position: fixed;
  inset: 0;
  z-index: 1030;
  display: flex;
  align-items: center;
  justify-content: center;
}

.share-poster-modal__mask {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
}

.share-poster-modal__card {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: transparent;
  display: flex;
  flex-direction: column;
}

.share-poster-modal__content {
  flex: 1;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 30rpx 42rpx 0;
  box-sizing: border-box;
  overflow: hidden;
}

.share-poster-modal__loading {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
}

.share-poster-modal__loading-content {
  width: 200rpx;
  height: 200rpx;
  border-radius: 30rpx;
  background: #fff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16rpx;
}

.share-poster-modal__loading-spinner {
  border-top-color: #c8201e;
}

.share-poster-modal__loading-text {
  font-size: 24rpx;
  line-height: 32rpx;
  color: #5f6775;
}

.share-poster-modal__bottom {
  padding: 40rpx 60rpx 32rpx;
  background: #fff;
  box-shadow: 0 -4rpx 42rpx rgba(0, 0, 0, 0.0601);
  display: flex;
  flex-direction: column;
  border-radius: 32rpx 32rpx 0 0;
}

.share-poster-modal__bottom-action-wrap {
  display: flex;
  align-items: flex-start;
  gap: 61.333rpx;
}

.share-poster-modal__option {
  width: 112rpx;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18rpx;
}

.share-poster-modal__option-icon {
  width: 112rpx;
  height: 112rpx;
  border-radius: 50%;
  background: #f2f2f2;
  display: flex;
  align-items: center;
  justify-content: center;
}

.share-poster-modal__option-icon-img {
  width: 56rpx;
  height: 56rpx;
}

.share-poster-modal__option-label {
  height: 40rpx;
  font-family: "PingFang SC";
  font-size: 26rpx;
  font-weight: 700;
  line-height: 40rpx;
  color: #1a1a1a;
  text-align: center;
  white-space: nowrap;
}

.share-poster-modal__divider {
  height: 2rpx;
  margin-top: 34rpx;
  background: #e4e4e4;
}

.share-poster-modal__cancel {
  height: 40rpx;
  margin-top: 28rpx;
  display: flex;
  align-items: center;
  justify-content: center;
}

.share-poster-modal__cancel-text {
  font-family: "PingFang SC";
  font-size: 28rpx;
  font-weight: 500;
  line-height: 40rpx;
  color: #999999;
}

.share-poster-modal__img {
  width: 100%;
  max-width: 656rpx;
  height: auto;
  display: block;
  margin: 0 auto;
  border-radius: 24rpx;
}

.share-poster-modal__scroll-img {
  flex: 1;
  width: 100%;
  height: 100%;
  -ms-overflow-style: none;
  scrollbar-width: none;
}
.share-poster-modal__scroll-img ::v-deep ::-webkit-scrollbar {
  display: none;
}

.share-poster-modal__img-center {
  display: flex;
  min-height: 100%;
  box-sizing: border-box;
  align-items: center;
  justify-content: center;
  padding: 32rpx 0;
}
.share-poster-hidden {
  position: fixed;
  z-index: -1;
  top: 0;
  left: -9999px;
  pointer-events: none;
}
</style>
