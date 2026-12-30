import type { AiBlock } from "./chatStreamParser";
import type {
  AskSlotOption,
  AskSlotPayload,
  ChatInteraction,
  ChatResponseMode,
  ChatStreamEvent,
  Identifier,
  InteractionInput,
  InteractionOption,
  MultiQuestionPayload,
  MultiQuestionStep,
  ProtocolEvent,
  SendChatMessageParams,
  TaskAttachmentPayload,
  TaskAttachmentQueryFile,
  TaskAttachmentQueryPayload,
  TaskAttachmentRequirement,
} from "@/api/chat/types";
import { createLogger } from "@/utils/logger";
import { applyEventToBlocks } from "./chatStreamParser";
import { parseReportStyleTag } from "./report-style-tag";
import { parseWorkReportTag } from "./work-report-tag";

const logger = createLogger("ai-stream-protocol");

/** 正文协议标签；历史解析与 SSE 流式解析共用同一份标记表。 */
const TIPS_OPEN = "<TIPS>";
const TIPS_TAG_PATTERN = /<TIPS>[\s\S]*?(?:<\/TIPS>|$)/gi;
const PROTOCOL_MARKERS = ["<SANVIST>", "<ASK>", "<GUIDE>", "<COMPONENT>", TIPS_OPEN];

/**
 * 需要「直接切页」的助手跳转目标，两个来源都按这套口径判定：
 * - Dify `workflow_finished` 的 `target`（outputs.target / 顶层 target）
 * - 协议块 `<COMPONENT type="navigation">` 的 `data.target`
 *
 * - operations_assistant → 运营助手页 `/pages/index/index`
 * - work_guidance_assistant → 作业指导页 `/pages/guide/index`
 * - task_coordination_assistant → 任务协同页 `/pages/task/index`
 *
 * 维修助理走 assistant-navigation 的内联确认卡、配件助手走底部确认层，都不在此列。
 * 具体路由映射在 `useChatSend`（ASSISTANT_TARGET_ROUTES）。
 */
const ASSISTANT_SCENE_TARGETS = new Set(["operations_assistant", "work_guidance_assistant", "task_coordination_assistant"]);

/** Dify `/chat-messages` 的请求体；只在网络边界使用 snake_case。 */
export interface DifyChatMessagesRequest {
  /** Dify 要求非空，用于标识同一用户的会话。 */
  user: string;
  inputs: Record<string, unknown>;
  query?: string;
  response_mode: ChatResponseMode;
  /** 空字符串代表开启一轮新会话；后续请求传服务端返回的 conversation_id。 */
  conversation_id: Identifier | "";
  files: Array<
    | { type: string; transfer_method: "local_file"; upload_file_id: string }
    | { type: string; transfer_method: "remote_url"; url: string }
  >;
  /** 交互协议字段：无组件操作为 null；多问卡片操作为本次作答的 interaction 数组 */
  interaction: ChatInteraction | ChatInteraction[] | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asIdentifier(value: unknown): Identifier | undefined {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

/**
 * slot 槽位组件：除 slot_name / selection / options 外都可缺省。
 * options 只要求 label + value：device_* 只是设备类槽位的附加字段，
 * 时间（date_start/date_end）、项目等槽位并没有它，不能拿 device_id 当准入条件。
 */
function parseAskSlotPayload(value: Record<string, unknown>): AskSlotPayload | null {
  const slotName = String(value.slot_name || "").trim();
  // original_query 允许缺省，但始终归一成字符串，避免下游 trim 时崩。
  const originalQuery = String(value.original_query || "").trim();
  const selection = value.selection === "multiple" ? "multiple" : value.selection === "single" ? "single" : "";
  const options = Array.isArray(value.options)
    ? value.options
      .map(asRecord)
      .filter((item): item is Record<string, unknown> => Boolean(item))
      // 其余字段（device_*、date_start/date_end 等）原样透传给提交侧。
      .map(item => ({
        ...item,
        label: String(item.label || "").trim(),
        value: String(item.value || "").trim(),
      }))
      .filter(item => item.label && item.value) as AskSlotOption[]
    : [];
  // 文本题（input_type=text）没有选项，只要题目名与题型合法即可
  if (!slotName || !selection) return null;
  if (!options.length && value.input_type !== "text") return null;
  return { ...value, slot_name: slotName, original_query: originalQuery, selection, options };
}

/**
 * 顶层 event=ask：新版 /chat-messages 把追问卡直接放在事件的 data 里，不再塞进 answer 的
 * `<COMPONENT type="slot">` 标签。归一成 ask_slot 后，展示 / 点选提交 / 输入框提交
 * 全部复用既有链路，气泡不用改结构。
 * - data.options[]：label 展示、label 提交（点击确认/取消等选项直接发可读文案）；
 * - data.selectionMode：single 为单选，multiple 为多选（兼容老字段 selection）；
 * - data.input：有这个对象就额外给一个输入框，占位取它自己的 placeholder
 *   （也兼容 input 直接是占位文案字符串）；没有 input 就不展示任何输入入口。
 * 没有 options 时不产出卡片，避免出现空选择框。
 */
function parseTopLevelAsk(value: Record<string, unknown>) {
  const detail = asRecord(value.data);
  if (!detail || !Array.isArray(detail.options) || detail.options.length === 0) return null;
  const inputRaw = detail.input;
  const input = asRecord(inputRaw);
  const mode = String(detail.selectionMode ?? detail.selection_mode ?? detail.selection ?? "single").toLowerCase();
  return parseAskSlotPayload({
    ...detail,
    slot_name: String(detail.slot_name || "ask").trim(),
    selection: mode === "multiple" || mode === "multi" ? "multiple" : "single",
    title: String(detail.title || detail.question || "").trim(),
    // 标记来自顶层 ask：没有 input 时不给老协议的「其他输入」胶囊
    ask_event: true,
    // data.input 存在即展示输入框，不再限定多选
    has_input: input != null || typeof inputRaw === "string",
    placeholder: String(input?.placeholder ?? (typeof inputRaw === "string" ? inputRaw : "") ?? "").trim(),
  });
}

/** 选项归一化：label / value 必填，其余字段（id / disabled / 业务扩展）原样保留供回传。 */
function parseInteractionOption(value: unknown): InteractionOption | null {
  const record = asRecord(value);
  if (!record) return null;
  const label = String(record.label ?? "").trim();
  const optionValue = String(record.value ?? "").trim();
  if (!label || !optionValue) return null;
  return { ...record, label, value: optionValue };
}

function parseInteractionInput(value: unknown): InteractionInput | null {
  const record = asRecord(value);
  if (!record) return null;
  return {
    ...record,
    placeholder: String(record.placeholder ?? "").trim(),
    required: Boolean(record.required),
  };
}

/**
 * 多问组件（type=multi_question）：data.id + data.steps[]。
 * 每个问题 id 必填；options 与 input 至少一项，选项按 label/value 归一化并保留 disabled 等原字段。
 * 未知字段原样保留（接口文档：不因未知字段丢弃整个组件）。
 */
function parseMultiQuestionPayload(value: Record<string, unknown> | null): MultiQuestionPayload | null {
  if (!value) return null;
  const componentId = String(value.id ?? "").trim();
  if (!componentId) return null;
  const rows = Array.isArray(value.steps) ? value.steps : [];
  const steps: MultiQuestionStep[] = [];
  rows.forEach((raw) => {
    const step = asRecord(raw);
    if (!step) return;
    const id = String(step.id ?? "").trim();
    if (!id) return;
    const options = Array.isArray(step.options)
      ? step.options
          .map(parseInteractionOption)
          .filter((option): option is InteractionOption => Boolean(option))
      : [];
    const input = parseInteractionInput(step.input);
    // options 与 input 至少提供一项；都不满足的问题无法作答，跳过
    if (!options.length && !input) return;
    steps.push({
      ...step,
      id,
      title: String(step.title ?? "").trim(),
      confirmation_question: String(step.confirmation_question ?? "").trim(),
      options,
      selectionMode: step.selectionMode === "multiple" ? "multiple" : "single",
      allowEmpty: Boolean(step.allowEmpty),
      ...(input ? { input } : {}),
    });
  });
  if (!steps.length) return null;
  return { ...value, id: componentId, steps };
}

/**
 * 任务附件卡（scene=task / type=attachment）：data.id / title / description / attachments[]。
 * attachments 每项按「任务 ID + 任务名 + 上传类型（image / photo）」归一化，
 * 前端按这份要求生成卡片并跳上传附件页；缺任务清单时不生成死卡片。
 */
function parseTaskAttachmentPayload(value: Record<string, unknown> | null): TaskAttachmentPayload | null {
  if (!value) return null;
  const rows = Array.isArray(value.attachments) ? value.attachments : [];
  const attachments: TaskAttachmentRequirement[] = [];
  rows.forEach((raw) => {
    const item = asRecord(raw);
    if (!item) return;
    const taskId = String(item["task-id"] ?? item.task_id ?? item.taskId ?? "").trim();
    const taskName = String(item["task-name"] ?? item.task_name ?? item.taskName ?? "").trim();
    if (!taskId && !taskName) return;
    attachments.push({
      ...item,
      "task-id": taskId,
      "task-name": taskName,
      type: String(item.type || "").trim().toLowerCase() === "photo" ? "photo" : "image",
    });
  });
  if (!attachments.length) return null;
  return {
    ...value,
    id: String(value.id ?? "").trim(),
    title: String(value.title ?? "").trim(),
    description: String(value.description ?? "").trim() || undefined,
    attachments,
  };
}

/**
 * 任务附件查询（scene=task / type=attachment_query）：
 * data 下发 { task-id, task-name, files: [{ type, url, objectKey }] }，
 * 只有该组件到达时才渲染已上传附件轮播（上传页确认后不再本地回显）。
 */
function parseTaskAttachmentQueryPayload(value: Record<string, unknown> | null): TaskAttachmentQueryPayload | null {
  if (!value) return null;
  const rows = Array.isArray(value.files) ? value.files : [];
  const files: TaskAttachmentQueryFile[] = [];
  rows.forEach((raw) => {
    const item = asRecord(raw);
    if (!item) return;
    const url = String(item.url ?? item.fileUrl ?? item.presignedUrl ?? "").trim();
    if (!url) return;
    const type = String(item.type || "").trim().toLowerCase() === "video" ? "video" : "image";
    files.push({
      ...item,
      type,
      url,
      objectKey: String(item.objectKey ?? item.object_key ?? "").trim() || undefined,
    });
  });
  const taskId = String(value["task-id"] ?? value.task_id ?? value.taskId ?? "").trim();
  const taskName = String(value["task-name"] ?? value.task_name ?? value.taskName ?? "").trim();
  if (!files.length && !taskId && !taskName) return null;
  return {
    ...value,
    "task-id": taskId,
    "task-name": taskName,
    files,
  };
}

/** 识别有独立正文位置的分组媒体和新协议媒体信封。 */
function parseMediaComponent(frame: Record<string, unknown>, history = false): { type: "image" | "video"; payload: Record<string, unknown> } | null {
  const event = String(frame.event || "");
  const inner = asRecord(parseHistoryDetail(frame.data));
  const component = event === "sanvist/component" && !frame.type && inner?.type ? inner : frame;
  const type = String(component.type || component.event || "").trim().toLowerCase();
  if (type !== "image" && type !== "video") return null;
  const data = asRecord(parseHistoryDetail(component.data)) || component;
  const items = Array.isArray(data.items) ? data.items : [data];
  const hasGroupedItems = items.some(raw => {
    const item = asRecord(raw);
    return Array.isArray(item?.url) || Array.isArray(item?.objectKey);
  });
  if (!history && !hasGroupedItems && event && event !== "sanvist/component") return null;
  const payload = type === "image" ? normalizeImageData(data, history) : normalizeVideoData(data);
  return payload ? { type, payload } : null;
}

function getReferences(payload: Record<string, unknown>) {
  return {
    conversationId: asIdentifier(payload.conversation_id),
    messageId: asIdentifier(payload.message_id),
    taskId: asIdentifier(payload.task_id),
  };
}

function getSanvistNodeTitle(event: Record<string, unknown>, data: Record<string, unknown>) {
  return String(event.title || data.title || event.message || data.message || "").trim();
}

function isHiddenSanvistTitle(title: string) {
  return title.startsWith("[HIDDEN]");
}

function isFailedSanvistEvent(event: Record<string, unknown>, data: Record<string, unknown>) {
  const phase = String(event.phase || data.phase || event.status || data.status || "").toLowerCase();
  return ["failed", "failure", "error", "exception"].includes(phase);
}

function splitMarkdownTableRow(line: string) {
  return line.trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map(cell => cell.trim());
}

export function parseMarkdownTable(content: unknown) {
  const lines = String(content || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const columns = splitMarkdownTableRow(lines[0]);
  const separator = splitMarkdownTableRow(lines[1]);
  if (!columns.length || separator.length !== columns.length
    || !separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
    return null;
  }
  return {
    columns,
    rows: lines.slice(2).map(splitMarkdownTableRow),
  };
}

/** 把一段普通 Markdown 文本中内嵌的表格拆成 answer/table 段落。 */
export function splitMarkdownTables(source: string): DifyHistoryBlockData[] {
  const lines = source.split(/\r?\n/);
  const segments: DifyHistoryBlockData[] = [];
  const textLines: string[] = [];
  function flushText() {
    if (!textLines.length) return;
    const content = textLines.join("\n");
    textLines.length = 0;
    if (content.trim()) {
      segments.push({ type: "answer", payload: { content } });
    }
  }
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const next = lines[index + 1];
    if (next && line.includes("|") && next.includes("|")) {
      let end = index + 2;
      while (end < lines.length && lines[end].includes("|")) {
        end += 1;
      }
      const candidate = lines.slice(index, end).join("\n");
      const table = parseMarkdownTable(candidate);
      if (table) {
        flushText();
        segments.push({ type: "table", payload: table });
        index = end;
        continue;
      }
    }
    textLines.push(line);
    index += 1;
  }
  flushText();
  return segments;
}

export interface DifyHistoryBlockData {
  type: "answer" | "table" | "chart" | "image" | "video" | "source" | "suggestion" | "ask-slot"
    | "multi-question" | "assistant-navigation" | "guide-step" | "guide-check" | "guide-suggestion"
    | "guide-lead" | "gantt" | "attachment" | "voice" | "report-card";
  payload: Record<string, unknown>;
}

type GuideBlockType = "image" | "video" | "source" | "suggestion" | "guide-step" | "guide-check"
  | "guide-suggestion" | "guide-lead" | "voice";

/** 步骤配图：兼容 [{url,caption}] 与 ["url"] 两种写法 */
function parseGuideImages(value: unknown) {
  return (Array.isArray(value) ? value : [])
    .map((item) => {
      const record = asRecord(item);
      const url = String(
        record?.url || record?.src || record?.source_url || (typeof item === "string" ? item : "") || "",
      ).trim();
      return {
        url,
        caption: String(record?.caption || record?.title || record?.description || "").trim(),
      };
    })
    .filter(item => item.url);
}

/**
 * 来源引用归一化：evidence 里必须有 url 才算有效引用。
 * 流式顶层 event=source 与历史标签都走这里，保证块 payload 形状一致。
 */
function normalizeSourceData(data: Record<string, unknown>) {
  const evidence = Array.isArray(data.evidence) ? data.evidence.filter(item => asRecord(item)?.url) : [];
  return evidence.length ? { evidence } : null;
}

/**
 * 普通推荐问题归一化：items 里必须有 label，最多取 4 条。
 * 对应老协议的 type=options，顶层 event=suggestion 也会复用。
 */
function normalizeSimpleSuggestionData(data: Record<string, unknown>) {
  const items = Array.isArray(data.items)
    ? data.items.filter(item => String(asRecord(item)?.label || "").trim()).slice(0, 4)
    : [];
  return items.length ? { title: "你还可以继续问", ...data, items } : null;
}

/**
 * 多轮追问卡归一化：把 data.items[].options[] 展开成平铺的 options。
 * 低端安卓 WebView 不支持 Array.prototype.flatMap，这里手写展开。
 * 对应老协议的 type=suggestion，顶层 event=suggestion 也会复用。
 */
function normalizeGuideSuggestionData(data: Record<string, unknown>) {
  const items = (Array.isArray(data.items) ? data.items : [])
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => Boolean(item));
  const options: Array<{ id: string; label: string }> = [];
  items.forEach((item) => {
    (Array.isArray(item.options) ? item.options : []).forEach((option) => {
      const record = asRecord(option);
      const label = String(record?.label || "").trim();
      if (!label) return;
      options.push({ id: String(record?.id || "").trim(), label });
    });
  });
  if (!options.length) return null;
  const first = items[0] || {};
  return {
    note: String(first.note || "").trim(),
    question: String(first.suggestion_question || "").trim(),
    other_text: String(first.other_text || "").trim(),
    options,
  };
}

/** 分组媒体保留 URL 与对象键的原始位置对应关系。 */
function normalizeGroupedMediaItem(item: Record<string, unknown>, keepKeyOnly: boolean) {
  const urls = Array.isArray(item.url) ? item.url : [];
  const keys = Array.isArray(item.objectKey) ? item.objectKey : [];
  const count = keepKeyOnly ? Math.max(urls.length, keys.length) : urls.length;
  const url: string[] = [];
  const objectKey: string[] = [];
  for (let index = 0; index < count; index++) {
    const value = typeof urls[index] === "string" ? urls[index].trim() : "";
    const key = typeof keys[index] === "string" ? keys[index] : "";
    if (!value && !(keepKeyOnly && key.trim())) continue;
    url.push(value);
    objectKey.push(key);
  }
  return url.length ? { ...item, id: String(item.id ?? ""), name: String(item.name ?? ""), url, objectKey } : null;
}

function normalizeImageData(data: Record<string, unknown>, keepKeyOnly = false) {
  const rawItems = data.items ?? data.images ?? data.data;
  const items: Record<string, unknown>[] = [];
  for (const item of Array.isArray(rawItems) ? rawItems : [data]) {
    const record = typeof item === "string" ? { url: item } : asRecord(item);
    if (!record) continue;
    if (Array.isArray(record.url) || Array.isArray(record.objectKey)) {
      const group = normalizeGroupedMediaItem(record, keepKeyOnly);
      if (group) items.push(group);
      continue;
    }
    const url = pickFirstText(record, ["url", "src", "image_url", "imageUrl", "preview_url", "previewUrl", "source_url", "sourceUrl"]);
    const hasKey = typeof record.objectKey === "string" && record.objectKey.trim();
    if (url || (keepKeyOnly && hasKey)) items.push({ ...record, url });
  }
  return items.length ? { items } : null;
}

/** 按候选字段名取第一个非空字符串；视频等卡片的后端字段在不同场景下有别名 */
function pickFirstText(data: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return "";
}

/**
 * 视频卡归一化：兼容 url / video_url / file_url / src 等常见字段，
 * 并补出 poster / caption 给预览卡片用；顶层 event=video 与历史标签共用，
 * 保证 payload 形状一致。
 */
function normalizeVideoData(data: Record<string, unknown>) {
  const items = (Array.isArray(data.items) ? data.items : [])
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => Boolean(item));
  const urlKeys = [
    "url",
    "video_url",
    "videoUrl",
    "file_url",
    "fileUrl",
    "play_url",
    "playUrl",
    "src",
    "link",
    "video",
  ];
  const input = items.length ? items : [data];
  if (input.some(item => Array.isArray(item.url))) {
    const grouped: Record<string, unknown>[] = [];
    for (const item of input) {
      if (Array.isArray(item.url)) {
        const group = normalizeGroupedMediaItem(item, false);
        if (group) grouped.push(group);
        continue;
      }
      const url = pickFirstText(item, urlKeys);
      if (url) grouped.push({ ...item, url });
    }
    return grouped.length ? { items: grouped } : null;
  }
  // 兼容老版单视频播放器使用的顶层字段。
  const first = items.find(item => pickFirstText(item, urlKeys)) || {};
  const source = { ...data, ...first };
  const url = pickFirstText(source, urlKeys);
  if (!url) return null;
  const poster = pickFirstText(source, [
    "poster",
    "cover",
    "cover_url",
    "coverUrl",
    "thumbnail",
    "thumbnail_url",
    "thumbnailUrl",
    "image",
    "img",
  ]);
  const caption = pickFirstText(source, ["caption", "title", "name", "file_name", "fileName"]);
  return {
    ...source,
    url,
    ...(poster ? { poster } : {}),
    ...(caption ? { caption } : {}),
  };
}

/**
 * 开场引导卡归一化：text / lead_text 去掉临时提示，options 兼容
 * `{option}` / `{label}` / 纯字符串三种写法统一成文案数组。
 * 顶层 event=lead 与历史标签都走这里，规则与老协议完全一致。
 */
function normalizeGuideLeadData(data: Record<string, unknown>) {
  const text = String(data.text || "").replace(TIPS_TAG_PATTERN, "").trim();
  const leadText = String(data.lead_text || "").replace(TIPS_TAG_PATTERN, "").trim();
  const options = (Array.isArray(data.options) ? data.options : [])
    .map((item) => {
      if (typeof item === "string") return item.trim();
      const record = asRecord(item);
      return String(record?.option || record?.label || record?.text || "").trim();
    })
    .filter(Boolean);
  return text || options.length ? { text, lead_text: leadText, options } : null;
}

/**
 * 指导步骤卡归一化：从 steps[] 拆出小结、过滤掉无标题的无效步骤，产出 guide-step 的 payload。
 * 顶层 event=step 与历史标签都走这里，规则与老协议完全一致。
 */
function normalizeGuideStepData(data: Record<string, unknown>) {
  // steps 里可能混着「步骤小结」这一条：先把它拆出来，剩下的才是真正的步骤。
  // 小结不算步骤，不参与步骤条 / 进度 / 完成态的计算。
  const rawSteps = Array.isArray(data.steps)
    ? data.steps.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
  // 顶层 step_summary 只做老协议兼容，优先用 steps 里拆出来的小结
  let stepSummary = String(data.step_summary || "").trim();
  // 小结标题：老协议顶层可能没有，从拆出的小结条目自带 title（如「步骤小结」）取
  let stepSummaryTitle = String(data.step_summary_title || "").trim();
  const realSteps: Record<string, unknown>[] = [];
  for (const item of rawSteps) {
    const extracted = extractStepSummary(item);
    if (extracted) {
      stepSummary = stepSummary || extracted;
      stepSummaryTitle = stepSummaryTitle || String(item.title || "").trim();
      continue;
    }
    realSteps.push(item);
  }

  const steps = realSteps
    .map(item => ({
      id: String(item.id || "").trim(),
      title: String(item.title || "").trim(),
      action: String(item.action || "").trim(),
      verification: String(item.verification || "").trim(),
      confirmation_question: String(item.confirmation_question || "").trim(),
      confirm_text: String(item.confirm_text || "").trim(),
      question_text: String(item.question_text || "").trim(),
      photo_text: String(item.photo_text || "").trim(),
      images: parseGuideImages(item.images),
    }))
    .filter(item => item.title);
  if (!steps.length) return null;
  return {
    device_model: String(data.device_model || "").trim(),
    title: String(data.title || "").trim(),
    // 步骤卡左上角灰色小标签；老数据没有 note 时由页面退回 title
    note: String(data.note || "").trim(),
    overview: String(data.overview || "").trim(),
    /** 整段指导的小结：从 steps 里拆出来的小结（全部确认完后展示） */
    step_summary: stepSummary,
    /** 小结标题（如「步骤小结」）：与摘要分开存放，完成态渲染在小结正文上方 */
    step_summary_title: stepSummaryTitle,
    steps,
  };
}

function parseGuideBlock(value: Record<string, unknown> | null): { type: GuideBlockType; payload: Record<string, unknown> } | null {
  const type = String(value?.type || "").toLowerCase();
  const data = asRecord(value?.data) || {};
  if (type === "image") {
    const payload = normalizeImageData(data);
    return payload ? { type: "image", payload } : null;
  }
  if (type === "video") {
    const payload = normalizeVideoData(data);
    return payload ? { type: "video", payload } : null;
  }
  if (type === "source") {
    const payload = normalizeSourceData(data);
    return payload ? { type: "source", payload } : null;
  }
  // 老师傅（非分步骤）返回的导语文本：一句普通正文，显示在回答内容顶部并参与播报。
  // 新手（分步骤）由消费侧按 operator_role 过滤，这里统一解析成 voice 块。
  if (type === "voice") {
    const text = String(data.text || "").trim();
    return text ? { type: "voice", payload: { text } } : null;
  }
  /**
   * 开场引导（scene=guide / type=lead）：一段开场白 + 一轮单选（如「选择哪个设备」）。
   *
   * 协议：`{ text, lead_text, options: [{ option }] }`。这里只做归一化：
   * - `text` 去掉临时提示后保留换行，由块组件按 pre-line 渲染；
   * - `lead_text` 是选项上方的引导语（「可以和我说选择哪个设备（单选）」）；
   * - 选项可能是 `{ option }` / `{ label }` / 纯字符串三种写法，统一成文案数组，
   *   点一条就当作用户提问发出去（与 suggestion 的交互一致）。
   */
  if (type === "lead") {
    const payload = normalizeGuideLeadData(data);
    return payload ? { type: "guide-lead", payload } : null;
  }
  if (type === "options") {
    const payload = normalizeSimpleSuggestionData(data);
    return payload ? { type: "suggestion", payload } : null;
  }
  // 核对任务与资料：一张卡对应一个步骤，step_id 用于步骤卡片翻页时定位
  if (type === "check") {
    const content = String(data.content || "").trim();
    if (!content) return null;
    const stepIndex = Math.max(0, Number(data.step_index) || 0);
    const stepTotal = Math.max(0, Number(data.step_total) || 0);
    return {
      type: "guide-check",
      payload: {
        title: String(data.title || "").trim() || "核对任务与资料",
        step_id: String(data.step_id || "").trim(),
        step_index: stepIndex,
        step_total: stepTotal,
        content,
        status: String(data.status || "").trim(),
      },
    };
  }
  // 指导步骤卡片：每步自带确认问题与三个选项文案（确认 / 提问 / 拍照）。
  if (type === "step") {
    const payload = normalizeGuideStepData(data);
    return payload ? { type: "guide-step", payload } : null;
  }
  /**
   * 场景追问卡（scene=guide / type=ask）：由「回复准备与产品组件」节点下发，
   * 形如 `{ data: { id, title, description, options: [{ label, value }] } }`。
   * 字段语义与 scene=ask / type=ask 一致：title 是卡片小标签、description 是问题行。
   * 它没有 slot_name / selection，走不了追问槽位（ask-slot）那条链路，按追问卡渲染：
   * 点一条选项就把文案当下一轮提问发出去。
   * 之前没有这个分支，整张卡会被静默丢弃（既不渲染也不报错）。
   */
  if (type === "ask") {
    const options = (Array.isArray(data.options) ? data.options : [])
      .map((item) => {
        if (typeof item === "string") return { id: "", label: item.trim() };
        const record = asRecord(item);
        return {
          id: String(record?.id || "").trim(),
          label: String(record?.label || record?.value || "").trim(),
        };
      })
      .filter(item => item.label);
    if (!options.length) return null;
    return {
      type: "guide-suggestion",
      payload: {
        note: String(data.title || "").trim(),
        question: String(data.description || "").trim(),
        other_text: String(data.other_text || "").trim(),
        options,
      },
    };
  }
  // 多轮追问卡：options 是并行分支（区别于按顺序推进的 step 卡），选一个就发出去。
  if (type === "suggestion") {
    const payload = normalizeGuideSuggestionData(data);
    return payload ? { type: "guide-suggestion", payload } : null;
  }
  return null;
}

/**
 * step 组件展开成「一张步骤卡 + 每步一张详情卡」：
 * - 步骤卡（guide-step）负责提问：note 标签 + confirmation_question + 三个选项；
 * - 详情卡（guide-check）负责讲这一步做什么：steps.title / steps.action / steps.images；
 * 两者靠 step_id 关联：步骤卡翻页时对话滚动到对应详情卡，界面上每轮只展示其中一张
 * （多轮指导各留一张自己的卡，同一步骤重复触发时切/滚最新那一轮，见消息列表的 standaloneBlocks）。
 * 每步恒定一张，保证详情卡下标与步骤顺序一一对应。其余 GUIDE 卡片原样返回。
 */
function expandStepBlocks(block: { type: GuideBlockType; payload: Record<string, unknown> }) {
  if (block.type !== "guide-step") return [block];
  const steps = Array.isArray(block.payload.steps)
    ? block.payload.steps as Record<string, unknown>[]
    : [];
  /** 卡片顶部那行标题（如「随车教练 — 司机上岗」）：协议放在 note，老数据没有就退回 title */
  const note = String(block.payload.note || "").trim() || String(block.payload.title || "").trim();
  const detailBlocks = steps.map((step, index) => ({
    type: "guide-check" as const,
    payload: {
      note,
      title: String(step.title || "").trim(),
      step_id: String(step.id || "").trim(),
      step_index: index + 1,
      step_total: steps.length,
      content: String(step.action || "").trim(),
      /** 这一步的确认问题（「请确认当前步骤是否学会？」），渲染在选项上方 */
      confirmation_question: String(step.confirmation_question || "").trim(),
      /** 选项：优先 steps[].options，其次按 确认 / 换个方式 / 拍照 三段老字段拼 */
      options: resolveStepOptions(step),
      /** 最后一步：确认完就进「完成态」，展示 step_summary 与推荐问题 */
      is_last: index === steps.length - 1,
      images: Array.isArray(step.images) ? step.images : [],
      status: "✓ 询问用户",
    },
  }));
  return [block, ...detailBlocks];
}

/**
 * 一步的选项文案（A / B / C）。
 *
 * 新协议 `steps[].options` 直接给（字符串或 `{ label }`）；老协议没有这个字段，
 * 就按 `confirm_text`（确认学会，下一步）/ `question_text`（换个方式讲解）/ `photo_text`（拍照）
 * 三段拼出来，保证老数据也能出三行选项。空文案直接跳过，序号由渲染端按顺序补 A/B/C。
 */
function resolveStepOptions(step: Record<string, unknown>): string[] {
  const raw = Array.isArray(step.options) ? step.options : [];
  const labels = raw
    .map((item) => {
      if (typeof item === "string") return item.trim();
      const record = asRecord(item);
      return String(record?.label ?? record?.text ?? record?.option ?? "").trim();
    })
    .filter(Boolean);
  if (labels.length) return labels;
  return [step.confirm_text, step.question_text, step.photo_text]
    .map(value => String(value ?? "").trim())
    .filter(Boolean);
}

/**
 * 判断 steps 里某一条是不是「步骤小结」，是就返回小结文本，不是返回空串。
 *
 * 实际协议里小结是 steps 的最后一条，形如：
 * `{ id: "step_summary", title: "步骤小结", action: "<小结正文>", ... }`
 * —— 它有 title / action，长得和正常步骤一样，所以必须先按 id / title 认出来，
 * 否则会被当成第 N 步渲染在步骤条上（进度变成 6/6、步骤条多一段）。
 *
 * 判定（任一生效）：
 * 1. id === "step_summary"，或 title === "步骤小结"；
 * 2. type === "summary" / is_summary 为真；
 * 3. 只带 step_summary 字符串字段、没有正常步骤内容的条目。
 * 文本按 step_summary → action → content → text → summary 依次取。
 *
 * 小结条目会被从 steps 里拆走，不参与步骤条 / 进度 / 完成态的计算。
 */
function extractStepSummary(item: Record<string, unknown>): string {
  const id = String(item.id || "").trim();
  const title = String(item.title || "").trim();
  const summaryField = String(item.step_summary || "").trim();
  const isSummaryItem = id === "step_summary"
    || title === "步骤小结"
    || item.type === "summary"
    || Boolean(item.is_summary);

  if (!isSummaryItem) return summaryField;
  return summaryField
    || String(item.action || "").trim()
    || String(item.content || "").trim()
    || String(item.text || "").trim()
    || String(item.summary || "").trim();
}

/** 顶层 event=table 与老 <COMPONENT type="table"> / <ASK type="table"> 标签共用同一份表格归一化。 */
function normalizeTableData(data: Record<string, unknown>) {
  return String(data.format || "").toLowerCase() === "markdown"
    ? parseMarkdownTable(data.content)
    : { columns: data.columns, rows: data.rows };
}

/** ASK 交互组件：表格 / 图表 / 追问槽位；历史与流式解析共用同一份判定。 */
function parseAskBlock(value: Record<string, unknown> | null): DifyHistoryBlockData | null {
  const type = String(value?.type || "").toLowerCase();
  const data = asRecord(value?.data) || {};
  if (type === "table") {
    const table = normalizeTableData(data);
    return table ? { type: "table", payload: table } : null;
  }
  if (type === "echarts") return { type: "chart", payload: { option: data } };
  /**
   * 作业协同的问答卡（scene=task / type=ask）：字段与追问槽位一致，
   * 只是题目名放在 ask_name 上，选项额外带 action / candidate_name（原样透传，提交侧按 value 拼答案）。
   *
   * 标题与描述的位置相反：这份协议里 title 是卡片小标题（灰色标签行）、description 是问题/描述行，
   * 而追问槽位是 description 作灰色标签、title 作问题行，所以这里对调后再交给同一条渲染链路。
   */
  if (type === "ask") {
    const title = String(data.title || "").trim();
    const description = String(data.description || "").trim();
    const slot = parseAskSlotPayload({
      ...data,
      // 场景透传：气泡内联卡按它决定要不要给「其他输入」入口（作业协同不给，见 AskSlotBlock）
      scene: String(value?.scene || "").trim().toLowerCase(),
      slot_name: data.ask_name || data.slot_name,
      title: description || title,
      description: description ? title : "",
    });
    return slot ? { type: "ask-slot", payload: slot } : null;
  }
  /**
   * 多问组件（scene=task / type=multi_question）：data.steps 每项一道题，
   * 选项 / 内联输入按接口文档回传 interaction，渲染到回答内容底部。
   * 兼容带连字符的旧类型名 multi-question（client-api 会丢弃，但历史 / Dify 旧数据可能出现）。
   */
  if (type === "multi_question" || type === "multi-question") {
    const multiQuestion = parseMultiQuestionPayload({
      ...data,
      scene: String(value?.scene || "").trim().toLowerCase(),
    });
    return multiQuestion ? { type: "multi-question", payload: multiQuestion } : null;
  }
  if (type === "slot") {
    const slot = parseAskSlotPayload({
      ...data,
      scene: String(value?.scene || "").trim().toLowerCase(),
    });
    return slot ? { type: "ask-slot", payload: slot } : null;
  }
  /**
   * 作业协同的多步骤表单（scene=task / type=step）：每个 step 就是一道题，
   * input_type=text 是填空题、choice 是选择题，复用追问卡的多步流程（上一题/下一题 + 确认提交）。
   * 整组题目放在 slots 里返回，页面入队时按顺序拆成多道题，最后一步提交时拼成 Q/A 文本。
   */
  if (type === "step") {
    const rows = Array.isArray(data.steps)
      ? data.steps
          .map(asRecord)
          .filter((item): item is Record<string, unknown> => Boolean(item))
      : [];
    const slots = rows
      .map(step => parseAskSlotPayload({
        ...step,
        // 题面取 step.title；灰色标签优先用整卡的 data.title（设计稿里写的是「回答」）
        title: String(step.title || "").trim(),
        description: String(step.description || data.title || "").trim() || "回答",
        // 填空题没有选项，按单选处理；选择题沿用协议里的 selection
        selection: step.input_type === "text" ? "single" : String(step.selection || "single"),
        options: Array.isArray(step.options) ? step.options : [],
        input_type: step.input_type === "text" ? "text" : "choice",
      }))
      .filter((slot): slot is AskSlotPayload => Boolean(slot));
    if (!slots.length) return null;
    return { type: "ask-slot", payload: { ...slots[0], slots } };
  }
  /**
   * 跳转确认：navigation 卡片统一走 assistant-navigation 块，块按 target 决定形态与去向。
   * - maintenance_assistant：维修助理（独立页 /pages/repair/index）→ 气泡里内联成确认卡；
   * - parts_assistant：配件助手（独立页 /pages/parts/index）→ 仍由页面弹底部确认层。
   * 其它 target 不认，别把无关卡片也弹成确认框。
   */
  const navigationTarget = String(data.target || "").trim();
  if (type === "navigation" && (navigationTarget === "maintenance_assistant" || navigationTarget === "parts_assistant")) {
    return {
      type: "assistant-navigation",
      payload: {
        target: navigationTarget,
        // 维修助理靠 intent 区分「故障码场景先弹确认卡」与「已确认直接进入」（见块内与首页的处理）
        intent: String(data.intent || "").trim() || undefined,
        title: String(data.title || "").trim() || undefined,
        confirm_text: String(data.confirm_text || "").trim() || undefined,
        cancel_text: String(data.cancel_text || "").trim() || undefined,
        context: asRecord(data.context) || {},
      },
    };
  }
  /**
   * 作业协同的调度视图（scene=task / type=gantt）：整包 data 透传（viewType/viewId/entry/card/rows…），
   * 气泡里渲染入口卡，点击后把整包交给横屏调度视图页渲染。
   */
  if (type === "gantt") return { type: "gantt", payload: data };
  /**
   * 作业协同的任务附件卡（scene=task / type=attachment）：data.attachments 下发各任务上传要求，
   * 气泡末尾渲染附件卡，点击去上传附件页。
   */
  if (type === "attachment") {
    const attachment = parseTaskAttachmentPayload(data);
    return attachment ? { type: "attachment", payload: attachment } : null;
  }
  /**
   * 任务附件查询（scene=task / type=attachment_query）：接口返回任务已上传的文件，
   * 气泡里按任务名 + 图片轮播渲染。
   */
  if (type === "attachment_query" || type === "attachment-query") {
    const query = parseTaskAttachmentQueryPayload(data);
    const files = query?.files.filter(file => file.type === "image") || [];
    return query && files.length ? { type: "image", payload: {
      items: [{ id: query["task-id"], name: query["task-name"], url: files.map(file => file.url), objectKey: files.map(file => file.objectKey || "") }],
    } } : null;
  }
  return null;
}

/** 流式事件只差事件名（ask-slot → ask_slot）与 auto_open 标记。 */
function parseAskStreamEvent(value: Record<string, unknown> | null) {
  /**
   * 跳转指令（`<COMPONENT type="navigation" data.target=...>`）：
   * 运营助手 / 作业指导 / 任务协同这三个目标不弹确认框，直接以 assistant_scene 事件切页。
   * 先于 parseAskBlock 判定，避免被 navigation 白名单当未知卡片丢掉。
   */
  const directData = asRecord(value?.data) || {};
  /**
   * 老 `<COMPONENT type="language_switch">` 标签不再作为中英文切换依据。
   * 走到这里仍返回 null：上层会 `continue` 吞掉标签源码，不会把 JSON 漏进气泡或 TTS。
   */
  /**
   * 老 `<COMPONENT type="color_switch">` 标签不再作为深浅色切换依据。
   * 走到这里仍返回 null：上层会 `continue` 吞掉标签源码，不会把 JSON 漏进气泡或 TTS。
   */
  const directTarget = String(directData.target || "").trim();
  if (String(value?.type || "").toLowerCase() === "navigation" && ASSISTANT_SCENE_TARGETS.has(directTarget)) {
    return { event: "assistant_scene" as const, data: { target: directTarget } };
  }
  const block = parseAskBlock(value);
  /**
   * 老 `<COMPONENT type="table">` / `<ASK type="table">` 标签不再作为表格依据：
   * 新版 /chat-messages 用顶层 `event=table` 下发（见 createDifyEventNormalizer）。
   * 这里不产出 table 事件，返回 null 让上层吞掉标签源码，避免 JSON 漏进气泡或 TTS。
   * 历史消息解析（extractDifyHistoryBlocks）仍走 parseAskBlock 的 table 分支，老会话表格照常显示。
   */
  /**
   * 老 `<COMPONENT type="echarts">` 标签不再作为图表依据：新版 /chat-messages 用顶层
   * `event=echarts` 下发（见 createDifyEventNormalizer）。这里不产出 chart 事件，
   * 返回 null 让上层吞掉标签源码，避免 JSON 漏进气泡或 TTS。
   * 历史消息解析（extractDifyHistoryBlocks）仍走 parseAskBlock 的 echarts 分支，老会话图表照常显示。
   */
  if (block?.type === "ask-slot") return { event: "ask_slot" as const, data: { ...block.payload, auto_open: true } };
  if (block?.type === "multi-question") return { event: "multi_question" as const, data: block.payload };
  if (block?.type === "assistant-navigation") {
    return { event: "assistant_navigation" as const, data: { ...block.payload, auto_open: true } };
  }
  if (block?.type === "gantt") return { event: "gantt" as const, data: block.payload };
  if (block?.type === "attachment") return { event: "attachment" as const, data: block.payload };
  if (block?.type === "image") return { event: "image" as const, data: block.payload };
  return null;
}

/**
 * 新版协议在组件外又包了一层：<COMPONENT>{"scene":"ask","type":"table","data":{...}}</COMPONENT>。
 * 解包后按 scene 路由：
 * - ask（或缺省 scene，兼容老协议）→ 走交互组件渲染；
 * - task（作业协同）→ 与 ask 同一套交互组件，复用同一条解析/渲染链路；
 * - guide → 走 GUIDE 卡片；
 * - 带 dify_event/event 的 → 仍按节点状态事件处理；
 * - voice 的播报事件在流式解析时先于场景分发处理；
 * - 其余认不出的组件 → 返回 null，正文直接丢弃，避免 JSON 泄漏到气泡与 TTS。
 */
function unwrapComponent(value: Record<string, unknown>) {
  const scene = String(value.scene || "").toLowerCase();
  if (scene === "guide") return { kind: "guide" as const, payload: value };
  // 作业协同的 table / echarts / slot 与 ai问问 是同一套协议（含 data.format=markdown 的表格），
  // 一起走交互组件解析：parseAskBlock 认不出的类型（如 voice）仍会被丢弃，不会漏到正文里。
  // test 是任务协同当前下发的 scene，与早期的 task 同构。
  if (scene === "ask" || scene === "task" || scene === "test") return { kind: "ask" as const, payload: value };
  if (!scene) {
    return value.event || value.dify_event
      ? { kind: "sanvist" as const, payload: value }
      : { kind: "ask" as const, payload: value };
  }
  return null;
}

/**
 * 新版链路（dsh client-api）组件 SSE 事件类型白名单，与网关文档「组件类型和字段」一致。
 *
 * 平台禁止组件类型使用 Dify 事件名（message / message_end / error / ping 等），
 * 因此事件名维度与旧链路完全不相交，可据此逐帧区分新旧格式；两种格式允许同一轮混用，
 * 解析时两条路径并存，不能识别到新帧就关掉旧 `<COMPONENT>` 解析。
 */
const COMPONENT_EVENT_TYPES = new Set([
  // scene: ask / task
  "table",
  "echarts",
  "slot",
  "ask",
  "multi_question",
  "step",
  "gantt",
  "attachment",
  "attachment_query",
  "navigation",
  "language_switch",
  "color_switch",
  "voice",
  // scene: guide
  "image",
  "video",
  "source",
  "check",
  "suggestion",
  "lead",
]);

/** 只在 guide 场景出现的组件类型：scene 缺省时按 guide 兜底，避免被当成 ask 丢弃。 */
const GUIDE_ONLY_COMPONENT_TYPES = new Set(["image", "video", "source", "check", "suggestion", "lead"]);

function normalizeComponentScene(type: string, scene: unknown) {
  const value = String(scene || "").trim();
  if (value) return value;
  return GUIDE_ONLY_COMPONENT_TYPES.has(type) ? "guide" : "";
}

/**
 * 历史消息里新版组件事件的正文文本。
 * 文档只约定 events 里「message 是正文」，字段位置兼容 Dify 的 answer 与网关可能使用的 data.answer / data.content。
 */
/** 历史 blocks 的统一后处理：TIPS 剔除、听汇报标签还原、正文内嵌表格拆分、入口卡追加。 */
function finalizeHistoryBlocks(blocks: DifyHistoryBlockData[]): DifyHistoryBlockData[] {
  const result: DifyHistoryBlockData[] = [];
  let report: ReturnType<typeof parseWorkReportTag> | undefined;
  /** 历史里的 `<REPORT_STYLE style="…">`：同样还原成听汇报入口卡（卡上带风格码） */
  let reportStyle = "";
  for (const block of blocks) {
    if (block.type === "answer") {
      // 历史只存原始 answer，没有实时流程追加的入口卡；复用标签解析还原正文和卡片。
      // 历史已是整轮最终结果，未闭合标签也按实时流结束时的规则处理。
      const content = String(block.payload.content || "").replace(TIPS_TAG_PATTERN, "");
      const parsed = parseWorkReportTag(content);
      if (parsed.matched) report = parsed;
      const body = parsed.matched ? parsed.text : content;
      const styleParsed = parseReportStyleTag(body);
      if (styleParsed.matched && styleParsed.style) reportStyle = styleParsed.style;
      const text = styleParsed.matched ? styleParsed.text : body;
      if (text.trim()) result.push(...splitMarkdownTables(text));
    } else {
      result.push(block);
    }
  }
  // 有 <WORK_REPORT> 就按它建卡（带日期）；只有 <REPORT_STYLE> 时同样补卡，风格码随卡带给播报页
  if (report) {
    result.push({
      type: "report-card",
      payload: { date: report.date, language: report.language, ...(reportStyle ? { style: reportStyle } : {}) },
    });
  }
  else if (reportStyle) {
    result.push({ type: "report-card", payload: { date: "", language: "", style: reportStyle } });
  }
  return result;
}

/** 将完整历史 answer 中的 SANVIST/ASK/GUIDE/COMPONENT 协议按原顺序还原为 UI blocks。 */
export function extractDifyHistoryBlocks(value: unknown, events?: unknown): DifyHistoryBlockData[] {
  const source = String(value || "");
  if (events != null) {
    const eventResult = finalizeHistoryBlocks(extractDifyHistoryEventBlocks(events));
    if (eventResult.length) return eventResult;
    // events 里没有可展示内容时继续按正文解析兜底（兼容 answer 仍带旧协议的混合数据）
  }
  const pattern = /<(SANVIST|ASK|GUIDE|COMPONENT|TIPS)>([\s\S]*?)<\/\1>/gi;
  const blocks: DifyHistoryBlockData[] = [];
  let cursor = 0;
  let foundProtocol = false;

  const appendAnswer = (content: unknown) => {
    const text = String(content || "");
    if (!text.trim()) return;
    // 低端安卓 WebView 不支持 ES2022 的 Array.prototype.at
    const previous = blocks[blocks.length - 1];
    if (previous?.type === "answer") {
      previous.payload.content = `${String(previous.payload.content || "")}${text}`;
    } else {
      blocks.push({ type: "answer", payload: { content: text } });
    }
  };

  while (true) {
    const match = pattern.exec(source);
    if (!match) break;
    foundProtocol = true;
    appendAnswer(source.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const tag = match[1].toUpperCase();
    if (tag === "TIPS") continue;
    try {
      const payload = asRecord(JSON.parse(match[2]));
      if (!payload) continue;
      let eventPayload = payload;
      if (tag === "COMPONENT") {
        const media = parseMediaComponent(payload, true);
        if (media && !payload.scene) {
          blocks.push(media);
          continue;
        }
        // 新版包装层：先按 scene 解包；voice 等播报专用场景不落正文。
        const component = unwrapComponent(payload);
        if (!component) continue;
        if (component.kind === "guide") {
          const guideBlock = media || parseGuideBlock(component.payload);
          if (guideBlock) {
            // 合并相邻图片块（历史）：相邻 image COMPONENT 之间无正文时合并成一个连续轮播，
            // 避免「7.关重结构件」下相邻的图4-80/81 与 图4-82/83 渲染成两个独立轮播。
            if (guideBlock.type === "image" && Array.isArray(guideBlock.payload.items)
              && !guideBlock.payload.items.some(item => Array.isArray(asRecord(item)?.url))) {
              const prev = blocks[blocks.length - 1];
              if (prev?.type === "image" && Array.isArray(prev.payload?.items) && !prev.payload.items.some(item => Array.isArray(asRecord(item)?.url))) {
                prev.payload.items.push(...(guideBlock.payload.items as unknown[]));
                continue;
              }
            }
            blocks.push(...expandStepBlocks(guideBlock));
          }
          continue;
        }
        if (component.kind === "ask") {
          const askBlock = parseAskBlock(component.payload);
          if (askBlock) blocks.push(askBlock);
          continue;
        }
        eventPayload = component.payload;
      } else if (tag === "GUIDE") {
        const guideBlock = parseGuideBlock(payload);
        if (guideBlock) blocks.push(...expandStepBlocks(guideBlock));
        continue;
      } else if (tag === "ASK") {
        const askBlock = parseAskBlock(payload);
        if (askBlock) blocks.push(askBlock);
        continue;
      }

      const difyEvent = String(eventPayload.dify_event || "");
      const event = String(eventPayload.event || "");
      const known = ["status", "answer", "done"].includes(event)
        || ["node_started", "node_retry", "node_finished", "workflow_finished"].includes(difyEvent);
      if (!known) continue;
      if (event === "answer") appendAnswer(asRecord(eventPayload.data)?.content);
    } catch (error) {
      // 历史中的非法协议块不参与渲染，但要留下线索，避免整块内容静默消失。
      logger.warn("忽略历史中无法解析的协议块", { tag: match[1], error });
    }
  }
  /**
   * 未闭合的协议标签：后端偶发只发 `<COMPONENT>` 不发 `</COMPONENT>`（如 voice 播报稿）。
   * 正则只认成对标签，未闭合那段会落进「剩余正文」——整段 JSON 就被当正文渲染出来
   * （气泡里出现 `<COMPONENT>{"scene":"guide","type":"voice",…}`）。
   * 这里从标签起整段丢弃：协议内容是给机器读的，任何情况下都不该显示。
   */
  const tail = source.slice(cursor);
  const danglingAt = tail.search(/<(SANVIST|ASK|GUIDE|COMPONENT|TIPS)>/i);
  // 命中未闭合标签也算「命中过协议」：否则下面会回落成原文，JSON 照样泄漏
  if (danglingAt >= 0) foundProtocol = true;
  appendAnswer(danglingAt < 0 ? tail : tail.slice(0, danglingAt));

  const result: DifyHistoryBlockData[] = [];
  let report: ReturnType<typeof parseWorkReportTag> | undefined;
  /** 历史里的 `<REPORT_STYLE style="…">`：同样还原成听汇报入口卡（卡上带风格码） */
  let reportStyle = "";
  for (const block of blocks) {
    if (block.type === "answer") {
      // 历史只存原始 answer，没有实时流程追加的入口卡；复用标签解析还原正文和卡片。
      // 历史已是整轮最终结果，未闭合标签也按实时流结束时的规则处理。
      const content = String(block.payload.content || "").replace(TIPS_TAG_PATTERN, "");
      const parsed = parseWorkReportTag(content);
      if (parsed.matched) report = parsed;
      const body = parsed.matched ? parsed.text : content;
      const styleParsed = parseReportStyleTag(body);
      if (styleParsed.matched && styleParsed.style) reportStyle = styleParsed.style;
      const text = styleParsed.matched ? styleParsed.text : body;
      if (text.trim()) result.push(...splitMarkdownTables(text));
    } else {
      result.push(block);
    }
  }
  // 有 <WORK_REPORT> 就按它建卡（带日期）；只有 <REPORT_STYLE> 时同样补卡，风格码随卡带给播报页
  if (report) {
    result.push({
      type: "report-card",
      payload: { date: report.date, language: report.language, ...(reportStyle ? { style: reportStyle } : {}) },
    });
  }
  else if (reportStyle) {
    result.push({ type: "report-card", payload: { date: "", language: "", style: reportStyle } });
  }
  if (result.length) return result;
  // 命中过协议但没产出 block（例如整条 answer 只有播报层）时不能回落成原文，否则会把 JSON 泄漏到气泡。
  return foundProtocol || source.toUpperCase().includes(TIPS_OPEN) ? [] : [{ type: "answer", payload: { content: source } }];
}

/** 历史事件名归一：兼容下划线 / 连字符 / 驼峰 / 大小写 */
function normalizeHistoryEventName(value: unknown) {
  return String(value || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

/**
 * 历史回看时不重放的瞬时 / 动作类事件：
 * 过程提示、加急、音色 / 语言 / 外观切换、二维码跳转等只在实时生效，
 * 其余事件一律按实时 `createDifyEventNormalizer` + `applyEventToBlocks` 同一套口径还原，
 * 不再用白名单枚举 —— 避免新增 event 或后端换名时历史卡片被静默吞掉。
 */
const HISTORY_IGNORE_EVENTS = new Set([
  "tips",
  "emergency",
  "voice_style",
  "language_switch",
  "color_switch",
  "qrcode",
  "assistant_scene",
  "status",
  "subtitle",
  "think",
  "reasoning_chunk",
  "agent_thought",
  "ping",
  "error",
  "message_start",
  "message_end",
  "workflow_started",
  "workflow_finished",
  "workflow_paused",
  "node_started",
  "node_finished",
  "node_retry",
]);

/** 正文也要从 events 还原；只跳过临时提示 / 思考 / 过程状态等非展示块。 */
const HISTORY_SKIP_BLOCK_TYPES = new Set([
  "tips",
  "think",
  "status",
  "error",
  "tool_call",
]);

/**
 * 折叠后事件名直接还原，不再二次过实时归一化器（否则会被当成未知事件丢掉）。
 * 同时兼容历史里以 `event=gantt / navigation` 落库的卡片。
 */
function normalizedHistoryEvents(
  eventName: string,
  payload: Record<string, unknown>,
  fallbackRefs: Record<string, unknown>,
): ChatStreamEvent[] {
  const detail = asRecord(payload.data) || payload;
  const refs = getReferences({ ...fallbackRefs, ...payload });
  const toSpeech = (text: unknown): ChatStreamEvent[] => {
    const clean = String(text || "").trim();
    return clean ? [{ event: "speech", ...refs, data: { text: clean, type: "voice" } }] : [];
  };
  switch (eventName) {
    case "speech":
      return toSpeech(detail.text ?? payload.text);
    case "answer":
    case "text": {
      const text = pickFirstText(detail, ["content", "text", "answer", "message"])
        || (typeof payload.data === "string" ? payload.data.trim() : "");
      if (!text) return [];
      return [{ event: "message", ...refs, answer: text, replace: detail.is_delta === false }];
    }
    case "chart": {
      const option = asRecord(detail.option) || detail;
      if (!Object.keys(option).length) return [];
      const layout = detail.layout && typeof detail.layout === "object" ? detail.layout : undefined;
      return [{ event: "chart", ...refs, data: { option, ...(layout ? { layout } : {}) } }];
    }
    case "guide_step": {
      // 与实时 event=step 一致：展开成步骤条 + 每步详情卡
      const expanded = expandStepBlocks({ type: "guide-step", payload: detail });
      return expanded.map((item): ChatStreamEvent => item.type === "guide-step"
        ? { event: "guide_step", ...refs, data: item.payload }
        : { event: "guide_check", ...refs, data: item.payload });
    }
    case "guide_check":
      return [{ event: "guide_check", ...refs, data: detail }];
    case "guide_lead":
      return [{ event: "guide_lead", ...refs, data: detail }];
    case "ask_slot":
      return [{ event: "ask_slot", ...refs, data: detail }];
    case "guide_suggestion":
      return [{ event: "guide_suggestion", ...refs, data: detail }];
    case "assistant_navigation":
      return [{ event: "assistant_navigation", ...refs, data: detail }];
    case "gantt":
      return [{ event: "gantt", ...refs, data: detail }];
    case "navigation": {
      const block = parseGuideBlock({ type: "navigation", data: detail })
        || parseAskBlock({ type: "navigation", data: detail });
      if (block?.type === "assistant-navigation") {
        return [{ event: "assistant_navigation", ...refs, data: block.payload }];
      }
      return [];
    }
    default:
      return [];
  }
}

const HISTORY_ENVELOPE_KEYS = ["data", "payload", "event_data", "eventData"] as const;

const HISTORY_PAYLOAD_FIELDS = [
  "items",
  "option",
  "options",
  "steps",
  "evidence",
  "columns",
  "rows",
  "url",
  "video_url",
  "file_url",
  "src",
  "text",
  "content",
  "answer",
  "message",
  "title",
  "series",
  "xAxis",
  "yAxis",
  "chunk_id",
  "caption",
];

interface UnwrappedHistoryEvent {
  eventName: string;
  payload: Record<string, unknown>;
}

function parseHistoryDetail(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return value;
  try {
    return JSON.parse(trimmed);
  }
  catch {
    return value;
  }
}

/** 事件记录：对象、[event, data] 二元组，或单条 JSON 字符串 */
function historyRecord(entry: unknown): Record<string, unknown> | null {
  const direct = asRecord(entry);
  if (direct) return direct;
  if (typeof entry === "string" && entry.trim()) {
    try {
      return historyRecord(JSON.parse(entry));
    }
    catch {
      return null;
    }
  }
  if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string") {
    return { event: entry[0], data: entry[1] };
  }
  return null;
}

/** 把 events 统一成待处理的记录列表：数组、序列化字符串、按事件名分组的对象映射 */
function historyEventList(events: unknown, depth = 0): unknown[] {
  if (depth > 3 || events == null) return [];
  if (Array.isArray(events)) return events;
  if (typeof events === "string") {
    const trimmed = events.trim();
    if (!trimmed) return [];
    try {
      return historyEventList(JSON.parse(trimmed), depth + 1);
    }
    catch {
      return [];
    }
  }
  const record = asRecord(events);
  if (!record) return [];
  if (record.event || record.type) return [record];
  return Object.entries(record).map(([key, value]) => {
    const detail = asRecord(parseHistoryDetail(value));
    if (!detail) return { event: key, data: value };
    return { event: detail.event || detail.type || key, ...detail, data: detail };
  });
}

function hasHistoryPayloadField(record: Record<string, unknown>) {
  return HISTORY_PAYLOAD_FIELDS.some(key => record[key] != null);
}

/**
 * 把单条历史事件剥成「事件名 + 扁平载荷」：
 * - 事件可能被存成 SSE 原始信封 `{ event, data: "<完整 JSON 字符串>" }`，
 *   字符串里还是 `{ event, data: {...} }`，要逐层剥开；
 * - 内层字段（answer / items / option / text …）同步合并到顶层，实时归一化器与
 *   历史直连还原共用同一份口径；
 * - 事件名以内层更具体的事件为准，兼容外层只是 `message` 包装的情况。
 */
function unwrapHistoryEvent(
  record: Record<string, unknown>,
  fallbackRefs: Record<string, unknown>,
): UnwrappedHistoryEvent {
  let eventName = normalizeHistoryEventName(record.event || record.type);
  let merged: Record<string, unknown> = { ...record };
  for (let depth = 0; depth < 4; depth += 1) {
    const key = HISTORY_ENVELOPE_KEYS.find(candidate => merged[candidate] != null);
    if (!key) break;
    const raw = parseHistoryDetail(merged[key]);
    if (Array.isArray(raw)) {
      merged = { ...merged, data: raw };
      break;
    }
    const detail = asRecord(raw);
    if (!detail) break;
    const innerName = normalizeHistoryEventName(detail.event || detail.type);
    if (innerName) eventName = innerName;
    const nestedKey = HISTORY_ENVELOPE_KEYS.find(candidate => detail[candidate] != null);
    // 同一事件载荷自身也可能带 data 字段（例如表格），只有看起来还是信封时才继续剥
    if (nestedKey && (innerName || !hasHistoryPayloadField(detail))) {
      merged = { ...merged, ...detail, [key]: detail[nestedKey] };
      continue;
    }
    merged = { ...merged, ...detail, data: detail };
    break;
  }
  return { eventName, payload: { ...fallbackRefs, ...merged } };
}

/** 未知事件名的兜底：按载荷形态识别常见卡片，避免后端新增 / 改名后历史卡片被静默吞掉 */
function inferHistoryBlocks(eventName: string, payload: Record<string, unknown>): ChatStreamEvent[] {
  const detail = asRecord(payload.data) || payload;
  const refs = getReferences(payload);
  const option = asRecord(detail.option) || (detail.series || detail.xAxis || detail.yAxis ? detail : null);
  if (option && Object.keys(option).length) {
    const layout = detail.layout && typeof detail.layout === "object" ? detail.layout : undefined;
    return [{ event: "chart", ...refs, data: { option, ...(layout ? { layout } : {}) } }];
  }
  const steps = Array.isArray(detail.steps) ? detail.steps : [];
  if (steps.length) {
    const expanded = expandStepBlocks({ type: "guide-step", payload: detail });
    return expanded.map((item): ChatStreamEvent => item.type === "guide-step"
      ? { event: "guide_step", ...refs, data: item.payload }
      : { event: "guide_check", ...refs, data: item.payload });
  }
  const rawItems = Array.isArray(detail.items)
    ? detail.items
    : (Array.isArray(detail.data) ? detail.data as unknown[] : []);
  if (rawItems.length && rawItems.some(item => typeof item === "string" || asRecord(item)?.url)) {
    const image = normalizeImageData({ items: rawItems });
    if (image) return [{ event: "image", ...refs, data: image }];
  }
  const url = pickFirstText(detail, ["url", "video_url", "videoUrl", "file_url", "fileUrl", "play_url", "playUrl", "src", "image_url", "imageUrl"]);
  if (url) {
    const isVideo = /\.(?:mp4|webm|mov|m3u8|flv|avi)(?:\?|$)/i.test(url) || /video/i.test(eventName);
    if (isVideo) {
      const video = normalizeVideoData(detail);
      if (video) return [{ event: "video", ...refs, data: video }];
    }
    const image = normalizeImageData({ items: [detail] });
    if (image) return [{ event: "image", ...refs, data: image }];
  }
  const evidence = Array.isArray(detail.evidence) ? detail.evidence : [];
  if (evidence.length) {
    const source = normalizeSourceData(detail);
    if (source) return [{ event: "source", ...refs, data: source }];
  }
  const columns = Array.isArray(detail.columns) ? detail.columns : [];
  if (columns.length) {
    const table = normalizeTableData(detail);
    if (table) return [{ event: "table", ...refs, data: table }];
  }
  const text = pickFirstText(detail, ["content", "text", "answer", "message"]);
  if (text && ["answer", "message", "text", "content", "agent_message", "message_replace"].includes(eventName)) {
    return [{ event: "message", ...refs, answer: text, replace: false }];
  }
  return [];
}

/**
 * 历史 `events` 的归一化入口，卡片还原与播报稿提取共用同一套宽容处理：
 * 兼容整条 events / 单条 event 为 JSON 字符串、data 为 JSON 字符串、option 挂顶层、
 * 事件名大小写 / 驼峰 / 连字符，以及历史消息自带的会话引用。
 */
function normalizeHistoryEvents(
  events: unknown,
  references?: { conversationId?: Identifier; messageId?: Identifier; taskId?: Identifier },
  accept?: (eventName: string) => boolean,
): ChatStreamEvent[] {
  const list = historyEventList(events);
  const normalize = createDifyEventNormalizer();
  // getReferences 只认 snake_case；这里补上历史消息自身的会话引用，
  // 否则归一化器会在会话引用校验处把事件判空丢掉。
  // 历史回看不该因为外层没带 message_id 就整条丢卡，缺省给一组稳定占位引用。
  const fallbackRefs = {
    conversation_id: references?.conversationId ?? "history-session",
    message_id: references?.messageId ?? "history-message",
    ...(references?.taskId != null ? { task_id: references.taskId } : {}),
  };
  const normalizedEvents: ChatStreamEvent[] = [];
  const pending = [...list];
  while (pending.length) {
    const entry = pending.shift();
    if (Array.isArray(entry) && !(entry.length === 2 && typeof entry[0] === "string")) {
      pending.unshift(...entry);
      continue;
    }
    const record = historyRecord(entry);
    if (!record) continue;
    const { eventName, payload } = unwrapHistoryEvent(record, fallbackRefs);
    if (!eventName) continue;
    if (accept && !accept(eventName)) continue;
    const media = parseMediaComponent(payload, true);
    if (media) {
      normalizedEvents.push({ event: media.type, ...getReferences(payload), data: media.payload });
      continue;
    }
    const direct = normalizedHistoryEvents(eventName, payload, fallbackRefs);
    if (direct.length) {
      normalizedEvents.push(...direct);
      continue;
    }
    // 统一事件名大小写与命名风格后再交给实时归一化器，避免 "ECHARTS" / "Image" 之类落空
    const normalized = normalize({ ...payload, event: eventName });
    const items = Array.isArray(normalized) ? normalized : [normalized];
    const validItems = items.filter((item): item is ChatStreamEvent => Boolean(item) && !(item instanceof Error));
    if (validItems.length) {
      normalizedEvents.push(...validItems);
      continue;
    }
    // 兜底：事件名没被实时归一化器识别，但载荷是常见卡片形态（图表 / 图片 / 表格 / 步骤 / 引用等）
    normalizedEvents.push(...inferHistoryBlocks(eventName, payload));
  }
  return normalizedEvents;
}

/**
 * 从历史消息附带的 `events` 数组还原富内容卡片。
 *
 * 新版 `/proxy/v1/messages` 不再把卡片塞进 `answer` 的 `<COMPONENT>` 标签，
 * 而是把本轮顶层事件存进 `events` 数组。这里复用 `createDifyEventNormalizer` +
 * `applyEventToBlocks` 的同一套归一化与折叠规则，保证历史与实时口径一致；
 * 正文与卡片按事件顺序折叠，瞬时状态事件不重放。
 */
export function extractDifyHistoryEventBlocks(
  events: unknown,
  references?: { conversationId?: Identifier; messageId?: Identifier; taskId?: Identifier },
): DifyHistoryBlockData[] {
  let folded: AiBlock[] = [];
  for (const item of normalizeHistoryEvents(events, references, name => !HISTORY_IGNORE_EVENTS.has(name))) {
    folded = applyEventToBlocks(folded, item).blocks;
  }
  const blocks = folded
    .filter(block => !HISTORY_SKIP_BLOCK_TYPES.has(block.type))
    .map(block => ({ type: block.type as DifyHistoryBlockData["type"], payload: block.payload }));
  if (!blocks.length && events && (!Array.isArray(events) || events.length)) {
    logger.warn("历史 events 未还原出展示卡片", { events: JSON.stringify(events).slice(0, 600) });
  }
  return blocks;
}

/**
 * 从历史 `events` 还原本轮播报稿（顶层 `event=voice` 的 `data.text`）。
 * 实时链路里这条事件产出 `speech` → `snapshot.speechText` → 挂在消息上给气泡播音按钮用；
 * 历史链路之前只还原卡片、丢了 speechText，导致回看历史时点播放报按钮取不到文本、
 * 不会请求 `/speech/tts/v2/stream`。这里按同一归一化口径补回，保持与实时一致。
 */
export function extractDifyHistorySpeechText(
  events: unknown,
  references?: { conversationId?: Identifier; messageId?: Identifier; taskId?: Identifier },
): string {
  let speechText = "";
  for (const item of normalizeHistoryEvents(
    events,
    references,
    name => name === "voice" || name === "speech",
  )) {
    if (item.event !== "speech") continue;
    const text = String(item.data?.text || "").trim();
    if (!text) continue;
    speechText = speechText && !text.startsWith(speechText) ? speechText + text : text;
  }
  return speechText;
}

/**
 * 历史消息是一段完整文本，不需要处理跨 SSE 分片；仅提取 SANVIST answer 事件的正文。
 * 若不包含有效 SANVIST 事件，按普通 Dify answer 原样返回。
 */
export function extractSanvistAnswer(value: unknown) {
  const source = String(value || "");
  const pattern = /<SANVIST>([\s\S]*?)<\/SANVIST>/g;
  let foundProtocol = false;
  let foundAnswer = false;
  let answer = "";
  let plainText = "";
  let cursor = 0;
  while (true) {
    const match = pattern.exec(source);
    if (!match) break;
    plainText += source.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    try {
      const customEvent = asRecord(JSON.parse(match[1]));
      const difyEvent = String(customEvent?.dify_event || "");
      const isLegacyEvent = ["status", "answer", "done"].includes(String(customEvent?.event || ""));
      const isDifyNodeEvent = ["node_started", "node_retry", "node_finished", "workflow_finished"].includes(difyEvent);
      if (!customEvent || (!isLegacyEvent && !isDifyNodeEvent)) {
        continue;
      }
      foundProtocol = true;
      if (customEvent.event !== "answer") continue;
      const data = asRecord(customEvent.data) || {};
      const content = String(data.content || "");
      foundAnswer = true;
      answer = data.is_delta === false ? content : `${answer}${content}`;
    } catch {
      // 非法的协议块不进入历史正文。
    }
  }
  plainText += source.slice(cursor);
  // 只有自定义 answer 事件才用其累积正文；节点状态协议不能吞掉标签外的标准 Dify 回答。
  if (foundAnswer) return answer;
  return foundProtocol ? plainText : source;
}

/** 将页面内部的 camelCase 参数转换成 Dify 标准请求格式。 */
export function toDifyChatMessagesRequest(params: SendChatMessageParams): DifyChatMessagesRequest {
  return {
    user: String(params.user || ""),
    inputs: params.inputs || {},
    query: String(params.query || ""),
    response_mode: params.responseMode ?? "streaming",
    conversation_id: params.conversationId ?? "",
    files: (params.files || []).map(file => file.transferMethod === "local_file"
      ? {
          type: file.type,
          transfer_method: file.transferMethod,
          upload_file_id: file.uploadFileId,
        }
      : {
          type: file.type,
          transfer_method: file.transferMethod,
          url: file.url,
        }),
    interaction: params.interaction ?? null,
  };
}

/**
 * 建立单次请求的 Dify SSE 归一化器。
 * Agent 会先发 agent_message 增量，随后以 message 发完整答案；后者需要替换而不是追加。
 */
export function createDifyEventNormalizer() {
  let receivedAgentMessage = false;
  let isWorkflowStream = false;
  let protocolBuffer = "";
  let wrappedAnswerBuffer = "";
  let receivedSanvistEvent = false;
  /** 正文是否已经从流里拿到过（workflow_finished 的 outputs.answer 通常与流式正文重复） */
  let receivedAnswer = false;
  let receivedPositionedMedia = false;
  let receivedTips = false;
  const receivedVoiceTexts = new Set<string>();
  /**
   * 播报稿统一出口：新版 /chat-messages 的顶层 `event=voice`（data.text）与老的
   * `<COMPONENT type=voice>` 标签都走这里，按文本去重，避免同一段被两种来源拼两遍。
   * 产出 speech 事件后，下游 speechText → 流式听播 / 气泡播音按钮 / 顶部播音开关
   * 三条链路都不用改，仍共用同一份 speechText。
   */
  function emitSpeech(
    text: unknown,
    refs: { conversationId?: Identifier; messageId?: Identifier; taskId?: Identifier },
    scene?: string,
  ): ProtocolEvent | null {
    const clean = String(text || "").trim();
    if (!clean || receivedVoiceTexts.has(clean)) return null;
    receivedVoiceTexts.add(clean);
    return {
      event: "speech",
      ...refs,
      data: { text: clean, type: "voice", ...(scene !== undefined ? { scene } : {}) },
    };
  }
  /** Chatflow 通常先发 message_end，后发 workflow_finished；先暂存，等待后者提供总耗时。 */
  let pendingMessageEnd: {
    conversationId: Identifier;
    messageId: Identifier;
    taskId?: Identifier;
  } | null = null;
  /**
   * 协议开标签正则（与 PROTOCOL_MARKERS 同步）：workflow_finished 里只有 outputs.answer
   * 带这些标记时才值得交给 extractSanvistEvents 解析；纯正文保持原样只进 metadata，
   * 避免被按 message 事件渲染成 answer 气泡、改动首页 / 听汇报等其他页面的既有行为。
   */
  const protocolOpenPattern = new RegExp(
    `<(?:${PROTOCOL_MARKERS.map(marker => marker.slice(1, -1)).join("|")})>`,
    "i",
  );

  function extractSanvistEvents(
    value: string,
    references: { conversationId: Identifier; messageId: Identifier; taskId?: Identifier },
    replaceFirstAnswer: boolean,
    /** 只解析卡片、丢掉正文：workflow_finished 重放 outputs.answer 时用，正文早已流式给过 */
    skipAnswers = false,
    wrappedAnswer = false,
  ): ChatStreamEvent[] {
    const events: ChatStreamEvent[] = [];
    let shouldReplace = replaceFirstAnswer;
    const appendAnswer = (content: unknown, replace = false) => {
      const answer = String(content || "");
      if (!answer) return;
      // 自定义事件包尾通常会带一个协议换行符；它不是回答内容，不能创建空 answer block。
      if ((receivedSanvistEvent || (receivedTips && !receivedAnswer)) && !answer.trim()) return;
      if (skipAnswers) return;
      events.push({
        event: "message",
        ...references,
        answer,
        replace: shouldReplace || replace,
      });
      shouldReplace = false;
      receivedAnswer ||= Boolean(answer.trim());
    };

    /** GUIDE 卡片入队；步骤卡 / 追问卡都要自动弹起等用户选，其余卡片交给对应 block 渲染。 */
    const appendGuideEvent = (guideBlock: { type: GuideBlockType; payload: Record<string, unknown> }) => {
      // 已被顶层 event 接管的卡片在展开前就由 appendGuideBlock 拦掉，不会走到这里。
      // 这里只保留 guide-check（独立的 type=check 标签，作业协同核对任务仍在用）等仍走标签的分支。
      if (guideBlock.type === "guide-step") {
        events.push({ event: "guide_step", ...references, data: { ...guideBlock.payload, auto_open: true } });
        return;
      }
      if (guideBlock.type === "guide-suggestion") {
        events.push({ event: "guide_suggestion", ...references, data: { ...guideBlock.payload, auto_open: true } });
        return;
      }
      // 开场引导卡：正文 + 选项，就地渲染，不弹层
      if (guideBlock.type === "guide-lead") {
        events.push({ event: "guide_lead", ...references, data: guideBlock.payload });
        return;
      }
      if (guideBlock.type === "guide-check") {
        events.push({ event: "guide_check", ...references, data: guideBlock.payload });
        return;
      }
      events.push({ event: guideBlock.type, ...references, data: guideBlock.payload });
    };

    /**
     * 标签解析出的 GUIDE 卡片统一入口：已被顶层 event 接管的类型在展开前就整卡丢弃，
     * 避免 step 展开出的 guide-check 详情卡从标签路径漏出（顶层 event=step 会自己展开一遍）。
     * image / source / suggestion / guide-suggestion / video 也走这里，老标签只吞源码、不再产出事件；
     * 历史消息解析（extractDifyHistoryBlocks）仍保留老标签兼容。
     */
    const appendGuideBlock = (guideBlock: { type: GuideBlockType; payload: Record<string, unknown> }) => {
      if (guideBlock.type === "image" || guideBlock.type === "source" || guideBlock.type === "suggestion"
        || guideBlock.type === "guide-suggestion" || guideBlock.type === "guide-step"
        || guideBlock.type === "guide-lead" || guideBlock.type === "video") {
        return;
      }
      expandStepBlocks(guideBlock).forEach(item => appendGuideEvent(item));
    };

    const markers = wrappedAnswer ? [TIPS_OPEN] : PROTOCOL_MARKERS;
    let buffer = (wrappedAnswer ? wrappedAnswerBuffer : protocolBuffer) + value;
    while (buffer) {
      // 只换 ASCII 大小写，保证匹配位置与原正文一致（如 ß 转大写会多一个字符）。
      const upperBuffer = buffer.replace(/[a-z]+/g, text => text.toUpperCase());
      const starts = markers
        .map(marker => upperBuffer.indexOf(marker))
        .filter(index => index >= 0);
      const start = starts.length ? Math.min(...starts) : -1;
      if (start < 0) {
        // 标签可能刚好被 SSE 分片切开，保留与任一起始标签相符的末尾。
        // lib 锁在 es2018，这里不能用 flatMap（ES2019）。
        let suffixLength = 0;
        for (const marker of markers) {
          for (let length = 1; length < marker.length; length += 1) {
            if (upperBuffer.endsWith(marker.slice(0, length))) {
              suffixLength = Math.max(suffixLength, length);
            }
          }
        }
        appendAnswer(buffer.slice(0, -suffixLength || undefined));
        buffer = suffixLength ? buffer.slice(-suffixLength) : "";
        break;
      }

      if (start > 0) {
        appendAnswer(buffer.slice(0, start));
        buffer = buffer.slice(start);
      }

      const openMarker = markers.find(marker => upperBuffer.startsWith(marker, start));
      if (!openMarker) break;
      const tag = openMarker.slice(1, -1);
      const closeMarker = `</${tag}>`;
      const end = upperBuffer.indexOf(closeMarker, start + openMarker.length) - start;
      if (end < 0) break;

      const raw = buffer.slice(openMarker.length, end);
      buffer = buffer.slice(end + closeMarker.length);
      if (tag === "TIPS") {
        // 老 <TIPS> 标签不再作为提示依据：只吞掉源码，避免漏进气泡或播报；提示统一走顶层 event=tips。
        continue;
      }
      try {
        const parsed = asRecord(JSON.parse(raw));
        if ((tag === "COMPONENT" || tag === "ASK" || tag === "GUIDE")
          && String(parsed?.type || "").toLowerCase() === "voice") {
          const voiceScene = String(parsed?.scene || (tag === "GUIDE" ? "guide" : "")).toLowerCase();
          const text = String(asRecord(parsed?.data)?.text || "").trim();
          receivedSanvistEvent = true;
          // 老数据兼容：标签里的 voice 仍可产出播报稿。新接口以顶层 event=voice 为准，
          // emitSpeech 按文本去重，避免同一段既走标签又走顶层事件时被拼两遍。
          const speech = emitSpeech(text, references, voiceScene);
          if (speech) events.push(speech);
          if (speech && voiceScene === "guide") {
            /**
             * guide 场景再落一个 voice 块：老师傅（非分步骤）模式下显示在回答内容顶部
             * 并参与播报 —— collectAnswerText 把导语拼在正文前，渲染时正文里重复的导语会被剔掉；
             * 新手模式由消费侧按 operator_role 过滤。
             */
            appendGuideEvent({ type: "voice", payload: { text } });
          }
          continue;
        }
        let customEvent = parsed;
        if (tag === "COMPONENT") {
          // 新版包装层：按 scene 解包；voice 等播报专用场景不进正文，避免 JSON 泄漏到气泡与 TTS。
          const component = parsed ? unwrapComponent(parsed) : null;
          if (!component) {
            receivedSanvistEvent = true;
            continue;
          }
          customEvent = component.payload;
          if (component.kind === "guide") {
            const guideBlock = parseGuideBlock(customEvent);
            if (guideBlock) appendGuideBlock(guideBlock);
            receivedSanvistEvent = true;
            continue;
          }
          if (component.kind === "ask") {
            const askEvent = parseAskStreamEvent(customEvent);
            if (askEvent) events.push({ event: askEvent.event, ...references, data: askEvent.data });
            receivedSanvistEvent = true;
            continue;
          }
        }
        if (tag === "GUIDE") {
          const guideBlock = parseGuideBlock(customEvent);
          if (guideBlock) appendGuideBlock(guideBlock);
          receivedSanvistEvent = true;
          continue;
        }
        if (tag === "ASK") {
          const askEvent = parseAskStreamEvent(customEvent);
          if (askEvent) events.push({ event: askEvent.event, ...references, data: askEvent.data });
          receivedSanvistEvent = true;
          continue;
        }
        const customData = asRecord(customEvent?.data) || {};
        const difyEvent = String(customEvent?.dify_event || "");
        const title = getSanvistNodeTitle(customEvent || {}, customData);
        if (difyEvent === "node_started" || difyEvent === "node_retry") {
          receivedSanvistEvent = true;
          if (title && !isHiddenSanvistTitle(title)) {
            events.push({ event: "subtitle", ...references, message: title });
          }
        } else if (difyEvent === "node_finished") {
          receivedSanvistEvent = true;
          // 成功完成不闪回标题；失败和异常才展示当前节点，帮助定位执行问题。
          if (isFailedSanvistEvent(customEvent || {}, customData) && title && !isHiddenSanvistTitle(title)) {
            events.push({ event: "subtitle", ...references, message: title });
          }
        } else if (difyEvent === "workflow_finished") {
          receivedSanvistEvent = true;
          // 包装在协议块里的 workflow_finished 也可能带跳转目标（口径与顶层事件一致）
          const wrappedOutputs = asRecord(customData.outputs) || {};
          const wrappedTarget = String(wrappedOutputs.target ?? customData.target ?? "").trim();
          if (ASSISTANT_SCENE_TARGETS.has(wrappedTarget)) {
            events.push({ event: "assistant_scene", ...references, data: { target: wrappedTarget } });
          }
          events.push({ event: "subtitle", ...references, message: "" });
        } else if (customEvent?.event === "status") {
          receivedSanvistEvent = true;
          const message = String(customData.message || "").trim();
          if (message) events.push({ event: "subtitle", ...references, message });
        } else if (customEvent?.event === "answer") {
          receivedSanvistEvent = true;
          const replace = customData.is_delta === false;
          if (replace) wrappedAnswerBuffer = "";
          const answerEvents = extractSanvistEvents(
            String(customData.content || ""),
            references,
            shouldReplace || replace,
            skipAnswers,
            true,
          );
          events.push(...answerEvents);
          if (answerEvents.some(event => event.event === "message")) shouldReplace = false;
        } else if (customEvent?.event === "done") {
          receivedSanvistEvent = true;
          events.push({ event: "subtitle", ...references, message: "" });
        }
      } catch (error) {
        // 自定义标记内容不完整或不合法时直接忽略，避免协议文本泄漏到用户回答；日志留作排查线索。
        logger.warn("忽略无法解析的协议块", { tag, raw: raw.slice(0, 120), error });
      }
    }
    if (wrappedAnswer) wrappedAnswerBuffer = buffer;
    else protocolBuffer = buffer;
    return events;
  }

  return (payload: unknown): ChatStreamEvent | ChatStreamEvent[] | Error | null => {
    const data = asRecord(payload);
    if (!data) return null;

    const event = String(data.event || "");
    // 新版媒体帧无 scene、data.id 或 message_id：直接按 SSE 到达位置落块。
    const media = parseMediaComponent(data);
    if (media) {
      receivedPositionedMedia = true;
      return { event: media.type, ...getReferences(data), data: media.payload };
    }
    if (event === "sanvist/component") return null;
    if (event === "workflow_started") isWorkflowStream = true;
    if (event === "ping" || event === "message_file" || event === "tts_message" || event === "tts_message_end"
      || event.startsWith("iteration_")
      || event.startsWith("loop_") || event === "agent_log" || event === "human_input_required") {
      return null;
    }
    if (event === "error") return new Error(String(data.message || data.code || "Dify 对话请求失败"));

    /**
     * 临时提示：新版 /chat-messages 用顶层 `event=tips` 下发，`data.text` 是提示文案。
     * 展示 / 正式正文到达后清除的逻辑仍走既有 TipsEvent 链路，这里只取文本并记账。
     * 放在会话引用校验之前：提示事件可能单独下发、不带 conversation_id / message_id。
     */
    if (event === "tips") {
      const text = String(asRecord(data.data)?.text || data.text || "").trim();
      receivedTips ||= Boolean(text);
      return text ? { event: "tips", ...getReferences(data), text } : null;
    }

    /**
     * 语音播报稿：新版 /chat-messages 把要念的文本放在顶层 `event=voice` 的 `data.text` 里，
     * 不再塞进 answer 的 `<COMPONENT type=voice>` 标签。它不落气泡、不进正文，只决定这一轮念什么。
     * 放在 conversation_id / message_id 校验之前：播报事件可能单独下发、不带会话引用。
     */
    if (event === "voice") {
      return emitSpeech(String(asRecord(data.data)?.text || ""), getReferences(data));
    }

    /**
     * 音色切换回执：新版 /chat-messages 用顶层 `event=voice_style` 下发，
     * `data.style` 就是用户选中后「已经切换好」的音色值。它不落气泡、不进正文，
     * 只把值带上快照，由消费侧落本机存储 + `PUT /settings`，后续 TTS 直接取它。
     * 之前是从正文的 `<VOICE_STYLE style="…">` 标签判断的，现在改走这个事件。
     * 放在 conversation_id / message_id 校验之前：回执可能单独下发、不带会话引用。
     */
    if (event === "voice_style") {
      const style = String(asRecord(data.data)?.style || "").trim();
      if (!style) return null;
      return { event: "voice_style", ...getReferences(data), data: { style } };
    }

    /**
     * 语言切换指令：新版 /chat-messages 用顶层 `event=language_switch` 下发，
     * `data.language` 是 zh / en（大小写不敏感）。不落卡片、不进正文，只把目标语言带进快照；
     * 消费侧沿用原有 applyLanguageSwitch → settingsStore.setLanguage 逻辑：
     * zh → zh_CN、en → en_US，同时切 i18n / header 并落 `/settings`，未知值仍直接忽略。
     * 放在会话引用校验之前：回执可能单独下发、不带 conversation_id / message_id。
     */
    if (event === "language_switch") {
      const language = String(asRecord(data.data)?.language || "").trim().toLowerCase();
      if (!language) return null;
      return { event: "language_switch", ...getReferences(data), data: { language } };
    }

    /**
     * 外观切换指令：新版 /chat-messages 用顶层 `event=color_switch` 下发，
     * `data.mode` 是 dark / light（大小写不敏感）。只认这两个值，`system` 及其它值忽略 ——
     * 「跟随系统」仍由设置弹层负责，不由对话指令驱动。
     * 不落气泡、不进正文，只把 mode 带进快照；消费侧沿用原有 applyColorSwitch →
     * settingsStore.setAppearance 逻辑切深浅色并落 `/settings`。
     * 放在会话引用校验之前：回执可能单独下发、不带 conversation_id / message_id。
     */
    if (event === "color_switch") {
      const mode = String(asRecord(data.data)?.mode || "").trim().toLowerCase();
      if (mode !== "dark" && mode !== "light") return null;
      return { event: "color_switch", ...getReferences(data), data: { mode } };
    }

    /**
     * 二维码回答回执：新版 /chat-messages 用顶层 `event=qrcode` 直接下发，
     * 触发原来靠正文 `<QRCODE>正文</QRCODE>` 标签判断的跳转逻辑。`data.text` 是气泡文案
     * （为空则按老写法收掉气泡），`data.content` 是二维码编码内容（兼容 qrcode_content / qrcode 字符串）。
     * 它不落气泡、不进正文，只把信号带进快照；放在会话引用校验之前，回执可能单独下发。
     */
    if (event === "qrcode") {
      const detail = asRecord(data.data) || {};
      const text = String(detail.text || "").trim();
      const content = String(
        detail.content || detail.qrcode_content || (typeof detail.qrcode === "string" ? detail.qrcode : ""),
      ).trim();
      return { event: "qrcode", ...getReferences(data), data: { text, content } };
    }

    /**
     * 异常全部加急回执：新版 /chat-messages 用顶层 `event=emergency` 直接下发，
     * 作为「这一轮把异常列表全部加急」的权威触发信号，走原来 <EMERGENCY> 标签的同一套加急逻辑
     * （见 useChatSend 的 resolveEmergencyTurn / urgentAllReportInsightEvents）。
     * 不落卡片、不进正文，只把信号带进快照；放在会话引用校验之前，回执可能单独下发。
     * 老 <EMERGENCY> 标签与 metadata.emergency 仍作为兜底保留，逻辑不变。
     */
    if (event === "emergency") {
      return { event: "emergency", ...getReferences(data), data: {} };
    }

    /**
     * 图片卡：新版 /chat-messages 用顶层 `event=image` 直接下发，`data.items[]`
     * 与老 `<COMPONENT scene=guide type=image>` 标签同一套归一化规则；
     * 相邻图片合并 / 去重仍由 chatStreamParser 的 upsertImageBlocks 处理。
     * 放在会话引用校验之前：卡片事件可能单独下发、不带 conversation_id / message_id。
     * 老标签只吞源码、不再产出事件；历史消息解析（extractDifyHistoryBlocks）仍保留标签兼容。
     */
    if (event === "image") {
      const detail = asRecord(data.data) || data;
      const payload = normalizeImageData(detail);
      if (!payload) return null;
      return { event: "image", ...getReferences(data), data: payload };
    }

    /**
     * 视频卡：新版 /chat-messages 用顶层 `event=video` 直接下发，`data.url` 必填，
     * 其余字段原样透传；与老 `<COMPONENT scene=guide type=video>` 标签同一套归一化规则。
     * 放在会话引用校验之前：视频事件可能单独下发、不带 conversation_id / message_id，
     * 否则会被引用校验直接丢掉，出现「接口有 event=video 但页面不展示」。
     */
    if (event === "video") {
      let detail = asRecord(data.data) || data;
      if (typeof data.data === "string") {
        try {
          detail = asRecord(JSON.parse(data.data)) || data;
        }
        catch {
          // 解析不了就保留原样，交给归一化器判空
        }
      }
      const payload = normalizeVideoData(detail);
      if (!payload) return null;
      return { event: "video", ...getReferences(data), data: payload };
    }

    /**
     * 表格：新版 /chat-messages 用顶层 `event=table` 直接下发，`data.format=markdown`
     * 时取 `data.content` 按 Markdown 表格解析，否则取 `data.columns` / `data.rows`；
     * 与老标签共用 normalizeTableData，展示仍由 chatStreamParser 的 case "table" → TableBlock 完成。
     * 放在会话引用校验之前：表格事件可能单独下发、不带 conversation_id / message_id。
     * 老标签只吞源码、不再产出事件；历史消息解析（extractDifyHistoryBlocks）仍保留标签兼容。
     */
    if (event === "table") {
      const detail = asRecord(data.data) || data;
      const payload = normalizeTableData(detail);
      if (!payload) return null;
      return { event: "table", ...getReferences(data), data: payload };
    }

    const { conversationId, messageId, taskId } = getReferences(data);
    if (conversationId == null || messageId == null) return null;

    /**
     * 指导步骤卡：新版 /chat-messages 用顶层 `event=step` 直接下发，`data` 即原来的
     * steps 组件 data（也兼容 `data.data` 包装）。与老 `<COMPONENT scene=guide type=step>`
     * 标签一样展开成「一张步骤卡 + 每步一张详情卡」，两张卡靠 step_id 关联，下游
     * chatStreamParser 分别落 guide-step / guide-check 块，展示 / 交互逻辑不变。
     */
    if (event === "step") {
      const scene = String(data.scene || "").trim().toLowerCase();
      // 作业协同的多步骤表单（scene=task）与指导步骤卡（scene=guide，或旧数据缺省 scene）同 event 名，
      // 按 scene 分流，避免把作业协同的填空题/选择题当成指导步骤卡展开。
      if (scene === "task" || scene === "ask" || scene === "test") {
        const detail = asRecord(data.data) || data;
        const askEvent = parseAskStreamEvent({ scene, type: "step", data: detail });
        if (!askEvent) return null;
        return {
          event: askEvent.event,
          conversationId,
          messageId,
          taskId,
          data: askEvent.data,
        };
      }
      const detail = asRecord(data.data) || data;
      const payload = normalizeGuideStepData(detail);
      if (!payload) return null;
      const refs = { conversationId, messageId, taskId };
      const block = { type: "guide-step" as const, payload };
      return expandStepBlocks(block).map((item): ChatStreamEvent => {
        if (item.type === "guide-step") {
          return { event: "guide_step", ...refs, data: { ...item.payload, auto_open: true } };
        }
        return { event: "guide_check", ...refs, data: item.payload };
      });
    }

    /**
     * 开场引导卡：新版 /chat-messages 用顶层 `event=lead` 直接下发，产出 guide_lead
     * 事件落 guide-lead 块；与老 `<COMPONENT scene=guide type=lead>` 标签同一套规则。
     */
    if (event === "lead") {
      const detail = asRecord(data.data) || data;
      const payload = normalizeGuideLeadData(detail);
      if (!payload) return null;
      return { event: "guide_lead", conversationId, messageId, taskId, data: payload };
    }

    /**
     * 选择槽位：新版 /chat-messages 用顶层 `event=slot` 直接下发选择框，
     * `data.slot_name` 为 voice_style / response_language 时取 `data.options`
     * （label 给人看、value 作为值）渲染成气泡内联选择框。之前是从 answer 正文的
     * `<COMPONENT type="slot">` 标签里判断的，现在改走这个事件；映射到 ask_slot 后，
     * 展示 / 点选提交全部复用既有链路，气泡与抽屉都不用改。
     * `selection === "single"` 为单选，multiple 为多选，缺省按单选。
     */
    if (event === "slot") {
      const detail = asRecord(data.data) || {};
      const slotName = String(detail.slot_name || "").trim();
      if (slotName !== "voice_style" && slotName !== "response_language") return null;
      const mode = String(detail.selectionMode ?? detail.selection ?? "single").toLowerCase();
      const slot = parseAskSlotPayload({
        ...detail,
        selection: mode === "multiple" ? "multiple" : "single",
        // 回答语言按 value 提交，label 只做展示；它是顶层事件，不给老协议的「其他输入」胶囊
        ...(slotName === "response_language" ? { submit_value: true, ask_event: true } : {}),
      });
      if (!slot) return null;
      return {
        event: "ask_slot",
        conversationId,
        messageId,
        taskId,
        data: slot,
      };
    }

    /**
     * 追问选择卡：新版 /chat-messages 用顶层 `event=ask` 直接下发，
     * `data.options`（label 展示 / value 提交）与可选 `data.input.placeholder`（输入框占位）
     * 归一成 ask_slot 后复用气泡内联选择器与 sendAskSlotSelection 链路。
     * 与上面的 `slot`（音色专用）并列，同样需要会话引用把卡片挂到当前消息。
     */
    if (event === "ask") {
      const slot = parseTopLevelAsk(data);
      if (!slot) return null;
      return {
        event: "ask_slot",
        conversationId,
        messageId,
        taskId,
        data: slot,
      };
    }

    /**
     * 图表：新版 /chat-messages 用顶层 `event=echarts` 直接下发，`data` 就是 ECharts option
     * （兼容 `data.option` / `data.layout` 的包装形态）。归一成既有 chart 事件后，
     * 渲染与重放去重都走老链路；老 `<COMPONENT type="echarts">` 标签不再作为图表依据。
     * 与 ask/slot 一样需要会话引用把卡片挂到当前消息。
     */
    if (event === "echarts") {
      const detail = asRecord(data.data) || {};
      const option = asRecord(detail.option) || detail;
      if (!Object.keys(option).length) return null;
      const layout = detail.layout && typeof detail.layout === "object" ? detail.layout : undefined;
      return {
        event: "chart",
        conversationId,
        messageId,
        taskId,
        data: { option, ...(layout ? { layout } : {}) },
      };
    }

    /**
     * 来源引用：新版 /chat-messages 用顶层 `event=source` 直接下发，`data.evidence[]`
     * 只保留带 url 的条目后落 source 块（规则与老标签完全一致）。老 `<COMPONENT type=source>`
     * 标签在流式阶段不再产出，源码仍由协议层吞掉；历史消息解析仍走老标签。
     */
    if (event === "source") {
      const detail = asRecord(data.data) || data;
      const payload = normalizeSourceData(detail);
      if (!payload) return null;
      return {
        event: "source",
        conversationId,
        messageId,
        taskId,
        data: payload,
      };
    }

    /**
     * 推荐追问：新版 /chat-messages 用顶层 `event=suggestion` 直接下发，按 data 形态分两类：
     * - `data.items[].options[]`（多轮追问）→ guide_suggestion 块，与老标签一样 auto_open；
     * - `data.items[]`（普通推荐问题）→ suggestion 块，标题沿用「你还可以继续问」。
     * 规则与老 `<COMPONENT type=suggestion/options>` 标签完全一致，只是不再依赖标签判断。
     */
    if (event === "suggestion") {
      const detail = asRecord(data.data) || data;
      const guidePayload = normalizeGuideSuggestionData(detail);
      if (guidePayload) {
        return {
          event: "guide_suggestion",
          conversationId,
          messageId,
          taskId,
          data: { ...guidePayload, auto_open: true },
        };
      }
      const simplePayload = normalizeSimpleSuggestionData(detail);
      if (simplePayload) {
        return {
          event: "suggestion",
          conversationId,
          messageId,
          taskId,
          data: simplePayload,
        };
      }
      return null;
    }

    /**
     * 其余新版组件帧（table / multi_question / gantt / attachment / attachment_query / navigation /
     * check / image 等）：还原成旧 `<COMPONENT>` 的 `{ scene, type, data }` 结构后走同一套解析。
     * 上面的专用分支已优先处理 state 指令与 guide/ask 等高频组件，这里只兜底剩余类型。
     */
    if (COMPONENT_EVENT_TYPES.has(event.toLowerCase())) {
      const componentType = event.toLowerCase();
      const component = unwrapComponent({
        scene: normalizeComponentScene(componentType, data.scene),
        type: componentType,
        data: data.data,
      });
      if (!component) return null;
      const refs = { conversationId, messageId, taskId };
      if (component.kind === "guide") {
        const block = parseGuideBlock(component.payload);
        if (!block) return null;
        return expandStepBlocks(block).map((item): ChatStreamEvent => {
          if (item.type === "guide-step") {
            return { event: "guide_step", ...refs, data: { ...item.payload, auto_open: true } };
          }
          if (item.type === "guide-check") return { event: "guide_check", ...refs, data: item.payload };
          if (item.type === "guide-suggestion") {
            return { event: "guide_suggestion", ...refs, data: { ...item.payload, auto_open: true } };
          }
          if (item.type === "guide-lead") return { event: "guide_lead", ...refs, data: item.payload };
          return { event: item.type, ...refs, data: item.payload };
        });
      }
      if (component.kind === "ask") {
        const askEvent = parseAskStreamEvent(component.payload);
        return askEvent ? { event: askEvent.event, ...refs, data: askEvent.data } : null;
      }
      return null;
    }

    // 将 Dify 工作流节点事件折叠为回答卡片标题状态；不渲染节点详情，避免干扰最终回答。
    if (event === "workflow_started") {
      return {
        event: "status",
        conversationId,
        messageId,
        taskId,
        data: { node: "", message: "思考中", phase: "running" },
      };
    }
    if (event === "node_started" || event === "node_finished") {
      const node = asRecord(data.data) || data;
      const title = String(node.title || node.node_type || "思考");
      // 隐藏节点仍在工作流里执行，但不应打断用户看到的上一个可见状态。
      if (title.trim().startsWith("[HIDDEN]")) return null;
      return {
        event: "status",
        conversationId,
        messageId,
        taskId,
        data: {
          node: title,
          message: title,
          phase: event === "node_finished" ? "completed" : "running",
        },
      };
    }

    // Chatflow 结束事件包含工作流总耗时（elapsed_time，单位秒），优先以它作为气泡「已消耗时间」。
    // 标准事件顺序可能为 message_end -> workflow_finished，因此不能在收到 message_end 时立即结束消费。
    if (event === "workflow_paused" || event === "workflow_finished") {
      const workflow = asRecord(data.data) || {};
      const workflowOutputs = asRecord(workflow.outputs) || {};
      // 部分工作流只在 workflow_finished 里给最终答案（正文流里没有），带上它供占位回答判定使用
      const outputsAnswer = String(workflowOutputs.answer || "");
      /**
       * 跳转目标：工作流结束时在 `outputs.target` 下发（兼容 `data.data.target` / 事件顶层 `target`）。
       * - operations_assistant → 运营助手页 `/pages/index/index`
       * - work_guidance_assistant → 作业指导页
       * - task_coordination_assistant → 任务协同页
       * 由消费侧（useChatSend）映射成站内路由并直接切页。
       */
      const assistantTarget = String(
        workflowOutputs.target ?? workflow.target ?? data.target ?? "",
      ).trim();
      const status = String(workflow.status || "");
      const elapsedSeconds = Number(workflow.elapsed_time);
      const durationMs = Number.isFinite(elapsedSeconds)
        ? Math.round(elapsedSeconds * 1000)
        : null;
      const message = String(workflow.error || "") || null;
      const references = pendingMessageEnd || { conversationId, messageId, taskId };

      if (event === "workflow_paused" || status === "stopped") {
        return {
          event: "message_end",
          ...references,
          metadata: { is_end: true, status: "stopped", reason: "interrupt", duration_ms: durationMs, message },
        };
      }
      if (event === "workflow_finished") {
        // 部分工作流只在 workflow_finished 里给最终答案（正文流里没有）。
        // outputs.answer 可能带 <COMPONENT> 协议（如 guide-lead 机型选择卡），
        // 需要用 extractSanvistEvents 解析成对应事件，否则协议块不会渲染到气泡。
        //
        // 带协议标记，或已显示 TIPS 但还没收到正式正文时，才补解析输出。
        // 其他纯正文（如二维码占位 / 无备注正文）保持原样
        // 仅进 metadata.outputs_answer，避免被按 message 事件渲染成 answer 气泡，
        // 改动首页 / 听汇报等其他页面的既有行为。
        const parseOutputsAnswer = !receivedPositionedMedia && Boolean(outputsAnswer) && (
          protocolOpenPattern.test(outputsAnswer) || (receivedTips && !receivedAnswer)
        );
        /**
         * `<EMERGENCY>…</EMERGENCY>`：工作流结束时下发的「异常全部加急」标记。
         * 标签可能只写在 outputs 的其它字段里（不一定是 answer），所以整包扫一遍，
         * 命中后在 metadata 上带一个布尔标记，由消费侧触发批量加急；标签源码由消费侧剥离。
         */
        const emergencyTagged = /<EMERGENCY\b/i.test(JSON.stringify(workflow));
        // outputs.answer 是完整快照，不能接在流中尚未闭合的协议分片后面。
        if (parseOutputsAnswer) {
          protocolBuffer = "";
          wrappedAnswerBuffer = "";
          // voice 播报稿在流式阶段已收到过（顶层 event=voice 与标签语音都记在 receivedVoiceTexts），重放时若仍去重，
          // 重放事件序列里就没有 voice —— answer_layout 整体重建会替换掉流式阶段建的
          // voice 块，重建序列又不含导语，老师傅导语就只剩播报、不显示。
          // 重放是权威完整快照，先清掉去重记账让导语重新发出（speech 事件重设同值无害）。
          receivedVoiceTexts.clear();
        }
        // 收尾快照会重放已显示的提示，只补正式内容。
        const replayingTips = receivedTips;
        /**
         * outputs.answer 重放的两种形态：
         * - 流式正文没到过（receivedAnswer=false）：按完整事件流顺序入队（含正文），顺序天然正确；
         * - 流式正文已到过（receivedAnswer=true）：不能再「只补卡片」。Dify 的 message 流可能
         *   只先吐正文、<COMPONENT> 协议在 outputs.answer 里才出现（或晚到），流式阶段全部正文
         *   已拼进同一个 answer 块，后补的 image 块只能 append 到末尾——气泡就成了「先全部文本、
         *   后全部图片」。这里改发 answer_layout：携带按 outputs.answer 权威顺序完整解析的事件序列，
         *   由 chatStreamParser 从零重建块序列（图文交错）后整体替换，正文不会重复两份。
         */
        const parsedAnswerEvents = parseOutputsAnswer
          ? extractSanvistEvents(outputsAnswer, references, false, false)
          : [];
        const layoutEvents: ChatStreamEvent[] = parseOutputsAnswer && receivedAnswer && parsedAnswerEvents.length
          ? [{
              event: "answer_layout",
              ...references,
              data: { events: parsedAnswerEvents },
            }]
          : [];
        const answerEvents = parseOutputsAnswer && !receivedAnswer
          ? parsedAnswerEvents.filter(item => !replayingTips || item.event !== "tips")
          : [];
        return [
          ...layoutEvents,
          ...answerEvents,
          {
            event: "message_end",
            ...references,
            metadata: {
              is_end: true,
              status: status === "failed" ? "failed" : "succeeded",
              reason: status === "failed" ? "exception" : "normal",
              duration_ms: durationMs,
              message,
              outputs_answer: outputsAnswer.replace(TIPS_TAG_PATTERN, "") || undefined,
              assistant_target: assistantTarget || undefined,
              emergency: emergencyTagged || undefined,
            },
          },
        ];
      }
      return null;
    }

    if (event === "agent_message") {
      receivedAgentMessage = true;
      return extractSanvistEvents(String(data.answer || ""), { conversationId, messageId, taskId }, false);
    }
    if (event === "message") {
      return extractSanvistEvents(
        String(data.answer || ""),
        { conversationId, messageId, taskId },
        receivedAgentMessage,
      );
    }
    if (event === "message_replace") {
      return extractSanvistEvents(String(data.answer || ""), { conversationId, messageId, taskId }, true);
    }
    if (event === "agent_thought") {
      const message = String(data.thought || data.observation || "");
      if (!message) return null;
      return {
        event: "think",
        conversationId,
        messageId,
        taskId,
        data: {
          node: String(data.tool || `thought-${data.position || 0}`),
          message,
          phase: data.observation ? "completed" : "running",
        },
      };
    }
    if (event === "reasoning_chunk") {
      const detail = asRecord(data.data) || {};
      const message = String(detail.reasoning || "");
      const node = String(detail.node_id || "thinking");
      if (!message && !detail.is_final) return null;
      return {
        event: "think",
        conversationId,
        messageId,
        taskId,
        data: { node, message, append: true, phase: detail.is_final ? "completed" : "running" },
      };
    }
    if (event === "message_end") {
      if (isWorkflowStream) {
        pendingMessageEnd = { conversationId, messageId, taskId };
        return null;
      }
      const metadata = asRecord(data.metadata) || {};
      const usage = asRecord(metadata.usage) || {};
      const latency = Number(usage.latency);
      return {
        event: "message_end",
        conversationId,
        messageId,
        taskId,
        metadata: {
          is_end: true,
          status: "succeeded",
          reason: "normal",
          duration_ms: Number.isFinite(latency) ? Math.round(latency * 1000) : null,
        },
      };
    }
    return null;
  };
}
