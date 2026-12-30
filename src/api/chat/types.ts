export type Identifier = string | number;

export interface DeviceInfo {
  deviceId: string;
  deviceModel?: string;
}

export interface ChatInput extends Record<string, unknown> {
  channel?: string;
  deviceList?: DeviceInfo[];
  /** 机型标识：取 /user/device-models 的 modelKey，作业指导页用户选择后随对话透传 */
  device_model?: string;
  /** 讲解模式：取 /user/operator-roles 新老手对应的值，选择页选完后随对话透传 */
  operator_role?: string;
}

interface RemoteChatFile {
  type: string;
  transferMethod: "remote_url";
  url: string;
}

interface LocalChatFile {
  type: string;
  transferMethod: "local_file";
  uploadFileId: string;
}

/**
 * Dify files 参数：
 * - `remote_url` 为默认路径，url 取上传接口（aiFileUpload / /files/upload）返回的 source_url；
 * - `local_file` 仅在拿不到 source_url 时兜底，传 upload_file_id。
 */
export type ChatFile = LocalChatFile | RemoteChatFile;

export type ChatResponseMode = "streaming" | "blocking";

export interface SendChatMessageParams {
  query?: string;
  user?: string;
  conversationId: Identifier | null;
  language?: string;
  inputs?: ChatInput;
  files?: ChatFile[];
  responseMode?: ChatResponseMode;
  /**
   * 交互协议字段：无组件操作时传 null；用户操作 multi_question 组件后
   * 传本次操作对象数组（每道作答的题一项），并与根据选项/输入生成的 query 一起发送。
   */
  interaction?: ChatInteraction | ChatInteraction[] | null;
}

/** 交互组件选项：label 展示 / 回传文案，value 结构化值；disabled 为 true 时不可选。 */
export interface InteractionOption extends Record<string, unknown> {
  label: string;
  value: string;
  id?: string;
  disabled?: boolean;
}

/** 交互组件内联输入框 */
export interface InteractionInput extends Record<string, unknown> {
  placeholder?: string;
  required?: boolean;
}

/** 多问组件里的单个问题（COMPONENT type=multi_question / data.steps[]） */
export interface MultiQuestionStep extends Record<string, unknown> {
  /** 问题 ID，回传给 interaction.target.stepId */
  id: string;
  title: string;
  confirmation_question: string;
  options: InteractionOption[];
  selectionMode: "single" | "multiple";
  allowEmpty: boolean;
  input?: InteractionInput;
}

/** 多问组件载荷（SSE event=multi_question / COMPONENT type=multi_question 的 data） */
export interface MultiQuestionPayload extends Record<string, unknown> {
  /** 组件 ID，回传给 interaction.target.componentId */
  id: string;
  scene?: string;
  steps: MultiQuestionStep[];
}

/** 任务附件上传分组（upload interaction 的 payload.attachments 项） */
export interface TaskAttachmentUploadGroup extends Record<string, unknown> {
  "task-id": string;
  "task-name": string;
  /** 该任务下已上传图片的公网地址列表 */
  url_list: string[];
}

/** 任务附件按任务分组的文件（上传页回传 / 再次进入反显 / 拼接 upload interaction） */
export interface TaskAttachmentTaskGroup {
  "task-id": string;
  "task-name": string;
  files: TaskAttachmentFile[];
}

/** 任务附件查询结果里的单个文件 */
export interface TaskAttachmentQueryFile extends Record<string, unknown> {
  type: "image" | "video";
  url: string;
  objectKey?: string;
}

/** 任务附件查询（COMPONENT scene=task / type=attachment_query）：下发某任务已上传的附件 */
export interface TaskAttachmentQueryPayload extends Record<string, unknown> {
  "task-id": string;
  "task-name": string;
  files: TaskAttachmentQueryFile[];
}

/** interaction.payload：按 action 取用对应字段，未使用字段省略 */
export interface ChatInteractionPayload extends Record<string, unknown> {
  selectedOptions?: InteractionOption[];
  selectedOptionTexts?: string[];
  selectedOptionValues?: string[];
  answerText?: string;
  tabId?: string;
  attachments?: TaskAttachmentUploadGroup[];
}

/** 组件操作统一回传结构（接口文档 3.2） */
export interface ChatInteraction {
  target: {
    componentId: string;
    /** 仅多问组件回传当前问题 id */
    stepId?: string;
  };
  action: "select" | "submit" | "upload";
  payload: ChatInteractionPayload;
  source?: "user" | "system";
}

/** 多问组件提交事件：payload 带上用于用户气泡 / query 的文案 */
export interface MultiQuestionSubmitPayload {
  componentId: string;
  /** 多问卡片本次作答生成的 interaction 数组（单题也是数组） */
  interaction: ChatInteraction[];
  displayText: string;
}

/** Dify blocking 模式的完整回答。 */
export interface BlockingChatMessageResponse {
  answer: string;
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  metadata?: {
    elapsedTime?: number;
  };
}

/**
 * POST /proxy/v1/workflows/run 入参（Dify 工作流，不是对话）。
 * 任务协同的「查异常」走这条：没有 query / conversation，语义全在 inputs 里。
 */
export interface RunWorkflowParams {
  inputs?: ChatInput;
  /** 调用方用户的稳定标识（网关要求非空，游客态由调用方兜底） */
  user?: string;
  responseMode?: ChatResponseMode;
  /**
   * 覆盖本次请求的 guest-role 头（不传就沿用 App 里按身份设置的那份）。
   * 工作流按 inputs.role_id 取数时，头部要与 role_id 一致，否则网关按另一套身份鉴权。
   */
  guestRole?: string;
}

/** 工作流 blocking 模式的完整结果：业务数据都在 data.outputs 里。 */
export interface WorkflowRunResponse {
  workflowRunId?: Identifier;
  taskId?: Identifier;
  data?: {
    id?: Identifier;
    workflowId?: Identifier;
    status?: string;
    outputs?: Record<string, unknown>;
    error?: string | null;
    elapsedTime?: number;
    totalTokens?: number;
    totalSteps?: number;
    createdAt?: number;
    finishedAt?: number;
  };
}

export interface MessageStartEvent {
  event: "message_start";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
}

export interface StatusEvent {
  event: "status";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  data: {
    stage?: string;
    phase?: string;
    node?: string;
    call_id?: string;
    duration_ms?: number;
    tool_name?: string;
    message: string;
  };
}

export interface ThinkEvent {
  event: "think";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  data: Record<string, unknown>;
}

export interface ToolCallEvent {
  event: "tool_call";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  data: {
    name: string;
    args: Record<string, unknown>;
    call_id?: string;
  };
}

/** 对话正文到达前显示的临时提示。 */
export interface TipsEvent {
  event: "tips";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  text: string;
}

export interface MessageEvent {
  event: "message";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  answer: string;
  /** Dify 的 message_replace 和 Agent 收尾 message 均为完整内容。 */
  replace?: boolean;
}

/** SANVIST 自定义流事件中的执行说明，只展示当前一条。 */
export interface SubtitleEvent {
  event: "subtitle";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  message: string;
}

export interface AskSlotOption extends Record<string, unknown> {
  label: string;
  value: string;
  /** 服务端标记的推荐项，抽屉据此展示「推荐」标签。 */
  recommended?: boolean;
  /** 只有设备类槽位带这些字段；时间、项目等槽位没有 device_id。 */
  device_id?: string;
  device_alias?: string;
  device_name?: string;
  device_type?: string;
  device_type_label?: string;
  project_id?: string;
  project_name?: string;
}

export interface AskSlotPayload extends Record<string, unknown> {
  slot_name: string;
  selection: "single" | "multiple";
  /** 题型：text = 填一段文本（作业协同多步骤表单），choice = 勾选选项；缺省按 choice */
  input_type?: "text" | "choice";
  /** 输入框占位文案：文本题，或顶层 event=ask 的 data.input.placeholder */
  placeholder?: string;
  /** 顶层 event=ask 下发的卡片：只有带 data.input 才展示输入框，不再走老协议的「其他输入」胶囊 */
  ask_event?: boolean;
  /** 顶层 event=ask 下发 data.input 时置 true：单选也要在气泡里展示输入框 */
  has_input?: boolean;
  /** 顶层 event=ask 的选项按 value 提交（label 只做展示），与路由槽位同一口径 */
  submit_value?: boolean;
  /** 多步骤表单：整张卡的全部题目（解析层展开，页面入队时按顺序拆成多道题） */
  slots?: AskSlotPayload[];
  required?: boolean;
  min_select?: number;
  max_select?: number;
  title?: string;
  description?: string;
  /** 允许缺省（解析层归一成空串）；为空时提交侧只发选中的值，不会拼出多余前缀。 */
  original_query: string;
  /** 服务端指定的默认选中项，单个值或数组；抽屉按 options 过滤后预选中。 */
  default_value?: string | number | Array<string | number>;
  options: AskSlotOption[];
}

/** 步骤配图 */
export interface GuideStepImage {
  url: string;
  caption?: string;
}

/** 指导步骤卡片：COMPONENT scene=guide / type=step 的单个步骤 */
export interface GuideStepItem extends Record<string, unknown> {
  id?: string;
  title: string;
  action?: string;
  verification?: string;
  /** 这一步的确认问题，显示在步骤卡的问题行 */
  confirmation_question?: string;
  /** 主选项文案，如「已经确认，进入下一步」 */
  confirm_text?: string;
  /** 次选项文案，如「不确定，我还有其他问题」 */
  question_text?: string;
  /** 拍照入口文案，如「我不确定，我拍照让你识别」；为空则不展示该行 */
  photo_text?: string;
  /** 这一步的配图：对话里的详情卡展示 */
  images?: GuideStepImage[];
}

/** 追问卡的单个选项 */
export interface GuideSuggestionOption {
  id?: string;
  label: string;
}

/**
 * 多轮追问卡（COMPONENT scene=guide / type=suggestion）。
 * 与步骤卡的区别：options 是**并行分支**（选一个就作为下一轮提问发出去），
 * 不按顺序推进、没有 i/n 进度与确认/拍照语义。
 */
export interface GuideSuggestionPayload extends Record<string, unknown> {
  /** 卡片左上角灰色小标签，如「开始匹配系统语言修改入口」 */
  note?: string;
  /** 问题行，如「请选择修改系统语言的入口方式」 */
  question?: string;
  /** 末尾输入框的 placeholder，如「其他入口」；为空则不展示输入框 */
  other_text?: string;
  options: GuideSuggestionOption[];
  /** 新消息里的追问卡自动弹起 */
  auto_open?: boolean;
}

/** 指导步骤卡片内容：steps 只有 1 个是多轮追问，多个则按顺序一张一张推进后回发 */
export interface GuideStepPayload extends Record<string, unknown> {
  device_model?: string;
  /** 整体标题，如「原地回转操作步骤」 */
  title?: string;
  /** 步骤卡左上角灰色小标签，如「开始拆装步骤」 */
  note?: string;
  overview?: string;
  /** 整段指导的小结：全部步骤确认完后展示 */
  step_summary?: string;
  /** 小结标题（如「步骤小结」）：与小结正文分开存放，完成态渲染在小结上方 */
  step_summary_title?: string;
  steps: GuideStepItem[];
}

/** 点「核对任务与资料」卡片的步骤条：index 是步数（1 起），stepId 用于上层回溯这一轮的 steps */
export interface GuideStepSelectEvent {
  index: number;
  stepId: string;
}

/** 「核对任务与资料」卡片：与某个步骤绑定，步骤卡片翻页时对话滚动到它 */
export interface GuideCheckPayload extends Record<string, unknown> {
  /** 卡片顶部标题行（如「随车教练 — 司机上岗」），由步骤卡的 note 带下来 */
  note?: string;
  title?: string;
  /** 关联的步骤 id（对应 GuideStepItem.id），用于步骤卡片翻页时定位 */
  step_id?: string;
  step_index?: number;
  step_total?: number;
  /** 核对清单正文，换行保留 */
  content?: string;
  /** 这一步的确认问题，渲染在选项上方（如「请确认当前步骤是否学会？」） */
  confirmation_question?: string;
  /** 这一步的选项文案：第一个是「下一步」，其余点了当作用户提问发出去 */
  options?: string[];
  /** 是否最后一步：确认完就进完成态，展示 step_summary 与推荐问题 */
  is_last?: boolean;
  /** 配图：步骤详情卡会带这一步的操作图 */
  images?: GuideStepImage[];
  /**
   * 参考来源：由消息列表从同一条回答的 source 组件注入（气泡正文隐藏后，
   * 参考来源改在步骤卡内展示），结构与 source 组件的 evidence 一致。
   */
  sources?: Array<Record<string, unknown>>;
  /**
   * 全部步骤确认完后的步骤小结（payload.summary）：由消息列表在完成态从
   * 同一条 guide-step 块的 step_summary 注入，非空时确认区替换成小结渲染。
   */
  summary?: string;
  /** 小结标题（如「步骤小结」）：配合 summary 显示在小结正文上方 */
  summary_title?: string;
  /** 底部状态行，如「✓ 询问用户」 */
  status?: string;
}

/** 作业协同多步骤表单里一道题的问答对 */
export interface AskStepAnswer {
  question: string;
  answer: string;
}

export interface AskSlotSubmitPayload {
  slot: AskSlotPayload;
  selectedOptions: AskSlotOption[];
  remark?: string;
  /** 多步骤表单：按题目顺序收集的问答，提交侧拼成 Q/A 文本 */
  answers?: AskStepAnswer[];
}

/** 跳转确认弹层能去的业务助手：维修助理（独立页）/ 配件助手（首页内联智能体）。 */
export type AssistantNavigationTarget = "maintenance_assistant" | "parts_assistant";

/**
 * 弹层里的一个进入方式（设计稿 1318:1：配件助手给了拍照 / 上传 / 首页 / 暂不进入 四项）。
 * key 由业务侧约定，页面按 key 决定选择后做什么；style 只影响按钮视觉层级。
 */
export interface AssistantNavigationAction {
  key: string;
  label: string;
  /** primary：深色主按钮；muted：次要灰字；缺省为浅灰 */
  style?: "default" | "primary" | "muted";
}

/** 首页问答建议跳转到指定业务助手的确认弹层。 */
export interface AssistantNavigationPayload extends Record<string, unknown> {
  target: AssistantNavigationTarget;
  /**
   * 跳转意图（维修助理用）：
   * - `MAINT_FAULT_CODE`：故障码场景，先弹「是否进入维修助理」确认卡，用户点确定后把确认发回对话；
   * - `ENTER_ASSISTANT`：后端已确认进入，直接跳维修助理页，不再给确认卡。
   * 两个都不是时不弹卡也不跳转（见 AssistantNavigationBlock / 首页 onAssistantNavigationConfirm）。
   */
  intent?: string;
  title?: string;
  confirm_text?: string;
  cancel_text?: string;
  /** 多入口进入方式；缺省时按 target 兜底（维修助理=确定/暂不进入，配件助手=拍照/上传/首页/暂不进入） */
  actions?: AssistantNavigationAction[];
  context?: Record<string, unknown>;
  /** 来源 SSE 的 conversation_id，进入维修助理时映射为 sessionId。 */
  sessionId?: Identifier;
  /** 来源 SSE 的 message_id，进入维修助理时映射为 conversationId。 */
  conversationId?: Identifier;
  auto_open?: boolean;
}

/** 调度视图任务条（COMPONENT scene=task / type=gantt → data.rows[].bars[]） */
export interface GanttViewBar extends Record<string, unknown> {
  id: string;
  /** 任务名，如「星沙国际社区二期 C30 12立方」 */
  title?: string;
  /** 条内时间文案；接口没给就按起止时间拼 */
  timeText?: string;
  /** 起止时间（当天分钟数）；接口还没排时间时为 null */
  startMin: number | null;
  endMin: number | null;
  /** 任务状态：planned / new / running / done / canceled / overdue …（页面映射成四态配色） */
  state?: string;
  /** 新旧关联键（重排页画新旧连线用） */
  linkKey?: string;
  /** 计划开始时间已过、但未收到开始记录（详情里按「逾期未开始」提示） */
  noStartRecord?: boolean;
}

/** 调度视图资源行（data.rows[]） */
export interface GanttViewRow extends Record<string, unknown> {
  id: string;
  /** 类别：供料 / 泵车 / 运输 */
  category?: string;
  /** 资源名多行文案，如「12 号车|何志刚」「湘A·61E09|白班」 */
  names?: string[];
  bars?: GanttViewBar[];
}

/** 调度视图入口卡（data.card） */
/** 卡片「设备数」里的一项：{ type: "搅拌车", count: 9 } */
export interface GanttCardDevice extends Record<string, unknown> {
  /** 设备类型，如 搅拌车 / 泵车 / 搅拌站 */
  type?: string;
  /** 数量 */
  count?: number | string;
}

export interface GanttViewCard extends Record<string, unknown> {
  title?: string;
  /** 为 false 时气泡里不渲染这张卡 */
  visible?: boolean;
  /** 状态文案（后端直接给，如「已下发」）；缺省时由 stage 推导 */
  status?: string;
  /** 状态文案兜底（后端个别版本用 snake_case 给中文文案）；status 缺省时优先用它 */
  status_text?: string;
  /** 设备数（后端直接给）；缺省时按 rows 的类别归并推导 */
  devices?: GanttCardDevice[] | string;
  /** 任务数（后端直接给，如 74）；缺省时按 rows 求和推导 */
  taskCount?: number | string;
  /** 任务数兜底（后端个别版本用 snake_case）；taskCount 缺省时优先用它 */
  task_count?: number | string;
}

/** 调度视图跳转说明（data.entry） */
export interface GanttViewEntry extends Record<string, unknown> {
  action?: string;
  /** 目标页标识，如 schedule */
  page?: string;
  /** 目标页方向，如 landscape */
  orientation?: string;
  /** 数据解析方式，如 latest_by_view_id */
  resolve?: string;
}

/**
 * 调度视图（COMPONENT scene=task / type=gantt）：整包 data 透传，
 * 气泡里渲染入口卡（card），点击后把整包交给横屏调度视图页渲染（rows）。
 */
export interface GanttViewPayload extends Record<string, unknown> {
  viewType?: string;
  /** 视图 id，后端按 latest_by_view_id 解析最新一版 */
  viewId?: string;
  entry?: GanttViewEntry;
  card?: GanttViewCard;
  rows?: GanttViewRow[];
  /** 阶段：planning / planned / executing / finished … */
  stage?: string;
  /** 状态文案（顶层兜底） */
  statusText?: string;
  /** 状态文案（顶层兜底，后端 snake_case 版本） */
  status_text?: string;
  /** 业务日期，如 2026-10-13 */
  businessDate?: string;
  /** 宿主当前界面语言：zh_CN / en_US，离线包据此初始化 i18n */
  lang?: string;
  /** 宿主当前深浅色，离线包据此初始化 systemStore */
  isDark?: boolean;
}

/** 附件上传要求：按任务列一项，type 由算法指定图片或现场照片 */
export interface TaskAttachmentRequirement {
  /** 任务 ID，创建任务场景为 "new" */
  "task-id": string;
  "task-name": string;
  type: "image" | "photo";
}

/**
 * 任务附件卡（COMPONENT scene=task / type=attachment）：
 *
 * - 协议字段（id / title / description / attachments）由算法下发；
 * - images / files / groupFiles 保存上传结果，供再次编辑和发消息时提交；
 * - 发送聊天消息后将 locked 设为 true，卡片置灰且不可点击。
 */
export interface TaskAttachmentPayload extends Record<string, unknown> {
  id: string;
  title: string;
  description?: string;
  attachments: TaskAttachmentRequirement[];
  /** 任务数：缺省按 attachments.length */
  taskCount?: number;
  /** 展示用图片地址（COS presignedUrl），按选择顺序 */
  images?: string[];
  /** 提交用图片信息（objectKey / fileUrl），与 images 同序 */
  files?: TaskAttachmentFile[];
  /** 按任务分组的上传结果（upload interaction 与再次进入反显用），前端扩展 */
  groupFiles?: TaskAttachmentTaskGroup[];
  /** 发送聊天消息后，卡片置灰且不再响应点击 */
  locked?: boolean;
}

/**
 * 任务附件里的一张图片：
 * presignedUrl 带签名和有效期，只用于展示；提交后端要 objectKey + fileUrl。
 */
export interface TaskAttachmentFile {
  /** 展示地址（COS presignedUrl） */
  url: string;
  /** COS 对象键 */
  objectKey?: string;
  /** COS 公网地址 */
  fileUrl?: string;
}

export interface RichContentEvent {
  event: "suggestion" | "table" | "chart" | "metric" | "source" | "ask_slot"
    | "multi_question" | "assistant_navigation" | "guide_step" | "guide_check" | "guide_suggestion" | "guide_lead"
    | "gantt" | "attachment" | "voice";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  data: Record<string, unknown>;
}

/** 展示型媒体帧属于当前请求，不依赖组件 ID 或会话引用。 */
export interface MediaContentEvent {
  event: "image" | "video";
  conversationId?: Identifier;
  messageId?: Identifier;
  taskId?: Identifier;
  data: Record<string, unknown>;
}

export interface MessageEndEvent {
  event: "message_end";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  metadata: {
    is_end: boolean;
    status: "succeeded" | "stopped" | "failed";
    reason: "normal" | "interrupt" | "timeout" | "exception";
    duration_ms: number | null;
    message?: string | null;
    trace_id?: string;
    timing?: Record<string, number>;
    /**
     * 工作流 `outputs.answer`：部分工作流只在 workflow_finished 里给最终答案（正文流里没有）。
     * 前端据此识别二维码占位回答（"QRCODE"）。
     */
    outputs_answer?: string;
    /**
     * 工作流 `outputs.answer` 为二维码占位（"QRCODE"）时置 true（也可直接下发二维码内容字符串）：
     * 该轮回答直接跳转二维码页，不落气泡、不走听播。
     */
    qrcode?: boolean | string;
    /** `qrcode` 为 true 时可选下发的二维码内容（链接 / 口令），缺失时二维码页展示空态 */
    qrcode_content?: string;
    /**
     * 工作流 `workflow_finished` 下发的跳转目标（`data.outputs.target`，兼容事件顶层 `target`）：
     * `work_guidance_assistant` → 作业指导页 `/pages/guide/index`；
     * `task_coordination_assistant` → 任务协同页 `/pages/task/index`。
     * 出现时该轮回答直接切页，不弹确认框；其余取值忽略。
     */
    assistant_target?: string;
    /**
     * 工作流 `workflow_finished` 里带 `<EMERGENCY>…</EMERGENCY>` 标签时置 true：
     * 该轮回答要求把异常列表里的条目全部加急（前端拉全量列表后逐条调加急接口）。
     * 标签源码不进气泡，也不进听播文本。
     */
    emergency?: boolean;
  };
}

/**
 * SANVIST 协议自定义事件：由顶层 SSE 事件（或历史 `<COMPONENT>` 指令）解出来的「动作」而非「内容」，
 * 不渲染卡片、只带一个目标值给上层执行。
 * - `assistant_scene`：直接切页目标（作业指导 / 任务协同），见 useChatSend 的 openAssistantScene；
 * - `language_switch`：语言切换指令（data.language = zh / en），见 useChatSend 的 applyLanguageSwitch；
 * - `color_switch`：外观切换指令（data.mode = dark / light），见 useChatSend 的 applyColorSwitch；
 * - `speech`：播报稿（`{"scene":"ask","type":"voice","data":{"text":"…"}}` 的 data.text），
 *   不落卡片也不进正文，只决定这一轮念什么（有播报稿时标签外的正文不参与播报）。
 * - `voice_style`：选中后的音色值（顶层 event=voice_style 的 data.style），
 *   不落卡片也不进正文，只把「已切换好」的音色落库并供后续 TTS 使用。
 * - `qrcode`：二维码回答回执（顶层 event=qrcode），不落卡片也不进正文，
 *   只作为「这一轮跳二维码页」的触发信号；文案 / 编码内容仍取 data 与 metadata。
 * - `emergency`：异常全部加急回执（顶层 event=emergency），不落卡片也不进正文，
 *   只作为「这一轮把异常列表全部加急」的触发信号，走原来 <EMERGENCY> 标签的同一套加急逻辑。
 */
export interface ProtocolEvent {
  event: "assistant_scene" | "language_switch" | "color_switch" | "speech" | "voice_style" | "qrcode" | "emergency";
  conversationId?: Identifier;
  messageId?: Identifier;
  taskId?: Identifier;
  data: Record<string, unknown>;
}

/**
 * `workflow_finished` 重放 `outputs.answer` 的「整体重建」指令：
 * 流式正文已到过（receivedAnswer=true）时，`<COMPONENT>` 协议可能不在流式 message 通道里，
 * 流式阶段全部正文已拼进同一个 answer 块、后补的图片块只能追加到末尾——气泡就成了
 * 「先全部文本、后全部图片」。该事件携带按 `outputs.answer` 权威顺序完整解析的事件序列，
 * 由 chatStreamParser 从零重建块序列（图文交错）后整体替换现有块。
 */
export interface AnswerLayoutEvent {
  event: "answer_layout";
  conversationId: Identifier;
  messageId: Identifier;
  taskId?: Identifier;
  data: { events: ChatStreamEvent[] };
}

export type ChatStreamEvent =
  | MessageStartEvent
  | StatusEvent
  | ThinkEvent
  | ToolCallEvent
  | MessageEvent
  | TipsEvent
  | SubtitleEvent
  | RichContentEvent
  | MediaContentEvent
  | ProtocolEvent
  | AnswerLayoutEvent
  | MessageEndEvent;

export interface ListConversationsParams {
  lastId?: Identifier;
  limit?: number;
  sortBy?: "created_at" | "-created_at" | "updated_at" | "-updated_at";
}

export interface Conversation {
  id: Identifier;
  name: string;
  inputs: Record<string, unknown>;
  status: string;
  introduction: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CursorPage<T> {
  limit: number;
  hasMore: boolean;
  data: T[];
}

export interface BatchDeleteConversationsParams {
  conversationIds: Identifier[];
  /** Dify 用于校验会话归属的用户标识。 */
  user: string;
}

export interface BatchDeleteResult {
  /** 真正删掉的条数 */
  deleted: number;
  /** 没删掉的会话 id：部分失败时由调用方决定是否提示 / 重试 */
  failed: Identifier[];
}

export interface RenameConversationParams {
  name: string;
}

export interface ListMessagesParams {
  conversationId: Identifier;
  firstId?: Identifier;
  limit?: number;
}

export interface MessageFile extends Record<string, unknown> {
  id?: string;
  type?: string;
  url?: string;
  name?: string;
  filename?: string;
  upload_file_id?: string;
  uploadFileId?: string;
  related_id?: string;
  relatedId?: string;
  file_id?: string;
  fileId?: string;
  mime_type?: string;
  mimeType?: string;
  belongs_to?: string;
  belongsTo?: string;
  size?: number;
}

export interface Feedback {
  rating: "like" | "dislike";
  content: string | null;
}

export interface ChatMessage {
  id: Identifier;
  conversationId: Identifier;
  inputs: Record<string, unknown>;
  query: string;
  answer: string;
  /**
   * 新版链路（dsh client-api）历史消息的组件事件数组：按顺序保存正文（event=message）与组件
   * （event=table / voice / …，带 scene / data）。旧消息没有该字段，仍从 answer 里的
   * `<COMPONENT>` 协议解析（见 extractDifyHistoryBlocks）。
   */
  events?: unknown;
  messageFiles: MessageFile[];
  feedback: Feedback | null;
  retrieverResources: Record<string, unknown>[];
  createdAt: number;
  status?: string;
}

export interface SubmitFeedbackParams {
  user: string;
  rating: Feedback["rating"] | null;
  content?: string;
}

export interface SpeechRecognitionResult {
  text: string;
  language: string;
}

export interface RecognizeSpeechByUploadParams {
  filePath: string;
  language?: string;
  timeout?: number;
}

export interface RecognizeSpeechByUrlParams {
  /** 宿主原生录音上传后返回的音频地址 */
  audioUrl: string;
  language?: string;
}

export interface RecognizeSpeechByBase64Params {
  /** Data URL（data:audio/m4a;base64,...）或纯 base64；后者必须同时给 mimeType */
  audioBase64: string;
  mimeType?: string;
  language?: string;
}

/**
 * 唤醒 / 热词校验（语雀 2.2）。
 * 把一段识别文本连同「模块 + 阶段」发给后端，由热词表判定是不是命中词。
 */
export interface WakeValidateParams {
  /** 业务模块：Hey,SANI 起始页固定 ASK，作业指导固定 GUIDE */
  module: WakeModule;
  /** 阶段：当前页面所在的 step（ASK：HEY / IDENTITY / START；GUIDE：见 WakeStep） */
  step: WakeStep;
  /** 语音识别出来的文本 */
  text: string;
  /** 兜底话术轮次：按顺序取 fallbackTexts，不传则随机一条 */
  fallbackRound?: number;
}

/** 业务模块，与聊天场景（ChatScene）同一套取值 */
export type WakeModule = "ASK" | "GUIDE" | "TASK" | "PODCAST";

/**
 * 阶段：
 * - ASK：HEY 起始页唤醒词 / IDENTITY 身份选择页 / START 身份信息页；
 * - GUIDE：HEY 唤醒页 → INTRO 自我介绍（机型）→ DEVICE 设备 → EXPERIENCE 同设备经验
 *   → MODEL_EXPERIENCE 当前机型经验。
 */
export type WakeStep =
  | "HEY"
  | "IDENTITY"
  | "START"
  | "INTRO"
  | "DEVICE"
  | "EXPERIENCE"
  | "MODEL_EXPERIENCE";

/**
 * 实测返回（module=ASK / step=AWAKEN / text="Hey SANI"）：
 * `{ matched: true, hitWord: "SANI", hitValue: null, intent: "SELECT" }`
 * 注意除 matched 外都可能缺省或为 null（例如只命中唤醒词时 hitValue 就是 null），
 * 取用前一律判空；request 已剥掉外层 `{ code, message, data }`，这里拿到的就是 data。
 */
export interface WakeValidateResult {
  /** 是否命中（部分网关只回 success，与 matched 同义） */
  success?: boolean;
  /** 是否命中热词 */
  matched?: boolean;
  /** 命中的原始热词 */
  hitWord?: string | null;
  /** 命中值：身份 → 角色码，机型 → 型号，经验 → 经验值；只命中唤醒词时为 null */
  hitValue?: string | null;
  /** SELECT / BACK / RESELECT 等 */
  intent?: string | null;
  /** 导航目标步骤（intent = BACK 时为回退目标，null/invalid 表示已在 HEY，不能继续回退） */
  targetStep?: string | null;
  /** 本次处理后（前进 / 回退）的当前 step：前进时直接按它跳下一页 */
  currentStep?: string | null;
  /** 本次播报的兜底话术：传 fallbackRound 按顺序取，不传随机一条 */
  defaultHint?: string | null;
  /** 本次播报的兜底话术（早期字段名，保留兼容） */
  fallbackText?: string | null;
  /** 当前阶段完整兜底话术（3 句，按顺序循环） */
  fallbackTexts?: string[] | null;
}

export interface UploadChatFileParams {
  filePath: string;
  /**
   * 优先上传的原生 File 对象（H5 形态）：uni-h5 的 uploadFile 会直接用它的
   * 文件名与 MIME 构造 multipart，避免 blob URL 二次转换导致文件名退化。
   */
  file?: File;
  /** 网关要求非空，游客态没有真实用户 ID 时由调用方兜底 */
  user: string;
  fileType?: "image" | "video" | "audio";
  timeout?: number;
}

/**
 * 文件上传接口（项目内 POST /proxy/v1/files/upload，代理 Dify POST /v1/files/upload）响应。
 * Dify 原生字段为 snake_case，网关透传时不带 code/data 包装壳；
 * 图片预览走 GET /files/{file_id}/preview（需鉴权），本响应的 id 即 file_id。
 * 末尾保留旧网关 camelCase 字段作为兼容兜底。
 */
export interface ChatFileUploadResult {
  /** 文件的唯一标识（file_id），预览与引用都靠它 */
  id: string;
  reference?: string | null;
  name: string;
  size: number;
  extension: string;
  mime_type?: string;
  created_by?: string | null;
  created_at?: number | null;
  /** 预览地址（可能为空或需额外鉴权，不作为回显来源） */
  preview_url?: string | null;
  /** 文件源地址：可被服务端拉取，作为发送消息 remote_url 的 url */
  source_url?: string | null;
  original_url?: string | null;
  user_id?: string | null;
  tenant_id?: string | null;
  conversation_id?: string | null;
  file_key?: string | null;
  /** 兼容旧网关 camelCase 形态（仅兜底） */
  fileId?: string;
  mimeType?: string;
  url?: string;
  createdBy?: string;
  createdAt?: number;
  /**
   * COS 直传（POST /tools/cos/upload）响应字段：
   * - presignedUrl：带签名与有效期的访问地址，只用于展示（轮播图 / 缩略图）；
   * - objectKey / fileUrl：确认任务附件时回传给后端，不要用 presignedUrl 代替。
   */
  presignedUrl?: string;
  objectKey?: string;
  fileUrl?: string;
  gatewayUrl?: string;
  bucket?: string;
  region?: string;
  httpMethod?: string;
  expireTime?: number;
}

export interface TextToSpeechResult {
  audioUrl?: string;
  audioBase64?: string;
  format?: string;
}

/**
 * 分句并发合成的实时 TTS 请求。text 传整段回答，后端自行按句切分并并发合成。
 *
 * 注意：**不再下发 `language`**。语种由后端按文本自行判断，
 * 端上原来传的是「本轮 ASR 识别语言 / 界面语言」，与后端判断结果经常打架。
 */
export interface RealtimeTtsParams {
  text: string;
  /**
   * 音色 id（如听播页所选 `xieshurou_v3.1`）。
   * 听播页的问答朗读按用户选的音色合成；不传时后端按默认音色处理。
   */
  voice?: string;
  /** TTS 合成语速（int 类型，如 1.2）；不传时由接口层固定按默认语速下发。 */
  ttsSpeechRate?: number;
}

/**
 * /speech/tts/v2/stream 的 SSE 帧。audio_chunk 的 data 带 seq；done 的 data 形如 { event: "done" }。
 * 某句失败时后端会推占位帧，audioBase64/dataUrl 为 null，前端应跳过该 seq 继续播下一句。
 */
export interface RealtimeTtsChunk {
  seq?: number;
  format?: string | null;
  audioBase64?: string | null;
  dataUrl?: string | null;
  event?: "done";
}

export interface InterruptChatParams {
  taskId: Identifier;
}
