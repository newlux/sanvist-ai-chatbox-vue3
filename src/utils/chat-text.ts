/**
 * 用户提问的换行清洗：统一换行符并压掉多余空行。
 *
 * 输入框 / 宿主 WebView / 历史回包可能带 \r\n、\r 或连续换行（含纯空白行）：
 * - H5 的 uni-text 会把 \n 拆成 <br>，残留的 \r 在 white-space: pre-wrap 下又会被当成一次强制换行，
 *   一个回车就变成「空行」；
 * - 连续换行或纯空白行同样会把气泡撑出与输入不一致的空白。
 *
 * 发送与历史展示共用这一口径：保留单次换行，去掉多余空行与行尾空白。
 */
export function normalizeUserTextBreaks(value?: string | null): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+$/g, ""))
    .filter(line => line.trim() !== "")
    .join("\n")
    .trim();
}
