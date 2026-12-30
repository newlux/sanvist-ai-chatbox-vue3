import type { MultiQuestionPayload } from "@/api/chat/types";
import type { UiChatMessage } from "@/stores/chat-types";
import type { AiBlock } from "@/utils/ai-stream";

/**
 * 多问卡片 mock（任务协同页默认展示用）。
 * 包含两道题：第一题多选 + 自定义输入框，第二题单选 + 自定义输入框。
 * 卡片按 steps 顺序分页展示，输入框与选项共存时默认收起为「+ 自定义输入」胶囊。
 */
export const MOCK_MULTI_QUESTION_PAYLOAD: MultiQuestionPayload = {
  id: "task-multi-question-mock-001",
  scene: "task",
  steps: [
    {
      id: "step_transport_task",
      title: "运输任务确认",
      confirmation_question: "请选择需要处理的运输任务（可多选）",
      selectionMode: "multiple",
      allowEmpty: false,
      options: [
        { label: "运输混凝土任务", value: "concrete_transport" },
        { label: "万家丽吊装任务", value: "hoisting_task" },
        { label: "设备转场任务", value: "equipment_transfer" },
      ],
      input: {
        placeholder: "其他运输任务，请补充说明",
        required: false,
      },
    },
    {
      id: "step_priority",
      title: "任务优先级",
      confirmation_question: "请选择本次任务的优先级（单选）",
      selectionMode: "single",
      allowEmpty: false,
      options: [
        { label: "立即处理", value: "urgent" },
        { label: "今日内处理", value: "normal" },
        { label: "暂不处理", value: "later" },
      ],
      input: {
        placeholder: "其他优先级，请补充说明",
        required: false,
      },
    },
  ],
};

/** 生成一条可直接放进消息列表的多问卡片 mock 消息（深拷贝，避免运行期修改污染常量） */
export function createMockMultiQuestionMessage(): UiChatMessage {
  const payload = JSON.parse(JSON.stringify(MOCK_MULTI_QUESTION_PAYLOAD)) as MultiQuestionPayload;
  const blocks: AiBlock[] = [
    {
      id: `multi-question-${payload.id}-0`,
      type: "multi-question",
      payload,
      complete: true,
    },
  ];
  return {
    id: "ai-multi-question-mock",
    role: "ai",
    content: "",
    blocks,
    loading: false,
    interrupted: false,
    sessionId: null,
    messageId: null,
    hideActions: true,
  };
}
