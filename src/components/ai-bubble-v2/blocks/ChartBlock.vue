<script setup lang="ts">
import type { EChartsType } from "echarts/core";
import type { Ref } from "vue";
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, toRaw, unref, watch } from "vue";
import { useVerticalScrollGesture } from "@/hooks/useVerticalScrollGesture";
import { clone, init } from "@/utils/echarts";
import { createLogger } from "@/utils/logger";

defineOptions({ name: "ChartBlock" });

const props = defineProps({
  blockId: { type: [String, Number], required: true },
  option: { type: Object, default: null },
  layout: { type: Object, default: null },
  embedded: { type: Boolean, default: false },
});

/**
 * 深色：跟随 AI 气泡主题（与 TableBlock / SuggestionBlock 同一套取法）。
 * 图表文字（标题 / 图例 / 坐标轴刻度与轴名 / 柱顶数值）统一按主题取色：
 * 浅色 #0d0d0d，深色 #ffffff；
 * 网格横线与轴线：浅色 #0d0d0d33，深色 #ffffff33。
 */
const bubbleDark = inject<Ref<boolean> | null>("ai-bubble-dark", null);
const isDark = computed(() => Boolean(bubbleDark ? unref(bubbleDark) : false));
const textColor = computed(() => (isDark.value ? "#ffffff" : "#0d0d0d"));
const lineColor = computed(() => (isDark.value ? "#ffffff33" : "#0d0d0d33"));

const logger = createLogger("chart");
const chartRoot = ref<unknown>(null);
useVerticalScrollGesture(chartRoot);
const chartEl = ref<unknown>(null);
/** 可视滚动容器宽度（不含横向撑开的画布），用于判断标题是否超出可视区域 */
const viewportWidth = ref(320);
const chartWidth = ref(320);
const chartHeight = ref(280);
const failed = ref(false);

let chart: EChartsType | null = null;
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let resizeObserver: ResizeObserver | null = null;
let windowResizeHandler: (() => void) | null = null;
let sizeRetry = 0;
let disposed = false;
let textMeasureContext: CanvasRenderingContext2D | null | undefined;

const MAX_SIZE_RETRY = 8;
/** 分类轴每项默认占用宽度；兼顾移动端可读性和横向滑动距离。 */
const DEFAULT_CATEGORY_WIDTH = 96;
const MIN_CATEGORY_WIDTH = 72;
/** 分组柱状图每根柱的最小横向占位：保证柱顶数字（如 18.91）互不挤压 */
const MIN_BAR_LABEL_SLOT = 30;
/** 横向条形图每个类目行的最小高度：避免长设备名与柱顶数字上下挤在一起 */
const HORIZONTAL_BAR_ROW_HEIGHT = 26;
const DEFAULT_FONT_SIZE = 11;
const DEFAULT_FONT_FAMILY = "sans-serif";
/** 画布左右基础留白：压到 8px，让绘图区更贴近正文左边缘（与文字对齐） */
const DEFAULT_GRID_SIDE = 8;
const DEFAULT_GRID_TOP = 12;
const DEFAULT_GRID_BOTTOM = 24;
const DEFAULT_AXIS_NAME_GAP = 24;
const TITLE_VERTICAL_PADDING = 12;
const LEGEND_LINE_HEIGHT = 24;
const LEGEND_ITEM_MIN_WIDTH = 80;
/** 饼图 / 雷达图：图例与图形之间的最小呼吸间距，以及图形最小可用直径 */
const POLAR_LEGEND_GAP = 16;
const POLAR_MIN_DIAMETER = 160;
const AXIS_NAME_TOP_SPACE = 12;

interface ChartLayout {
  minHeight?: string;
  categoryWidth?: number;
}

function toArray<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value: any) {
  return String(value?.value ?? value ?? "");
}

function estimateTextWidth(
  text: unknown,
  fontSize = DEFAULT_FONT_SIZE,
  fontFamily = DEFAULT_FONT_FAMILY,
  fontWeight: string | number = "normal",
) {
  const content = String(text ?? "");
  if (typeof document !== "undefined") {
    if (textMeasureContext === undefined)
      textMeasureContext = document.createElement("canvas").getContext("2d");
    if (textMeasureContext) {
      textMeasureContext.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
      return textMeasureContext.measureText(content).width;
    }
  }
  return [...content].reduce((width, char) => {
    return width + (char.charCodeAt(0) > 0xFF ? fontSize : fontSize * 0.58);
  }, 0);
}

function longestLineWidth(text: unknown, textStyle: Record<string, any> = {}) {
  const fontSize = Number(textStyle.fontSize) || DEFAULT_FONT_SIZE;
  const fontFamily = textStyle.fontFamily || DEFAULT_FONT_FAMILY;
  const fontWeight = textStyle.fontWeight || "normal";
  return Math.max(
    0,
    ...String(text ?? "")
      .split("\n")
      .map(line => estimateTextWidth(line, fontSize, fontFamily, fontWeight)),
  );
}

function normalizeSeries(series: any[], textColor: string) {
  const barSeriesCount = series.filter(item => item?.type === "bar").length;
  let barIndex = -1;
  return series.map((item) => {
    if (!item || typeof item !== "object") return item;
    const isBar = item.type === "bar";
    if (isBar) barIndex += 1;
    const baseLabel = isBar
      ? { show: true, position: "top", formatter: "{c}", ...item.label }
      : item.label;
    // 数值标签（柱顶数字等）颜色跟主题，不跟随系列配色，避免深底上看不见；
    // 落在柱体内部的标签保留原色（通常白字压在色块上）。
    const isInsideLabel = String(baseLabel?.position || "").startsWith("inside");
    /**
     * 分组柱状图数据量大的时候，同组柱子挨得很近，柱顶数字会横向挤成一团
     * （如 11.84 和 11.34 叠在一起）。这里按系列下标把相邻两列的标签上下
     * 错开一档距离，并略收小字号；配合 chartMinWidth 给每根柱留出最小横向空间，
     * 让所有数字都完整可见、互不重叠。后端显式给了 fontSize / distance 时仍尊重后端。
     */
    const groupedBarLabel = isBar && barSeriesCount > 1 && !isInsideLabel
      ? {
          fontSize: Math.min(Number(baseLabel?.fontSize) || DEFAULT_FONT_SIZE - 1, DEFAULT_FONT_SIZE - 1),
          distance: barIndex % 2 === 0 ? 4 : 16,
        }
      : {};
    const label = baseLabel && typeof baseLabel === "object" && !isInsideLabel
      ? { ...groupedBarLabel, ...baseLabel, color: textColor }
      : baseLabel;
    /**
     * 折线图兜底：后端有时只给点位样式（symbol / itemStyle.color），漏给 lineStyle
     * 或给了 width:0 / show:false，画布上就只剩点位、看不到折线。这里统一补一条可见的线：
     * 颜色优先取 lineStyle.color，其次 series.color / itemStyle.color / 首个点位色；
     * 后端显式给了有效线宽则原样保留。
     */
    const lineColor = String(
      item.lineStyle?.color
      || item.color
      || (Array.isArray(item.itemStyle?.color) ? item.itemStyle.color[0] : item.itemStyle?.color)
      || "#3b82f6",
    );
    const lineStyle = item.type === "line"
      ? {
          ...item.lineStyle,
          // 折线图必须画出折线：强制 show，线宽缺省补 2，透明色 / opacity:0 换成可见值
          show: true,
          width: Number(item.lineStyle?.width) > 0 ? item.lineStyle.width : 2,
          opacity: Number(item.lineStyle?.opacity) > 0 ? item.lineStyle.opacity : 1,
          color: lineColor === "transparent" ? "#3b82f6" : lineColor,
        }
      : undefined;

    const colors = Array.isArray(item.itemStyle?.color) ? [...item.itemStyle.color] : null;
    if (!colors?.length) return { ...item, label, ...(lineStyle ? { lineStyle } : {}) };

    const data = Array.isArray(item.data) ? item.data : [];
    return {
      ...item,
      label,
      ...(lineStyle ? { lineStyle } : {}),
      itemStyle: { ...item.itemStyle, color: undefined },
      data: data.map((point: any, index: number) => {
        const pointStyle =
          point && typeof point === "object" && !Array.isArray(point) ? point.itemStyle : null;
        const itemStyle = { ...pointStyle, color: colors[index % colors.length] };
        return point && typeof point === "object" && !Array.isArray(point)
          ? { ...point, itemStyle }
          : { value: point, itemStyle };
      }),
    };
  });
}

/** 标题按当前字号渲染所需的完整宽度（不换行、不省略） */
function titleTextWidth(title: any) {
  return toArray(title).reduce((max, item) => {
    if (item?.show === false) return max;
    const textStyle = { fontSize: DEFAULT_FONT_SIZE + 2, ...item?.textStyle };
    const subtextStyle = { fontSize: DEFAULT_FONT_SIZE, ...item?.subtextStyle };
    return Math.max(
      max,
      ...String(item?.text || "").split("\n").map(line => longestLineWidth(line, textStyle)),
      ...String(item?.subtext || "").split("\n").map(line => longestLineWidth(line, subtextStyle)),
    );
  }, 0);
}

/**
 * 标题超出可视宽度时不再换行（换行会占用高度、把下方图表挤得更紧），
 * 而是按完整文本宽度撑开画布，由外层 scroll-view 横向滚动查看左右两端。
 */
function titleLayout(title: any, availableWidth: number) {
  const fullWidth = Math.ceil(titleTextWidth(title));
  const limit = Math.max(80, availableWidth - 24);
  const explicitWidth = toArray(title).reduce((max, item) => Math.max(max, Number(item?.width) || 0), 0);
  const width = explicitWidth || (fullWidth > limit ? fullWidth + 8 : limit);
  return { fullWidth, limit, width, overflowing: fullWidth > limit };
}

function titleHeight(title: any, availableWidth = 320) {
  const { width } = titleLayout(title, availableWidth);
  return toArray(title).reduce((height, item) => {
    if (item?.show === false || !String(item?.text || "").trim()) return height;
    const textStyle = { fontSize: DEFAULT_FONT_SIZE + 2, ...item?.textStyle };
    const subtextStyle = { fontSize: DEFAULT_FONT_SIZE, ...item?.subtextStyle };
    // 超出时画布已按标题完整宽度撑开，不额外换行；未超出时按显式换行计行数
    const titleLines = String(item.text).split("\n").reduce((count, line) => count + Math.max(1, Math.ceil(longestLineWidth(line, textStyle) / width)), 0);
    const subtext = String(item?.subtext || "").trim();
    const subtextLines = subtext ? subtext.split("\n").length : 0;
    return height + titleLines * (Number(textStyle.lineHeight) || Number(textStyle.fontSize) * 1.4)
      + subtextLines * (Number(subtextStyle.lineHeight) || Number(subtextStyle.fontSize) * 1.4)
      + TITLE_VERTICAL_PADDING;
  }, 0);
}

function legendHeight(legend: any, series: any[], chartWidth: number) {
  return toArray(legend).reduce((height, item) => {
    const names = Array.isArray(item?.data) ? item.data : series.map(seriesItem => seriesItem?.name).filter(Boolean);
    if (item?.show === false || !names.length) return height;
    const fontSize = Number(item?.textStyle?.fontSize) || DEFAULT_FONT_SIZE;
    const itemGap = Number(item?.itemGap) || 12;
    const itemWidth = Number(item?.itemWidth) || 12;
    // ECharts plain 图例每项 = 色块 + 色块与文字间距(itemGap) + 文字，再加项间 itemGap。
    // 按偏保守的可用宽度估算行数，宁可多留一行高度，也不能让图例压到饼图上。
    const totalWidth = names.reduce((sum, name) => sum + Math.max(
      LEGEND_ITEM_MIN_WIDTH,
      estimateTextWidth(name, fontSize) + itemWidth + itemGap * 2 + 8,
    ), 0) + Math.max(0, names.length - 1) * itemGap;
    const usableWidth = Math.max(chartWidth - 24, LEGEND_ITEM_MIN_WIDTH);
    return height + Math.max(1, Math.ceil(totalWidth / usableWidth)) * LEGEND_LINE_HEIGHT;
  }, 0);
}

function normalizeTitle(title: any, textColor: string, availableWidth = 320) {
  const { width, overflowing } = titleLayout(title, availableWidth);
  const overflow = overflowing ? "none" : "breakAll";
  return toArray(title).map(item => ({
    ...item,
    // 超出可视宽度时左对齐，从滚动起始位置就能看到标题开头，向右滚动看完整内容
    left: item?.left ?? (overflowing ? "left" : "center"),
    top: 0,
    width: item?.width ?? width,
    textStyle: {
      fontSize: DEFAULT_FONT_SIZE + 2,
      fontWeight: 600,
      ...item?.textStyle,
      overflow,
      color: textColor,
    },
    subtextStyle: {
      fontSize: DEFAULT_FONT_SIZE,
      ...item?.subtextStyle,
      overflow,
      color: textColor,
    },
  }));
}

function normalizeLegend(legend: any, top: number, textColor: string) {
  return toArray(legend).map(item => ({
    ...item,
    left: item?.left ?? "center",
    top,
    itemWidth: item?.itemWidth ?? 12,
    itemHeight: item?.itemHeight ?? 8,
    itemGap: item?.itemGap ?? 12,
    /**
     * 图例全部展示、超出自动换行：不再用 ECharts 的 scroll 分页模式
     * （scroll 会出现「◀ 1/7 ▶」翻页控件，饼图设备名多的时候看不全）。
     */
    type: "plain",
    textStyle: {
      fontSize: DEFAULT_FONT_SIZE,
      overflow: "break",
      ...item?.textStyle,
      color: textColor,
    },
  }));
}

function resolveCategoryWidth(layout: ChartLayout | null | undefined) {
  return Math.max(MIN_CATEGORY_WIDTH, Number(layout?.categoryWidth) || DEFAULT_CATEGORY_WIDTH);
}

/** 分组柱状图按柱数撑开类目槽位，保证每根柱顶数字都有足够横向空间 */
function resolveChartCategoryWidth(layout: ChartLayout | null | undefined, series: any[]) {
  const base = resolveCategoryWidth(layout);
  const barSeriesCount = (Array.isArray(series) ? series : []).filter(item => item?.type === "bar").length;
  return barSeriesCount > 1 ? Math.max(base, barSeriesCount * MIN_BAR_LABEL_SLOT) : base;
}

function normalizeCategoryAxis(axis: any, categoryWidth?: number) {
  if (!Array.isArray(axis?.data)) return axis;

  const axisLabel = axis.axisLabel || {};
  const fontSize = Number(axisLabel.fontSize) || DEFAULT_FONT_SIZE;
  const labelWidth = categoryWidth ? Math.max(48, categoryWidth - 16) : undefined;

  return {
    ...axis,
    axisLabel: {
      interval: 0,
      hideOverlap: false,
      lineHeight: Math.ceil(fontSize * 1.35),
      ...axisLabel,
      // 横向条形图的 Y 类目轴不设 width：交给 containLabel 按真实文本自动留白，
      // 避免后端过窄的 width 把设备名左右裁掉；无 width 时 overflow 不会生效。
      ...(labelWidth ? { width: labelWidth } : { width: undefined }),
      /**
       * 类目名**单行截断**：超宽的就用省略号收尾，不再折成两三行。
       * 折行会把轴标签区顶得很高、把柱子压扁，长设备名（「临港吊车02（CC0350CG0023）」这类）
       * 尤其明显；截断后每根柱子下面只占一行。
       * 放在 `...axisLabel` 之后是为了压掉后端可能给的 break / breakAll。
       */
      overflow: "truncate",
      ellipsis: "...",
      rotate: 0,
    },
  };
}

function isCategoryAxis(axis: any) {
  return axis?.type === "category" || Array.isArray(axis?.data);
}

/**
 * 富文本标签（axisLabel.rich / label.rich）里写死的 color 会盖掉外层 color，
 * 这里把每个片段一并刷成主题色，否则深色底上仍是后端给的深灰字。
 */
function themedRich(rich: any, textColor: string) {
  if (!rich || typeof rich !== "object") return rich;
  const next: Record<string, any> = {};
  Object.keys(rich).forEach((key) => {
    const style = rich[key];
    next[key] = style && typeof style === "object" ? { ...style, color: textColor } : style;
  });
  return next;
}

/**
 * 坐标轴文字（刻度标签 / 轴名）与线条（网格横线 / 轴线）统一跟主题取色。
 * 轴线的颜色改变后，未单独配置颜色的 axisTick 会一并跟随。
 * 底部（x 轴）刻度标签同样走 axisLabel.color：深色 #ffffff，浅色 #0d0d0d。
 */
function applyAxisTheme(axis: any, textColor: string, lineColor: string) {
  if (!axis || typeof axis !== "object") return axis;
  const axisLabel = { ...axis.axisLabel, color: textColor };
  if (axisLabel.rich) axisLabel.rich = themedRich(axisLabel.rich, textColor);
  return {
    ...axis,
    axisLabel,
    nameTextStyle: { ...axis.nameTextStyle, color: textColor },
    splitLine: { ...axis.splitLine, lineStyle: { ...axis.splitLine?.lineStyle, color: lineColor } },
    axisLine: { ...axis.axisLine, lineStyle: { ...axis.axisLine?.lineStyle, color: lineColor } },
  };
}

function axisLabelExtent(axis: any) {
  const labels = Array.isArray(axis?.data) ? axis.data.map(textOf) : [];
  if (labels.length) return Math.max(...labels.map(label => longestLineWidth(label, axis.axisLabel)));
  /**
   * 数值轴（value/log）没有 data 数组，旧实现直接返回 0，grid.left 只剩基础留白，
   * Y 轴刻度（100/80/60…）就会被挤到画布外或与正文左边缘对不齐。
   * 这里按 min/max/interval 推算最宽刻度文本，让网格边缘恰好容纳刻度并贴住正文。
   */
  const type = String(axis?.type || "").toLowerCase();
  // time 轴刻度是日期文本，不能用数字宽度估算；其余按数值轴处理。
  if (type === "time") return 0;
  const hasBounds = Number.isFinite(Number(axis?.min)) || Number.isFinite(Number(axis?.max));
  if (type !== "value" && type !== "log" && !hasBounds) return 0;
  const fontSize = Number(axis?.axisLabel?.fontSize) || DEFAULT_FONT_SIZE;
  const min = Number(axis?.min);
  const max = Number(axis?.max);
  const interval = Number(axis?.interval);
  const samples: number[] = [];
  if (Number.isFinite(min) && Number.isFinite(max)) {
    if (Number.isFinite(interval) && interval > 0) {
      for (let value = min; value <= max + interval / 2; value += interval) samples.push(value);
    } else {
      samples.push(min, max);
    }
  }
  if (!samples.length) samples.push(0, 100);
  return Math.max(0, ...samples.map(value => estimateTextWidth(String(Math.round(value)), fontSize)));
}

function axisBottomSpace(axis: any) {
  const labels = Array.isArray(axis?.data) ? axis.data.map(textOf) : [];
  const fontSize = Number(axis?.axisLabel?.fontSize) || DEFAULT_FONT_SIZE;
  const lineHeight = Number(axis?.axisLabel?.lineHeight) || Math.ceil(fontSize * 1.35);
  /**
   * 标签与轴线之间的间距（echarts 默认 8px）必须算进来：
   * 这里只留 labelHeight 的话，标签最后一行会正好贴着画布底边，被切掉小半截。
   */
  const marginValue = Number(axis?.axisLabel?.margin);
  const labelMargin = Number.isFinite(marginValue) ? marginValue : 8;
  /**
   * 类目名已在 normalizeCategoryAxis 里改成 `overflow: truncate` 单行省略，
   * 这里只按文本里显式写的换行算行数，不再按宽度估算折行。
   */
  const lineCount = (label: string) => label.split("\n").length;
  const labelHeight = lineHeight * Math.max(1, ...labels.map(lineCount));
  const axisNameSpace = String(axis?.name || "").trim()
    ? Number(axis?.nameGap) || DEFAULT_AXIS_NAME_GAP
    : 0;
  return Math.ceil(labelMargin + labelHeight + axisNameSpace + 12);
}

function resolveTopSpace(
  option: any,
  xAxes: any[],
  yAxes: any[],
  series: any[],
  chartWidth: number,
  availableWidth = chartWidth,
) {
  const titleSpace = titleHeight(option.title, availableWidth);
  const legendSpace = legendHeight(option.legend, series, chartWidth);
  const hasYAxisName = yAxes.some(axis => String(axis?.name || "").trim());
  const topAxes = xAxes.filter(axis => axis?.position === "top");
  const topAxisSpace = Math.max(0, ...topAxes.map(axisBottomSpace));
  const axisNameSpace = legendSpace && hasYAxisName ? AXIS_NAME_TOP_SPACE : 0;
  return Math.max(DEFAULT_GRID_TOP + titleSpace + legendSpace + axisNameSpace, topAxisSpace);
}

function createDefaultGrid(
  option: any,
  xAxes: any[],
  yAxes: any[],
  series: any[],
  chartWidth: number,
  availableWidth = chartWidth,
) {
  const rightAxes = yAxes.filter(axis => axis?.position === "right");
  const bottomAxes = xAxes.filter(axis => axis?.position !== "top");

  const requiredRight = Math.max(
    DEFAULT_GRID_SIDE,
    ...rightAxes.map(
      axis => axisLabelExtent(axis) + (axis?.name && axis?.nameLocation === "middle" ? DEFAULT_AXIS_NAME_GAP : 0) + 12,
    ),
  );
  const bottom = Math.max(DEFAULT_GRID_BOTTOM, ...bottomAxes.map(axisBottomSpace));

  return {
    top: resolveTopSpace(option, xAxes, yAxes, series, chartWidth, availableWidth),
    right: Math.ceil(requiredRight),
    bottom,
    /**
     * 左侧贴正文：left 只留基础间距，真实刻度宽度交给 containLabel 让 ECharts 按渲染文本计算。
     * 不能改成 containLabel:false + 手算宽度 —— Y 轴刻度带 formatter（千分位 1,000 / 84,583.7）
     * 或后端没给 min/max 时，估算值会远小于真实文本，标签就溢出画布左边缘被裁掉。
     */
    left: DEFAULT_GRID_SIDE,
    containLabel: true,
  };
}

/**
 * 饼图 / 雷达图按上方标题 + 多行图例的实际高度动态定位，避免标题 / 图例换行后压到图形。
 * 图例改成 plain 全部展示后，设备多时可能占三四行；原来固定 center「50%, 55%」
 * 会让环形图顶到图例上。这里按实测画布高度在剩余区域里居中并收紧半径，
 * 后端显式给了 center / radius 时仍尊重后端配置。
 */
function centerPolarSeries(
  series: any[],
  titleSpace: number,
  legendSpace: number,
  chartWidth: number,
  chartHeight = 0,
) {
  // 画布高度以实测为准；未测量时回退到 CSS 的 min-height: 280px / aspect-ratio: 4 / 3
  const height = Math.max(280, chartHeight || chartWidth * 0.75);
  const topSpace = titleSpace + legendSpace + POLAR_LEGEND_GAP;
  const availableHeight = Math.max(120, height - topSpace - 8);
  const centerY = topSpace + availableHeight / 2;
  const radius = Math.min(availableHeight, chartWidth - 24) / 2 * 0.92;
  return series.map((item) => {
    if (!item || typeof item !== "object") return item;
    if (item.type !== "pie" && item.type !== "radar") return item;
    return {
      ...item,
      center: item.center ?? ["50%", `${Math.round(centerY / height * 100)}%`],
      ...(item.type === "pie" ? { radius: item.radius ?? `${Math.round(radius)}px` } : {}),
    };
  });
}

/**
 * 将后端 option 转为稳定的展示配置：业务样式原样保留，仅补齐缺失的布局规则。
 * 默认内容以画布中线为基准；分类标签保持横向，通过画布宽度和动态边距完整展示。
 * 文字与线条颜色统一由主题决定（textColor / lineColor），不沿用后端配置里的固定色。
 */
function normalizeOption(
  raw: Record<string, any> | null,
  layout?: ChartLayout | null,
  width = 320,
  textColor = "#0d0d0d",
  lineColor = "#0d0d0d33",
  height = 0,
  availableWidth = 320,
) {
  if (!raw) return raw;
  const option = clone(toRaw(raw));
  const sourceSeries = Array.isArray(option.series) ? option.series : [];
  const sourceXAxes = toArray(option.xAxis);
  const sourceYAxes = toArray(option.yAxis);
  const categoryWidth = resolveChartCategoryWidth(layout, sourceSeries);
  const normalizeAxis = (axis: any, categoryAxisWidth?: number) => {
    const base = isCategoryAxis(axis)
      ? normalizeCategoryAxis(axis, categoryAxisWidth)
      // 数值轴：允许 ECharts 自动隐藏重叠刻度（如 0 / 2,000 / 4,000… 挤在一起）
      : { ...axis, axisLabel: { hideOverlap: true, ...axis?.axisLabel } };
    return applyAxisTheme(base, textColor, lineColor);
  };
  const xAxes = sourceXAxes.map(axis => normalizeAxis(axis, categoryWidth));
  const yAxes = sourceYAxes.map(axis => normalizeAxis(axis));
  const titleSpace = titleHeight(option.title, availableWidth);
  const legendSpace = legendHeight(option.legend, sourceSeries, width);
  const series = centerPolarSeries(
    normalizeSeries(sourceSeries, textColor),
    titleSpace,
    legendSpace,
    width,
    height,
  );

  const next: Record<string, any> = {
    ...option,
    series,
    textStyle: { ...option.textStyle, color: textColor },
  };

  if (option.title) {
    const title = normalizeTitle(option.title, textColor, availableWidth);
    next.title = Array.isArray(option.title) ? title : title[0];
  }
  if (option.legend) {
    const legend = normalizeLegend(option.legend, titleSpace, textColor);
    next.legend = Array.isArray(option.legend) ? legend : legend[0];
  }
  if (option.xAxis) next.xAxis = Array.isArray(option.xAxis) ? xAxes : xAxes[0];
  if (option.yAxis) next.yAxis = Array.isArray(option.yAxis) ? yAxes : yAxes[0];
  if (option.xAxis || option.yAxis) {
    const defaultGrid = createDefaultGrid(option, xAxes, yAxes, series, width, availableWidth);
    if (!option.grid) {
      next.grid = defaultGrid;
    } else if (!Array.isArray(option.grid)) {
      next.grid = {
        ...option.grid,
        top: defaultGrid.top,
        right: Math.max(Number(option.grid.right) || 0, defaultGrid.right),
        bottom: Math.max(Number(option.grid.bottom) || 0, defaultGrid.bottom),
        /**
         * 左侧与上方正文对齐：不沿用后端偏大的 grid.left。
         * 顶层 event=echarts 下发的 option 常自带 grid.left（如 60 / "10%"），
         * 旧写法 Math.max(后端值, defaultGrid.left+2) 会保留它，把 Y 轴刻度推离画布左边缘。
         * 统一用基础留白 + containLabel:true：既贴正文，又让 ECharts 按真实刻度文本
         * （千分位 1,000 / 84,583.7 等）自动留足空间，避免左侧数字被裁切。
         */
        left: DEFAULT_GRID_SIDE,
        containLabel: true,
      };
    }
  }

  if (option.radar) {
    const canvasHeight = Math.max(280, height || width * 0.75);
    const radarTop = titleSpace + legendSpace + POLAR_LEGEND_GAP;
    const radarCenterY = `${Math.round((radarTop + Math.max(120, canvasHeight - radarTop - 8) / 2) / canvasHeight * 100)}%`;
    const radar = toArray(option.radar).map(item => ({
      ...item,
      center: item?.center ?? ["50%", radarCenterY],
      axisName: {
        overflow: "break",
        ...item?.axisName,
        color: textColor,
      },
    }));
    next.radar = Array.isArray(option.radar) ? radar : radar[0];
  }

  return next;
}

const chartLayout = computed(() => props.layout as ChartLayout | null);
const chartOption = computed(
  () => normalizeOption(
    props.option,
    chartLayout.value,
    chartWidth.value,
    textColor.value,
    lineColor.value,
    chartHeight.value,
    viewportWidth.value,
  ),
);
/**
 * 饼图 / 雷达图图例多行时，按「标题 + 图例 + 呼吸间距 + 图形最小直径」撑高画布，
 * 保证环形图既有足够空间，又不会向上顶到标题或图例。普通坐标系图表维持原高度。
 */
const polarMinHeight = computed(() => {
  const option = props.option as Record<string, any> | null;
  const series = Array.isArray(option?.series) ? option.series : [];
  if (!series.some(item => item?.type === "pie" || item?.type === "radar")) return undefined;
  const needed = titleHeight(option?.title, viewportWidth.value)
    + legendHeight(option?.legend, series, chartWidth.value)
    + POLAR_LEGEND_GAP
    + POLAR_MIN_DIAMETER
    + 16;
  return `${Math.ceil(Math.max(280, needed))}px`;
});
/**
 * 横向条形图按类目数撑高画布：每行至少 HORIZONTAL_BAR_ROW_HEIGHT，
 * 避免设备名、柱顶数字和底部数值刻度上下叠在一起。
 */
const horizontalBarMinHeight = computed(() => {
  const option = props.option as Record<string, any> | null;
  const yAxis = toArray(option?.yAxis).find(isCategoryAxis);
  const categories = Array.isArray(yAxis?.data) ? yAxis.data : [];
  if (!categories.length) return undefined;
  const xAxis = toArray(option?.xAxis)[0];
  const series = Array.isArray(option?.series) ? option.series : [];
  const needed = titleHeight(option?.title, viewportWidth.value)
    + legendHeight(option?.legend, series, chartWidth.value)
    + axisBottomSpace(xAxis)
    + categories.length * HORIZONTAL_BAR_ROW_HEIGHT
    + 16;
  return `${Math.ceil(Math.max(280, needed))}px`;
});
const chartMinHeight = computed(
  () => chartLayout.value?.minHeight
    || (props.embedded
      ? `${Math.max(280, Number.parseInt(polarMinHeight.value || horizontalBarMinHeight.value || "280", 10))}px`
      : undefined)
    || polarMinHeight.value
    || horizontalBarMinHeight.value,
);

function categoryAxis(option: any) {
  return toArray(option?.xAxis).find(isCategoryAxis) ?? toArray(option?.yAxis).find(isCategoryAxis);
}

function horizontalCategoryAxis(option: any) {
  return toArray(option?.xAxis).find(isCategoryAxis);
}

const chartMinWidth = computed(() => {
  // 标题超出可视宽度时按完整标题宽度撑开画布，让外层 scroll-view 可以横向滚动查看左右两端
  const titleMinWidth = Math.ceil(titleLayout(props.option?.title, viewportWidth.value).width + 24);
  const option = chartOption.value;
  const axis = horizontalCategoryAxis(option);
  const categories = Array.isArray(axis?.data) ? axis.data : [];
  if (!categories.length) {
    return titleMinWidth > viewportWidth.value ? `${titleMinWidth}px` : undefined;
  }

  const categoryWidth = resolveChartCategoryWidth(chartLayout.value, option.series);
  const labelWidth = Number(axis?.axisLabel?.width) || categoryWidth;
  const labelWidths = categories.map((category: any) =>
    Math.min(labelWidth, longestLineWidth(textOf(category), axis.axisLabel)),
  );
  const slotsWidth = categories.length * categoryWidth;
  const grid = option?.grid && !Array.isArray(option.grid) ? option.grid : {};
  const gridLeft = typeof grid.left === "number" ? grid.left : DEFAULT_GRID_SIDE;
  const gridRight = typeof grid.right === "number" ? grid.right : DEFAULT_GRID_SIDE;
  const edgeSpace = Math.ceil(
    (labelWidths[0] || 0) / 2 + (labelWidths[labelWidths.length - 1] || 0) / 2,
  );

  return `${Math.ceil(Math.max(titleMinWidth, gridLeft + slotsWidth + gridRight + edgeSpace))}px`;
});

function readSeriesValue(item: any) {
  if (item == null) return null;
  if (typeof item === "number" || typeof item === "string") return item;
  if (Array.isArray(item)) return item[item.length - 1];
  if (typeof item === "object") return item.value ?? null;
  return null;
}

function readSeriesLabel(item: any, index: number, categories: string[]) {
  if (item && typeof item === "object" && !Array.isArray(item) && item.name)
    return String(item.name);
  if (Array.isArray(item) && item.length > 1) return String(item[0]);
  return String(categories[index] ?? `#${index + 1}`);
}

function formatValue(value: unknown) {
  if (value == null || value === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  return String(Math.round(num * 100) / 100);
}

function readTitle(option: any) {
  const node = toArray(option?.title)[0];
  return String(node?.text || "").trim();
}

function readCategories(option: any) {
  const axis = categoryAxis(option);
  return toArray(axis?.data).map(textOf);
}

const fallbackSeries = computed(() => {
  const option = chartOption.value;
  if (!option) return [];
  const categories = readCategories(option);
  const series = Array.isArray(option.series) ? option.series : [];
  return series
    .map((item: any, seriesIndex: number) => {
      const data = Array.isArray(item?.data) ? item.data : [];
      const rows = data
        .map((point: any, index: number) => ({
          label: readSeriesLabel(point, index, categories),
          value: formatValue(readSeriesValue(point)),
        }))
        .filter((row: { value: string }) => row.value !== "");
      return {
        id: `series-${seriesIndex}`,
        name: String(item?.name || "").trim(),
        rows,
      };
    })
    .filter((item: { rows: unknown[] }) => item.rows.length);
});

const fallbackTitle = computed(() => readTitle(chartOption.value));
const hasFallbackData = computed(() => fallbackSeries.value.length > 0);

function getChartElement(): HTMLElement | null {
  const target = chartEl.value as { $el?: unknown } | null;
  const element = target?.$el ?? target;
  return typeof HTMLElement !== "undefined" && element instanceof HTMLElement ? element : null;
}

function getViewportElement(): HTMLElement | null {
  const target = chartRoot.value as { $el?: unknown } | null;
  const element = target?.$el ?? target;
  if (!(typeof HTMLElement !== "undefined" && element instanceof HTMLElement)) return null;
  return (element.querySelector(".chart-block__scroll") as HTMLElement | null) || element;
}

function renderDomChart() {
  const element = getChartElement();
  if (!element) {
    if (sizeRetry < MAX_SIZE_RETRY) {
      sizeRetry += 1;
      scheduleRenderChart();
    }
    return;
  }

  if (!element.clientWidth || !element.clientHeight) {
    if (sizeRetry < MAX_SIZE_RETRY) {
      sizeRetry += 1;
      scheduleRenderChart();
      return;
    }
    /**
     * 尺寸一直是 0 不能判成「渲染失败」：页面被压栈隐藏时（进作业指导 / 任务协同再返回）
     * 容器尺寸必然是 0。一旦置 failed，canvas 就被 v-show 掉，尺寸永远停在 0，
     * ResizeObserver 再也收不到变化 —— 返回后图表会永久退化成下面的数据清单（看起来像表格）。
     * 这里只把计数清零，等尺寸恢复时由 ResizeObserver 重新触发渲染。
     */
    sizeRetry = 0;
    return;
  }

  sizeRetry = 0;
  const viewport = getViewportElement();
  if (viewport?.clientWidth) viewportWidth.value = viewport.clientWidth;
  chartWidth.value = element.clientWidth;
  chartHeight.value = element.clientHeight;
  if (!chart) chart = init(element);
  chart.setOption(chartOption.value, { notMerge: true, lazyUpdate: false, silent: true });
  chart.resize();
}

function renderChart() {
  if (disposed || !props.option) return;
  failed.value = false;
  try {
    renderDomChart();
  } catch (error) {
    logger.error("render failed", error);
    failed.value = true;
    chart?.dispose();
    chart = null;
  }
}

function scheduleRenderChart() {
  if (disposed) return;
  if (renderTimer) clearTimeout(renderTimer);
  void nextTick(() => {
    if (disposed) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderChart();
    }, 80);
  });
}

function disposeChart() {
  disposed = true;
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (windowResizeHandler) window.removeEventListener("resize", windowResizeHandler);
  windowResizeHandler = null;
  chart?.dispose();
  chart = null;
}

watch(() => props.option, scheduleRenderChart, { deep: true });
watch(chartOption, scheduleRenderChart);

onMounted(async () => {
  disposed = false;
  await nextTick();
  const element = getChartElement();
  if (typeof ResizeObserver !== "undefined" && element) {
    resizeObserver = new ResizeObserver(scheduleRenderChart);
    resizeObserver.observe(element);
  } else if (typeof window !== "undefined") {
    windowResizeHandler = scheduleRenderChart;
    window.addEventListener("resize", windowResizeHandler);
  }
  scheduleRenderChart();
});

onBeforeUnmount(disposeChart);
</script>

<template>
  <view
    ref="chartRoot"
    class="chart-block"
    :class="[{ 'chart-block--embedded': embedded, 'chart-block--dark': isDark }]"
  >
    <scroll-view
      v-show="!failed"
      class="chart-block__scroll"
      scroll-x
      :show-scrollbar="false"
      :style="{ minHeight: chartMinHeight }"
    >
      <view
        ref="chartEl"
        class="chart-block__canvas"
        :style="{ minWidth: chartMinWidth, minHeight: chartMinHeight }"
      />
    </scroll-view>
    <view v-if="failed && hasFallbackData" class="chart-block__data">
      <text v-if="fallbackTitle" class="chart-block__data-title">
        {{ fallbackTitle }}
      </text>
      <view v-for="series in fallbackSeries" :key="series.id" class="chart-block__data-series">
        <text v-if="series.name" class="chart-block__data-series-name">
          {{ series.name }}
        </text>
        <view v-for="(row, rowIndex) in series.rows" :key="rowIndex" class="chart-block__data-row">
          <text class="chart-block__data-label">
            {{ row.label }}
          </text>
          <text class="chart-block__data-value">
            {{ row.value }}
          </text>
        </view>
      </view>
    </view>
    <text v-else-if="failed" class="chart-block__fallback">
      图表暂无法展示
    </text>
  </view>
</template>

<style lang="scss" scoped>
.chart-block {
  width: 100%;
  margin-top: 24rpx;
  padding: 32rpx;
  box-sizing: border-box;
  border-radius: 20rpx;
  background: #fff;
}
.chart-block--embedded {
  padding: 0;
  border-radius: 0;
  background: transparent;
}
/* 深色：图表文字已改为 #ffffff，白底卡片会让文字看不见，跟随气泡走透明底 */
.chart-block--dark {
  background: transparent;
}
.chart-block--dark .chart-block__fallback,
.chart-block--dark .chart-block__data-series-name {
  color: #ffffff
}
.chart-block--dark .chart-block__data-title,
.chart-block--dark .chart-block__data-value {
  color: #ffffff;
}
.chart-block--dark .chart-block__data-label {
  color: #ffffff
}
.chart-block--dark .chart-block__data-row {
  border-bottom-color: rgba(255, 255, 255, 0.12);
}
.chart-block__scroll {
  width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
}
.chart-block__canvas {
  touch-action: pan-x !important;
  :deep(*) { touch-action: pan-x !important; }
  width: 100%;
  min-height: 280px;
  overflow: hidden;
  aspect-ratio: 4 / 3;
}
.chart-block--embedded .chart-block__scroll {
  min-height: 280px;
  aspect-ratio: 4 / 3;
}
.chart-block--embedded .chart-block__canvas {
  height: 100%;
  min-height: inherit;
  aspect-ratio: auto;
}
.chart-block__fallback {
  display: block;
  padding: 48rpx 0;
  color: #8a8f99;
  font-size: 26rpx;
  text-align: center;
}
.chart-block__data {
  display: flex;
  flex-direction: column;
  padding: 8rpx 0;
}
.chart-block__data-title {
  display: block;
  margin-bottom: 12rpx;
  color: #1a1a1a;
  font-size: 28rpx;
  font-weight: 600;
  line-height: 40rpx;
}
.chart-block__data-series {
  display: flex;
  flex-direction: column;
  margin-bottom: 8rpx;
}
.chart-block__data-series-name {
  display: block;
  margin: 8rpx 0 4rpx;
  color: #8a8f99;
  font-size: 24rpx;
  line-height: 34rpx;
}
.chart-block__data-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10rpx 0;
  border-bottom: 1rpx solid #f0f1f3;
}
.chart-block__data-row:last-child {
  border-bottom: none;
}
.chart-block__data-label {
  flex: 1;
  min-width: 0;
  color: #4a4f57;
  font-size: 26rpx;
  line-height: 36rpx;
}
.chart-block__data-value {
  margin-left: 24rpx;
  color: #1a1a1a;
  font-size: 26rpx;
  font-weight: 600;
  line-height: 36rpx;
}
</style>
