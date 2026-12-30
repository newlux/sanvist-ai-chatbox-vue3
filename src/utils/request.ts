import type { PlatformRequestOptions } from "@/utils/platform/http-request";
import { getVehicleHttpHeaders } from "@/utils/vehicle-http-headers";
import { createLogger } from "@/utils/logger";

import {
  platformRequest,
  PlatformRequestError,
  platformUploadFile,
} from "@/utils/platform/http-request";

const logger = createLogger("request");

export interface BaseResponse<T = unknown> {
  failed: boolean;
  code: number;
  errorCode?: number;
  data: T;
  message: string;
}

interface RequestOptions<T = unknown> extends PlatformRequestOptions {
  data?: T;
  /** 单独指定服务前缀：用于与主 API 不同域的服务（如 COS 预签名），不传则用全局 baseURL */
  baseURL?: string;
}

interface JsonRequest<T> {
  json: () => Promise<T>;
}

interface UploadOptions {
  filePath: string;
  /**
   * 优先上传的文件对象。H5 下 uni.uploadFile 直接接收原生 File，
   * 避免它对 blob URL 二次转换时文件名退化（file-<时间戳> 无扩展名）导致网关判空。
   */
  file?: File;
  name?: string;
  formData?: Record<string, string>;
  /** 支付宝必填；老版本只认 image，音频也会被映射成 image */
  fileType?: "image" | "video" | "audio";
  timeout?: number;
}

let authorization = "";
/** 这份 token 从哪来：host / local-fallback / late-<原因>，只用于日志排查 */
let authorizationSource = "";
let guestRole = "";
/** 全局 companyId 请求头：由 App.vue 启动时按「宿主启动参数 > 本地兜底」写入 */
let companyId = "";
let requestUserId = '';
/** companyId 来源：host / local-fallback / late-<原因>，只用于日志排查 */
let companyIdSource = "";
let baseURL = import.meta.env.VITE_AI_QUESTION_BASE_URL;

/**
 * 打包环境标识头 `env`：`.env.production` 里 `VITE_BAG_ENABLE_ENV=Y` 时，
 * 所有接口（JSON / 上传 / SSE）的请求头都带一份 `env: <VITE_WEB_ENV>`（如 `env: production`）。
 *
 * - 值在构建期被静态替换进产物，运行时不可改：`=N` 打出来的包根本不带这个头；
 * - `=N`（或未配置 / 配了别的值）时，调用方显式传上来的 `env` 也会被摘掉 —— 关掉就得真关掉。
 */
const BAG_ENV_HEADER_NAME = "env";
/**
 * 开关判定：先去行尾注释再比 `Y`。
 * `.env` 里写成 `VITE_BAG_ENABLE_ENV=Y # 说明` 时，部分 dotenv 版本不截断注释，
 * 拿到的会是整串 `Y # 说明`，直接比会误判成「关闭」。
 */
const BAG_ENV_ENABLED = String(import.meta.env.VITE_BAG_ENABLE_ENV || "")
  .replace(/#.*$/, "")
  .trim()
  .toUpperCase() === "Y";
/** 头的值只认构建期的 VITE_WEB_ENV，不接受调用方覆盖 */
const BAG_ENV_VALUE = String(import.meta.env.VITE_WEB_ENV || "").replace(/#.*$/, "").trim();

/**
 * 宿主下发的鉴权串（Authorization 头原值，通常形如 `bearer xxx`），由 App.vue 启动时写入。
 *
 * `source` 只进日志：排查「现在用的是宿主下发的还是本地兜底那条」时看它，
 * 值没变就不重复打，避免启动期刷屏。
 */
export function setRequestAuth(value: string, source = "") {
  const next = String(value || "").trim();
  const previous = authorization;
  authorization = next;
  if (source) authorizationSource = source;
  if (next === previous) return;
  logger.warn("[auth] 写入 token", {
    source: authorizationSource || "unknown",
    hasToken: Boolean(next),
    tokenLen: next.length,
    tokenPrefix: next.slice(0, 16),
    bearer: /^bearer\s/i.test(next),
  });
}

/**
 * 当前生效的鉴权串（= 全局 Authorization 头的值）。
 * 个别接口（如 `/settings`）要求把 token 显式写进请求头，用它取同一份值，不要另建来源。
 */
export function getRequestAuth() {
  return authorization;
}

/**
 * token 现状（不打明文）：请求层 / ASR 建链 / 语音链路排查「到底带没带、带的是哪条」时用。
 */
export function describeRequestAuth() {
  return {
    hasToken: Boolean(authorization),
    tokenLen: authorization.length,
    tokenPrefix: authorization.slice(0, 16),
    source: authorizationSource || "unknown",
  };
}

export function setRequestBaseURL(value: string) {
  if (value) baseURL = value;
}

export function getRequestBaseURL() {
  return baseURL;
}

/**
 * 写入全局 companyId（请求头 `companyId` 的值），由 App.vue 启动时写入。
 * 取值优先级：宿主启动参数 > App.vue 本地兜底配置 > 空串；为空时不带这个头。
 */
export function setRequestCompanyId(value: string, source = "") {
  const next = String(value || "").trim();
  const previous = companyId;
  companyId = next;
  if (source) companyIdSource = source;
  if (next === previous) return;
  logger.warn("[companyId] 写入 companyId", {
    source: companyIdSource || "unknown",
    hasCompanyId: Boolean(next),
    companyId: next,
  });
}

/** 当前生效的 companyId（= 全局 companyId 头的值） */
export function getRequestCompanyId() {
  return companyId;
}

/** App.vue 注入 COS 请求使用的用户 ID。 */
export function setRequestUserId(value: string) {
  requestUserId = value.trim();
}

export function getRequestUserId() {
  return requestUserId;
}

/** companyId 现状（请求层排查「到底带没带、用的哪份」时用） */
export function describeRequestCompanyId() {
  return {
    hasCompanyId: Boolean(companyId),
    companyId,
    source: companyIdSource || "unknown",
  };
}

/**
 * 合并请求头：**头名大小写不敏感**（HTTP 规范如此）。
 *
 * 之前用对象展开，`Guest-Role`（这里注入的）和调用方传的 `guest-role`（工作流按身份覆盖）
 * 会同时留在 header 对象里，uni.request / fetch 就发两条同名头；
 * 网关把它们合并成一个值，最终变成 `Guest-Role: OWNER, OWNER`，工作流按错误身份取数。
 *
 * 规则：同名（忽略大小写）只保留一份，后传入的覆盖前面的；空值忽略。
 */
function mergeHeaders(base: Record<string, string>, extra: Record<string, string> = {}) {
  const merged: Record<string, string> = {};
  /** lowerCase → 当前实际写入 merged 的键名 */
  const nameByLower = new Map<string, string>();

  const write = (name: string, value: string | undefined) => {
    if (!name || value == null || value === "") return;
    const lower = name.toLowerCase();
    const previous = nameByLower.get(lower);
    if (previous !== undefined) delete merged[previous];
    nameByLower.set(lower, name);
    merged[name] = String(value);
  };

  Object.entries(base).forEach(([name, value]) => write(name, value));
  Object.entries(extra).forEach(([name, value]) => write(name, value));
  return merged;
}

/**
 * 打包环境标识头（`env: <VITE_WEB_ENV>`）。
 * request 链路由 `getRequestHeaders` 自动带上；少数不走 request 的自有服务（如推送 HTTP）
 * 也用这一份，保证口径一致。开关关闭或 VITE_WEB_ENV 为空时返回空对象（关掉就真不带）。
 */
export function getBagEnvHeaders(): Record<string, string> {
  if (!BAG_ENV_ENABLED || !BAG_ENV_VALUE) return {};
  return { [BAG_ENV_HEADER_NAME]: BAG_ENV_VALUE };
}

/**
 * 按打包开关处理 `env` 头（头名大小写不敏感）：
 * - 开（Y）且 VITE_WEB_ENV 非空：强制写入构建期的那份值，调用方传的会被覆盖；
 * - 关（N / 未配置）：同名头一律摘掉，包括调用方显式传上来的。
 */
function applyBagEnvHeader(headers: Record<string, string>) {
  const result: Record<string, string> = {};
  Object.entries(headers).forEach(([name, value]) => {
    if (name.toLowerCase() === BAG_ENV_HEADER_NAME) return;
    result[name] = value;
  });
  return Object.assign(result, getBagEnvHeaders());
}

/**
 * 统一请求头：JSON / 上传 / SSE（fetch 与 XHR）都走这里。
 * Authorization、companyId、Guest-Role、env 都从这里出，调用方不用各自拼。
 */
export function getRequestHeaders(headers: Record<string, string> = {}) {
  const base: Record<string, string> = getVehicleHttpHeaders();
  // token 只由 App.vue 初始化时写入（宿主 query 里的 Authorization，取不到用本地配置），为空就不带头
  if (authorization) base.Authorization = authorization;
  // companyId 同样由 App.vue 写入（宿主 query 里的 companyId，取不到用本地配置），为空就不带头
  if (companyId) base.companyId = companyId;
  if (guestRole) base["Guest-Role"] = guestRole;
  // 调用方显式传的（如工作流的 Guest-Role）覆盖全局身份，且不会产生重名头
  return applyBagEnvHeader(mergeHeaders(mergeHeaders(base, headers), getVehicleHttpHeaders()));
}

export const GUEST_ROLE_OPTIONS = ["OWNER", "OPERATOR"] as const;

export type GuestRole = (typeof GUEST_ROLE_OPTIONS)[number];

export function isGuestRole(value: unknown): value is GuestRole {
  return typeof value === "string" && (GUEST_ROLE_OPTIONS as readonly string[]).includes(value);
}

/**
 * 写入驻场身份：选中「老板」即 OWNER，之后所有接口自动带 `Guest-Role: OWNER`。
 * 唯一入口是 App.vue 对 userStore.visitorRole 的 watch，页面不要各自调。
 */
export function setGuestRole(role: string | null | undefined) {
  guestRole = String(role || "").trim();
}

/** 当前入驻身份（调试 / 日志用） */
export function getGuestRole() {
  return guestRole;
}

type AuthFailureHandler = (statusCode: number, message: string) => void;

let authFailureHandler: AuthFailureHandler | null = null;
let authFailureNotifiedAt = 0;

/**
 * 注册鉴权失效回调。由 App 决定怎么恢复（通知宿主换 token / 退回上一页 / 提示重进）。
 */
export function setAuthFailureHandler(handler: AuthFailureHandler | null) {
  authFailureHandler = handler;
}

/**
 * 只对 401 触发：后端的 403 是「游客模式权限不足」这类正常业务响应，
 * 拿它去踢登录会误伤。并发请求同时 401 时只通知一次。
 */
function notifyAuthFailure(statusCode: number, message: string) {
  if (statusCode !== 401) return;
  const now = Date.now();
  if (now - authFailureNotifiedAt < 1000) {
    // 并发 401 被节流：也要留痕，否则排查时只看到「有一条 401」却不知道还有几条
    logger.warn("[auth] 401 忽略（1s 内已通知过）", { message });
    return;
  }
  logger.warn("[auth] 收到 401", { message, token: describeRequestAuth() });
  authFailureNotifiedAt = now;
  authFailureHandler?.(statusCode, message);
}

function unwrapResponse<T>(response: BaseResponse<T> | T): T {
  if (!response || typeof response !== "object" || !("code" in response)) return response as T;
  const envelope = response as BaseResponse<T>;
  // 主 API 成功包是 code=200；COS 预签名等 hfle 网关服务是 errorCode=200 + 业务码字符串
  // （code 形如 common.info.vo.success），两种都算成功并返回 data
  if (envelope.code === 200 || envelope.failed === false || envelope.errorCode === 200)
    return envelope.data;
  const message = envelope.message || "业务请求失败";
  // 网关把鉴权结果放在业务 code 里返回，HTTP 状态仍是 200
  notifyAuthFailure(envelope.code, message);
  throw new PlatformRequestError(message, envelope.code, envelope);
}

/** HTTP 层失败也要过一遍鉴权判定，再原样抛给调用方 */
function rethrowWithAuthCheck(error: unknown): never {
  if (error instanceof PlatformRequestError && error.statusCode) {
    notifyAuthFailure(error.statusCode, error.message);
  }
  throw error;
}

function parseUploadPayload<T>(data: unknown): BaseResponse<T> | T {
  if (data == null || data === "") {
    throw new PlatformRequestError("上传响应为空");
  }
  if (typeof data === "object") return data as BaseResponse<T> | T;
  try {
    return JSON.parse(String(data)) as BaseResponse<T> | T;
  } catch {
    throw new PlatformRequestError("上传响应无法解析");
  }
}

function readHttpErrorMessage(data: unknown, fallback: string) {
  const payload =
    typeof data === "string"
      ? (() => {
          try {
            return JSON.parse(data) as { message?: string };
          } catch {
            return null;
          }
        })()
      : data;
  if (payload && typeof payload === "object" && "message" in payload) {
    const message = String((payload as { message?: unknown }).message || "").trim();
    if (message) return message;
  }
  return fallback;
}

function createUploadRequest<T>(path: string, options: UploadOptions): JsonRequest<T> {
  return {
    async json() {
      const url = `${baseURL.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
      logger.info("upload", {
        url,
        filePath: options.filePath,
        fileProvided: Boolean(options.file),
        fileType: options.fileType,
      });
      const response = await platformUploadFile({
        url,
        filePath: options.filePath,
        file: options.file,
        name: options.name || "file",
        fileType: options.fileType || "image",
        formData: options.formData,
        headers: getRequestHeaders(),
      });
      logger.info("upload success", {
        statusCode: response.statusCode,
        data: String(response.data ?? "").slice(0, 200),
      });
      const statusCode = Number(response.statusCode) || 0;
      if (statusCode < 200 || statusCode >= 300) {
        const message = readHttpErrorMessage(response.data, `上传失败（${statusCode}）`);
        notifyAuthFailure(statusCode, message);
        throw new PlatformRequestError(message, statusCode, response.data);
      }
      return unwrapResponse(parseUploadPayload<T>(response.data));
    },
  };
}

function createJsonRequest<T>(
  method: string,
  path: string,
  data?: unknown,
  options: RequestOptions = {},
): JsonRequest<T> {
  return {
    async json() {
      const response = await platformRequest<BaseResponse<T> | T>(
        options.baseURL || baseURL,
        method,
        path,
        {
          ...options,
          data: options.data ?? data,
          headers: getRequestHeaders(options.headers),
        },
      ).catch(rethrowWithAuthCheck);
      return unwrapResponse(response.data);
    },
  };
}

export const request = {
  get<T>(path: string, data?: unknown, options?: RequestOptions) {
    return createJsonRequest<T>("GET", path, data, options);
  },
  post<T>(path: string, data?: unknown, options?: RequestOptions) {
    return createJsonRequest<T>("POST", path, data, options);
  },
  put<T>(path: string, data?: unknown, options?: RequestOptions) {
    return createJsonRequest<T>("PUT", path, data, options);
  },
  delete<T, D = unknown>(path: string, options?: RequestOptions<D>) {
    return createJsonRequest<T>("DELETE", path, undefined, options);
  },
  upload<T>(path: string, options: UploadOptions) {
    return createUploadRequest<T>(path, options);
  },
};
