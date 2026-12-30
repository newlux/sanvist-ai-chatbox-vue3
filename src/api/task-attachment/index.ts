import type { TaskAttachmentFile } from "@/api/chat/types";
import { request } from "@/utils/request";

/**
 * 任务附件确认上传。
 *
 * TODO: 后端接口地址待补充；当前先按任务附件的资源路径走统一 request，
 * 等正式契约确定后只改这里，不把请求细节散落到页面。
 *
 * files 里的 url 是 COS presignedUrl（展示用，会过期），
 * 真正要落库的是 objectKey 与 fileUrl。
 */
const TASK_ATTACHMENT_SUBMIT_PATH = "/proxy/v1/task/attachments";

export interface SubmitTaskAttachmentParams {
  taskId: string;
  taskTitle: string;
  files: TaskAttachmentFile[];
}

export interface SubmitTaskAttachmentResult {
  attachmentId?: string;
  id?: string;
}

export function submitTaskAttachment(params: SubmitTaskAttachmentParams) {
  return request.post<SubmitTaskAttachmentResult>(TASK_ATTACHMENT_SUBMIT_PATH, params).json();
}
