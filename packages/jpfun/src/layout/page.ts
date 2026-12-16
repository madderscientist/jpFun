import { Diagnostic } from "../diagnostic.js";
import { Fraction } from "../fraction.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringResult } from "../lowering/types.js";
import type { SourceSpan } from "../parser/types.js";
import type { TextMeasurer, TextStyle } from "../render/types.js";
import type { LineOf, PlacedAttachment, Rect } from "./types.js";

/** 一页实际使用的纸张、版心和编号设置；尺寸均为 px。 */
export interface PageConfig {
    width: number;
    height: number; // Infinity 表示只按显式边界分页
    marginTop: number;
    marginBottom: number;
    marginLeft: number;
    marginRight: number;
    fillRatio: number;
    numbering: string;
    barNumbering: string;
    numberingFont: string;
}

export interface PageStart {
    readonly config: Readonly<PageConfig>;
    readonly justify: boolean;
    readonly sourceSpan: SourceSpan;
}
export interface LineGap {
    gap: number;
    minGap: number;
}
export function isPageStart(boundary: PageStart | LineGap): boundary is PageStart {
    return "config" in boundary;
}

/** 一列生效的分行标记：有页首取最后一个，否则行距逐项取较大值；没有标记返回 undefined */
export function columnBreak(column: readonly TemporalNodeBase[]): PageStart | LineGap | undefined {
    let page: PageStart | undefined;
    let gap: LineGap | undefined;
    for (let i = 0; i < column.length; i++) {
        const br = column[i].addon?.breakBefore;
        if (!br) continue;
        if (isPageStart(br)) page = br;
        else gap = gap ? { gap: Math.max(gap.gap, br.gap), minGap: Math.max(gap.minGap, br.minGap) } : br;
    }
    return page ?? gap;
}

/** 全局坐标中的页面边界与所含谱面行范围 */
export interface DocumentLayoutPage {
    readonly config: Readonly<PageConfig>;
    bounds: Rect;
    lineStart: number;  // 包含
    lineEnd: number;    // 不包含
}

/** 单条谱面行高于页面内容区时传给 engine 的结构化信号 */
export class PageLayoutError extends Error {
    constructor(
        readonly line: number,
        readonly requiredHeight: number,
        readonly availableHeight: number,
    ) {
        super(`Page cannot fit layout line ${line}: requires ${requiredHeight}px, available ${availableHeight}px`);
        this.name = "PageLayoutError";
    }
}

/** 没有 page 函数时使用的默认 A4 近似页面配置 */
export const DEFAULT_PAGE_CONFIG: Readonly<PageConfig> = Object.freeze({
    width: 794,
    height: Infinity,
    marginTop: 45,
    marginBottom: 48,
    marginLeft: 40,
    marginRight: 40,
    fillRatio: 0.5,
    numbering: "",
    barNumbering: "",
    numberingFont: "",
});

/**
 * 把已经测好自然高度的谱面行分页，并给出每行的全局顶部坐标。
 * 只有显式页首替换设置；自动分页只移动整行。
 * 返回的页面直接引用传入的 config，调用后修改它会与已算出的页面边界不一致。
 */
export function paginateLayoutLines(
    lines: readonly { pageStart?: Pick<PageStart, "config" | "justify"> }[],
    measure: (line: number) => { height: number; gap: number },
): { pages: DocumentLayoutPage[]; lineTops: number[] } {
    const pages: DocumentLayoutPage[] = [];
    const lineTops: number[] = [];
    let pageTop = 0;
    let start = 0;
    let page = DEFAULT_PAGE_CONFIG;
    while (start < lines.length) {
        page = lines[start].pageStart?.config ?? page;
        const availableHeight = page.height - page.marginTop - page.marginBottom;
        // 以本页首行为原点；负行距可能使后续行高于首行。
        let lastHeight = measure(start).height;
        let minY = 0, maxY = lastHeight;
        if (maxY > availableHeight + 1e-6) throw new PageLayoutError(start, maxY, availableHeight);
        lineTops[start] = 0;
        let end = start + 1;
        for (; end < lines.length && !lines[end].pageStart; end++) {
            const { height, gap } = measure(end);
            const y = lineTops[end - 1] + lastHeight + gap;
            const top = Math.min(minY, y), bottom = Math.max(maxY, y + height);
            if (bottom - top > availableHeight + 1e-6) break;
            lineTops[end] = y;
            lastHeight = height;
            minY = top;
            maxY = bottom;
        }

        const contentHeight = maxY - minY;
        const share = Number.isFinite(page.height) && end < lines.length && lines[end].pageStart?.justify !== false
            ? Math.max(0, availableHeight - contentHeight) / (end - start) : 0;
        const origin = pageTop + page.marginTop - minY;
        for (let i = start; i < end; i++) {
            lineTops[i] += origin + (i - start) * share;
        }

        const height = Number.isFinite(page.height)
            ? page.height
            : page.marginTop + contentHeight + page.marginBottom;
        pages.push({
            config: page,
            bounds: {
                x: 0,
                y: pageTop,
                w: page.width,
                h: height,
            },
            lineStart: start,
            lineEnd: end,
        });
        pageTop += height;
        start = end;
    }
    return { pages, lineTops };
}

/** 页码字号，同时也是放得下页码所需的最小下边距 */
export const PAGE_NUMBER_FONT_SIZE = 16;
const PAGE_NUMBER_STYLE: TextStyle = { fontSize: PAGE_NUMBER_FONT_SIZE, textAlign: "center", fill: "#606060" };

/** 单个 1 取当前页；多个 1 中最后一个取总页数，其余取当前页 */
function formatPageNumber(pattern: string, current: number, total: number): string {
    const last = pattern.lastIndexOf("1");
    const hasTotal = pattern.indexOf("1") !== last;
    return pattern.replace(/1/g, (_, index: number) => String(hasTotal && index === last ? total : current));
}

/**
 * 页码是页面的设置：分页之后浮在每页下边距带的中央，不占位；源码位置取首个启用页码的页首
 */
export function placePageNumbers(
    lines: readonly LayoutLine[],
    pages: readonly DocumentLayoutPage[],
    textMeasurer: TextMeasurer,
): PlacedAttachment | undefined {
    const start = lines.find(line => line.pageStart?.config.numbering)?.pageStart;
    if (!start) return undefined;
    const marks = pages.flatMap(({ bounds: page, config }, index) => {
        if (!config.numbering) return [];
        const style = { ...PAGE_NUMBER_STYLE, fontFamily: config.numberingFont };
        const text = formatPageNumber(config.numbering, index + 1, pages.length);
        const { w, h, baseline } = textMeasurer.measureText(text, style);
        const center = page.y + page.h - config.marginBottom / 2;
        return [{ text, x: page.x + page.w / 2, y: center - h / 2 + baseline, w, h, baseline, style }];
    });
    return {
        kind: "page-number",
        layer: "foreground",
        sourceSpan: start.sourceSpan,
        regions: marks.map(({ x, y, w, h, baseline }) => ({ x: x - w / 2, y: y - baseline, w, h })),
        paint(painter) {
            for (const mark of marks) painter.drawText(mark.text, mark.x, mark.y, mark.style);
        },
    };
}

/** breakBefore 为本行与上一行的间距，同列多个换行已逐项取较大值 */
export interface LayoutLine {
    config: Readonly<PageConfig>;
    breakBefore?: LineGap;
    pageStart?: PageStart;
    /** lowering 的结果只保留看得见的列 */
    columns: TemporalNodeBase[][];
}

/**
 * 同列边界只切一次。控制事件也获得行号，但不进入可见列；自动分页不改变谱面行。
 * 只依赖 lowering，记谱法因此能按本轮的行划分投影
 */
export function splitLayoutLines(result: LoweringResult) {
    const lines: LayoutLine[] = [];
    const indices = new WeakMap<TemporalNodeBase, number>();
    let currentLine: LayoutLine = { config: DEFAULT_PAGE_CONFIG, columns: [] };
    const latestEnd = new Fraction(), end = new Fraction();
    let sustained: TemporalNodeBase | undefined;

    for (const column of result.columns) {
        const boundary = columnBreak(column);
        if (boundary) {
            if (sustained && latestEnd.compare(column.t) > 0) throw Diagnostic.error.BreakInsideEvent(sustained.ast.sourceSpan);
            // 首行还没有内容和页首时，页首只设置首行，不切出空行
            if (!isPageStart(boundary) || lines.length || currentLine.columns.length || currentLine.pageStart) {
                lines.push(currentLine);
                currentLine = { config: currentLine.config, columns: [] };
            }
            if (isPageStart(boundary)) {
                currentLine.pageStart = boundary;
                currentLine.config = boundary.config;
            } else currentLine.breakBefore = boundary;
        }
        const visibleColumn: TemporalNodeBase[] = [];
        for (let i = 0; i < column.length; i++) {
            const node = column[i];
            indices.set(node, lines.length);
            if (node.visual) visibleColumn.push(node);
            if (!node.T.isZero() && end.copyFrom(node.t).add(node.T).compare(latestEnd) > 0) {
                latestEnd.copyFrom(end);
                sustained = node;
            }
        }
        if (visibleColumn.length) currentLine.columns.push(visibleColumn);
    }
    // 至少保留一行；强制换页新开的尾页也不能因没有可见内容而丢弃
    if (currentLine.columns.length || currentLine.pageStart || !lines.length) lines.push(currentLine);
    const lineOf: LineOf = node => {
        const line = indices.get(node.rootHost);
        if (line === undefined) throw new RangeError("Event does not belong to this layout");
        return line;
    };
    return { lines, lineOf };
}
