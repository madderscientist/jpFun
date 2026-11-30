import type { Rect } from "./types.js";
import type { SourceSpan } from "../parser/types.js";
import type { TemporalNodeBase } from "../functions/temporal.js";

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