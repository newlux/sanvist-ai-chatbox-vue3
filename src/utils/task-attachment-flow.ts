import type { ChatInteraction, TaskAttachmentFile, TaskAttachmentPayload, TaskAttachmentRequirement, TaskAttachmentTaskGroup } from "@/api/chat/types";

/**
 * 任务附件卡 → 上传附件页 → 回到对话页的一次性数据交接。
 *
 * 图片地址是 COS 的 presignedUrl（带签名、有有效期），提交信息（objectKey / fileUrl）
 * 也一起带过去，再次进入上传页时既能反显又能原样提交。
 * 这些都属于页面级临时数据，只放内存不放 uni storage：
 * 两个页面都是站内 navigateTo，运行期共享同一份模块状态。
 * 微信小程序等独立运行环境也共用 app 的 JS 运行时，同样能读到。
 */
export interface TaskAttachmentPending {
  requestId: string;
  /** 回来要回写的 AI 消息 id（按 id 而不是下标，切会话不会串写） */
  messageId: string;
  /** 回来要回写的附件块 id */
  blockId: string;
  /** 上传页要展示的任务卡：type 决定上传入口文案与选图方式（image 图片 / photo 照片） */
  tasks: Array<{ id: string; title: string; type?: TaskAttachmentRequirement["type"] }>;
  /** 算法下发的上传要求（保留原始字段，方便后续接真实 interaction） */
  requirements: TaskAttachmentRequirement[];
  /** 上一次已上传的文件，按任务分组：再次进入时按任务反显 */
  filesByTask?: Record<string, TaskAttachmentFile[]>;
  /** 上一次已上传的图片：无分组数据时兜底反显 */
  files?: TaskAttachmentFile[];
}

export interface TaskAttachmentResult {
  requestId: string;
  messageId: string;
  blockId: string;
  /** 上传页确认后的图片地址（presignedUrl），按选择顺序 */
  images: string[];
  /** 与 images 同序的提交信息（objectKey / fileUrl） */
  files: TaskAttachmentFile[];
  /** 按任务分组的已上传文件（拼接 upload interaction 与再次进入反显） */
  groups?: TaskAttachmentTaskGroup[];
}

let pending: TaskAttachmentPending | null = null;
let result: TaskAttachmentResult | null = null;

export function createTaskAttachmentRequestId(blockId: string) {
  return `task-attachment-${blockId}-${Date.now()}`;
}

export function saveTaskAttachmentPending(next: TaskAttachmentPending) {
  pending = { ...next };
}

/** 上传页按 requestId 取任务；找不到（直接打开本页）返回 null */
export function peekTaskAttachmentPending(requestId: string): TaskAttachmentPending | null {
  if (!pending || !requestId || pending.requestId !== requestId) return null;
  return pending;
}

/**
 * 上传页 setup 阶段先拿一次最新请求：uni 的 onLoad 回调里已经出了 setup 上下文，
 * 不能再调 useComposerAttachments（内部 useI18n / useUserStore 必须在 setup 里执行）。
 * 待上传请求在跳转前写入，setup 一定读得到；requestId 的校验留到 onLoad。
 */
export function getLatestTaskAttachmentPending(): TaskAttachmentPending | null {
  return pending;
}

export function saveTaskAttachmentResult(next: TaskAttachmentResult) {
  result = { ...next };
}

/** 对话页 onShow 取一次即清：避免下次进入本页重复回写 */
export function consumeTaskAttachmentResult(requestId?: string): TaskAttachmentResult | null {
  if (requestId && result?.requestId !== requestId) return null;
  const current = result;
  result = null;
  if (current) pending = null;
  return current;
}

export function clearTaskAttachmentPending() {
  pending = null;
}

/**
 * 把附件卡上已有的上传结果还原成「任务 id → 文件」映射，供上传页按任务反显。
 * 优先用 groupFiles；老数据只有扁平的 files / images 时全部归到第一张任务卡。
 */
export function resolveTaskAttachmentFilesByTask(
  payload: TaskAttachmentPayload,
  tasks: Array<{ id: string; title: string }>,
): Record<string, TaskAttachmentFile[]> {
  const result: Record<string, TaskAttachmentFile[]> = {};
  const groups = Array.isArray(payload.groupFiles) ? payload.groupFiles : [];
  let hasGrouped = false;
  groups.forEach((group) => {
    const taskId = String(group["task-id"] || "");
    if (!taskId || !Array.isArray(group.files) || !group.files.length) return;
    result[taskId] = group.files;
    hasGrouped = true;
  });
  if (hasGrouped) return result;

  const flat = payload.files?.length
    ? payload.files
    : (payload.images || []).filter(Boolean).map(url => ({ url }));
  const firstTaskId = tasks[0]?.id;
  if (firstTaskId && flat.length) result[firstTaskId] = flat;
  return result;
}

/**
 * 根据附件卡的按任务上传结果拼接 upload interaction：
 * { target: { componentId: payload.id }, action: "upload", payload: { attachments: [{ task-id, task-name, url_list }] }, source: "user" }
 * url_list 优先取 COS 公网地址 fileUrl（presignedUrl 有有效期，仅用于展示），缺失时兜底展示地址。
 */
export function buildTaskAttachmentUploadInteraction(payload: TaskAttachmentPayload): ChatInteraction | null {
  const componentId = String(payload.id || "").trim();
  if (!componentId) return null;
  const groups = Array.isArray(payload.groupFiles) ? payload.groupFiles : [];
  const attachments = groups
    .map(group => ({
      "task-id": String(group["task-id"] || "").trim(),
      "task-name": String(group["task-name"] || "").trim(),
      url_list: (Array.isArray(group.files) ? group.files : [])
        .map(file => String(file?.fileUrl || file?.url || "").trim())
        .filter(Boolean),
    }))
    .filter(item => Boolean(item["task-id"]) && item.url_list.length > 0);
  if (!attachments.length) return null;
  return {
    target: { componentId },
    action: "upload",
    payload: { attachments },
    source: "user",
  };
}
