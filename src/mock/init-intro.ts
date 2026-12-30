import type { AiBlock } from "@/utils/ai-stream";

/**
 * 作业指导进页面时的「自我介绍」内容。
 *
 * 数据来源：
 * - guide：`log/guide-ch.js`、`log/guide-en.js` 两个真实 SSE 日志，用项目自己的解析器
 *   （`createDifyEventNormalizer` + `applyEventToBlocks`）跑出来的最终 blocks，
 *   只留一张开场引导卡（`guide` / `lead`），结构 / 字段与接口回包完全一致；
 *
 * 约定：
 * - **不含 tips 块**：`<TIPS>` 是流式过程中的「正在思考」占位，初始化直接出结果，不该出现；
 * - 纯前端数据，不落 storage、不带 sessionId / messageId（点赞 / 分享 / 播报这些依赖服务端消息的操作不挂）；
 * - 返回的 blocks 一律深拷贝：消息里改了 payload 不能污染这里的常量（下次进页面要还原成初始文案）。
 */

export type InitIntroScene = "guide";

/** 渲染 + 口播合成一份 */
export interface InitIntroContent {
  blocks: AiBlock[];
  /** 口播文本（取引导卡正文） */
  speech: string;
}

/** 中文：log/guide-ch.js */
const GUIDE_ZH: AiBlock[] = [
  {
    id: "guide-lead-mock",
    type: "guide-lead",
    payload: {
      text: "你好，我是SANY Neo，您的作业指导助手。\n按键怎么看、操作怎么做、作业前检查什么，都可以问我。\n我依据机型资料，新手分步讲，老师傅重点讲差异，提醒关键安全事项，现场操作请按规程确认。",
      lead_text: "可以和我说选择哪个设备（单选）",
      options: [
        "A｜320吨智混履带起重机 SCC3200T-EV",
        "B｜400吨燃油履带起重机 SCC4000A-8",
        "C｜39米智混泵车 390E-REEV",
      ],
    },
    complete: true,
  },
];

/** 英文：log/guide-en.js */
const GUIDE_EN: AiBlock[] = [
  {
    id: "guide-lead-mock",
    type: "guide-lead",
    payload: {
      text: "Hello, I'm SANY Neo, your operation guidance assistant.\nYou can ask me how to read controls, perform operations, and carry out pre-operation checks.\nI use model-specific documentation, explain steps for beginners and key differences for experienced operators, and highlight essential safety points. Follow the applicable procedures for on-site operations.",
      lead_text: "Which device would you like to select? (single choice)",
      options: [
        "A｜SCC3200T-EV crawler crane",
        "B｜SCC4000A-8 crawler crane",
        "C｜390E-REEV 39 m concrete pump truck",
      ],
    },
    complete: true,
  },
];

/** blocks 深拷贝：消息里改 payload 不会污染上面的常量 */
function cloneBlocks(blocks: AiBlock[]): AiBlock[] {
  return JSON.parse(JSON.stringify(blocks)) as AiBlock[];
}

/**
 * 从 blocks 里取「要念的正文」：取引导卡正文。
 *
 * 手动点播报时用它兜底（消息上没有 `mockSpeech` 的情况）。
 */
export function getInitIntroSpeech(blocks: AiBlock[]): string {
  const answer = blocks.find((block) => block.type === "answer");
  if (answer) return String(answer.payload.content || "").trim();

  const lead = blocks.find((block) => block.type === "guide-lead");
  return lead ? String(lead.payload.text || "").trim() : "";
}

/**
 * 取某个页面、某个语种的初始化内容（渲染用 blocks + 口播用文本）。
 *
 * `language` 传 `systemStore.header.Lang`（启动参数或设置弹层切换后的 `zh_CN` / `en_US`），
 * 非 `en` 开头一律按中文处理。返回 `blocks` 为空数组表示该语种还没有数据。
 */
export function getInitIntroContent(scene: InitIntroScene, language?: string): InitIntroContent {
  const isEnglish = String(language || "")
    .trim()
    .toLowerCase()
    .startsWith("en");

  if (scene === "guide") {
    const blocks = isEnglish ? GUIDE_EN : GUIDE_ZH;
    return { blocks: cloneBlocks(blocks), speech: getInitIntroSpeech(blocks) };
  }

  return { blocks: [], speech: "" };
}
