import type { AiBlock } from "./chatStreamParser";
import type {
  ChatStreamEvent,
  Identifier,
  MessageEndEvent,
} from "@/api/chat/types";
import { applyEventToBlocks, buildInitialBlocks } from "./chatStreamParser";
import { createStreamFlusher } from "./streamFlusher";

/**
 * 消费一次问答的事件流：把 SSE 事件折叠成 blocks，并按固定节奏向 UI 提交快照。
 *
 * 事件折叠很便宜，真正贵的是写响应式状态（小程序要 setData 整条消息）。
 * 因此折叠在窗口期内批量做，一批只提交一次快照。
 */

export interface ChatStreamSnapshot {
  blocks: AiBlock[];
  conversationId?: Identifier;
  messageId?: Identifier;
  taskId?: Identifier;
  metadata?: MessageEndEvent["metadata"];
  /** 本轮出现的「直接切页」目标（assistant_scene 事件），为空表示不跳转 */
  assistantScene?: string;
  /** 本轮出现的「语言切换」指令（language_switch 事件）：zh / en，为空表示不切换 */
  languageSwitch?: string;
  /** 本轮出现的「播报稿」（speech 事件 / COMPONENT type=voice 的 data.text）：有值时只播它 */
  speechText?: string;
  /** 本轮下发的「已切换好」音色值（voice_style 事件的 data.style）：落存储并供后续 TTS 使用 */
  voiceStyle?: string;
  /** 本轮下发的二维码回执（qrcode 事件）：作为跳二维码页的触发信号 */
  qrcode?: { text?: string; content?: string };
  /** 本轮下发的异常全部加急回执（emergency 事件）：作为批量加急的触发信号 */
  emergency?: boolean;
  processSubtitle?: string | null;
  processStatus?: {
    phase: "thinking" | "succeeded" | "failed" | "stopped";
    title?: string;
    elapsedSeconds?: number;
  };
  /** 是否收到过实质内容，用于区分「真的没答案」和「刚开始就断了」 */
  receivedContent: boolean;
  ended: boolean;
}

export interface ConsumeChatStreamOptions {
  source: AsyncIterable<{ result: ChatStreamEvent | null; error?: Error }>;
  initialBlocks?: AiBlock[];
  flushIntervalMs?: number;
  /** 会话已被新请求或停止操作取代，立即停止消费且不再提交快照 */
  isStale?: () => boolean;
  /**
   * 音色切换回执的即时出口：voice_style 事件一解析出来就回调，不等待 64ms 的快照批处理。
   * 语音控制切音色后紧接着的确认文案会立刻送 TTS，晚一拍落库就会用旧音色播「已切换成功」。
   */
  onVoiceStyle?: (style: string) => void;
  onSnapshot: (snapshot: ChatStreamSnapshot) => void;
}

export async function consumeChatStream(
  options: ConsumeChatStreamOptions,
): Promise<ChatStreamSnapshot> {
  const snapshot: ChatStreamSnapshot = {
    blocks: options.initialBlocks ?? buildInitialBlocks(),
    receivedContent: false,
    ended: false,
  };

  const isStale = () => Boolean(options.isStale?.());

  function foldEvent(event: ChatStreamEvent) {
    const update = applyEventToBlocks(snapshot.blocks, event);
    const blocksChanged = snapshot.blocks !== update.blocks;
    const replacedTips = blocksChanged && update.receivedContent
      && snapshot.blocks.some(block => block.type === "tips")
      && !update.blocks.some(block => block.type === "tips");
    snapshot.blocks = update.blocks;
    snapshot.receivedContent ||= update.receivedContent;
    if (update.conversationId) snapshot.conversationId = update.conversationId;
    if (update.messageId) snapshot.messageId = update.messageId;
    if (update.taskId) snapshot.taskId = update.taskId;
    if (update.metadata) snapshot.metadata = update.metadata;
    if (update.assistantScene) snapshot.assistantScene = update.assistantScene;
    if (update.languageSwitch) snapshot.languageSwitch = update.languageSwitch;
    if (update.colorSwitch) snapshot.colorSwitch = update.colorSwitch;
    if (update.speechText) {
      /**
       * 语音稿有两种下发方式，必须分开处理，不能直接覆盖：
       * - **整段重发**：新稿以旧稿为前缀（后端把前几片合起来再发一次）→ 取新值，避免累加出重复；
       * - **分片追加**：新稿与旧稿无包含关系（一次只发一小段）→ 追加到旧稿后面。
       *
       * 原来直接覆盖，导致上层（useChatSend 的 answer delta）按「同一段文本的长度增量」切片时
       * 基准对不上：第二片会从第一片的长度位置开始截，出现「范围内的设备情况。」这种半句；
       * 片比上一片短时更是整段丢字。累加成完整稿后，增量才和真实文本对齐。
       */
      const previousSpeech = snapshot.speechText || "";
      snapshot.speechText = previousSpeech && !update.speechText.startsWith(previousSpeech)
        ? previousSpeech + update.speechText
        : update.speechText;
    }
    if (update.voiceStyle) snapshot.voiceStyle = update.voiceStyle;
    if (update.qrcode) snapshot.qrcode = update.qrcode;
    if (update.emergency) snapshot.emergency = true;
    if (update.processSubtitle !== undefined) snapshot.processSubtitle = update.processSubtitle;
    if (update.processStatus) snapshot.processStatus = update.processStatus;
    if (replacedTips && snapshot.processStatus) {
      snapshot.processStatus = { ...snapshot.processStatus, title: undefined };
    }
    // 提示之间的进度归到最近一条 TIPS。新提示出现后，前一条保留自己的状态。
    const addedTip = event.event === "tips" && blocksChanged;
    const changedStatus = Boolean(update.processSubtitle?.trim() || update.processStatus?.title?.trim());
    if (addedTip || changedStatus) {
      const status = snapshot.processSubtitle?.trim() || snapshot.processStatus?.title?.trim();
      if (status) {
        for (let index = snapshot.blocks.length - 1; index >= 0; index -= 1) {
          const block = snapshot.blocks[index];
          if (block.type !== "tips") continue;
          if (block.payload.processSubtitle !== status) {
            const blocks = [...snapshot.blocks];
            blocks[index] = { ...block, payload: { ...block.payload, processSubtitle: status } };
            snapshot.blocks = blocks;
          }
          break;
        }
      }
    }
    if (event.event === "message_end") snapshot.ended = true;
  }

  const flusher = createStreamFlusher<ChatStreamEvent>({
    intervalMs: options.flushIntervalMs,
    onFlush(events) {
      events.forEach(foldEvent);
      if (isStale()) return;
      options.onSnapshot({ ...snapshot });
    },
  });

  try {
    for await (const chunk of options.source) {
      if (isStale()) break;
      if (chunk.error) throw chunk.error;
      if (!chunk.result) continue;

      // 音色回执必须比播报稿先落地：两者可能相隔几帧到，
      // 等 snapshot 批处理的话确认文案会抢先用旧音色发 /speech/tts/v2/stream。
      if (chunk.result.event === "voice_style") {
        const style = String(chunk.result.data?.style || "").trim();
        if (style) options.onVoiceStyle?.(style);
      }

      flusher.push(chunk.result);
      if (chunk.result.event === "message_end") {
        flusher.flush();
        break;
      }
    }
    // 正常结束（含服务端直接断流）时补交积压分片，否则最后一批内容会丢
    flusher.flush();
  }
  catch (error) {
    // 出错前已收到的内容要保留，让用户看到半截回答而不是空白
    flusher.flush();
    throw error;
  }
  finally {
    flusher.cancel();
  }

  return snapshot;
}
