import type { Rect, PageConfig } from "./types.js";
import type { PageStart } from "../lowering/types.js";

/** 全局坐标中的页面边界与所含谱面行范围 */
export interface DocumentLayoutPage {
    config: PageConfig;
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
export const DEFAULT_PAGE_CONFIG: Readonly<PageConfig> = {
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
};

/**
 * 补齐页面配置并保证返回值可直接用于布局
 */
export function normalizePageConfig(source: Partial<PageConfig> = {}): PageConfig {
    const height = source.height ?? DEFAULT_PAGE_CONFIG.height;
    const page = {
        width: source.width ?? DEFAULT_PAGE_CONFIG.width,
        height: height <= 0 ? Infinity : height,
        marginTop: Math.max(0, source.marginTop ?? DEFAULT_PAGE_CONFIG.marginTop),
        marginBottom: Math.max(0, source.marginBottom ?? DEFAULT_PAGE_CONFIG.marginBottom),
        marginLeft: Math.max(0, source.marginLeft ?? DEFAULT_PAGE_CONFIG.marginLeft),
        marginRight: Math.max(0, source.marginRight ?? DEFAULT_PAGE_CONFIG.marginRight),
        fillRatio: source.fillRatio ?? DEFAULT_PAGE_CONFIG.fillRatio,
        numbering: source.numbering ?? "",
        barNumbering: source.barNumbering ?? "",
        numberingFont: source.numberingFont ?? DEFAULT_PAGE_CONFIG.numberingFont,
    };

    if (!Number.isFinite(page.width) || page.width <= 0) {
        throw new Error(`Page width must be a positive finite number, got ${page.width}`);
    }
    if (page.height !== Infinity && (!Number.isFinite(page.height) || page.height <= 0)) {
        throw new Error(`Page height must be positive or Infinity, got ${page.height}`);
    }

    if (![page.marginTop, page.marginBottom, page.marginLeft, page.marginRight].every(Number.isFinite)) {
        throw new Error("Page margins must be finite non-negative numbers");
    }

    const contentWidth = page.width - page.marginLeft - page.marginRight;
    if (contentWidth <= 0) {
        throw new Error(`Page horizontal margins leave no content width: ${contentWidth}px`);
    }

    const contentHeight = page.height - page.marginTop - page.marginBottom;
    if (Number.isFinite(page.height) && contentHeight <= 0) {
        throw new Error(`Page vertical margins leave no content height: ${contentHeight}px`);
    }
    return page;
}

/**
 * 把已经测好自然高度的谱面行分页，并给出每行的全局顶部坐标。
 * pageStarts 只记录显式页首；自动分页后恢复该段的延续设置。
 * 行高和行距按候选页设置读取：同一行的编号或横向版心改变时，其附件占用可能不同。
 */
export function paginateLayoutLines(
    lineCount: number,
    pageStarts: readonly (PageStart | undefined)[],
    measure: (line: number, page: PageConfig) => { height: number; gap: number },
): { pages: DocumentLayoutPage[]; lineTops: number[] } {
    const pages: DocumentLayoutPage[] = [];
    const lineTops: number[] = [];
    let pageTop = 0;
    let start = 0;
    let continuation = DEFAULT_PAGE_CONFIG;
    while (start < lineCount) {
        const boundary = pageStarts[start];
        const page = boundary?.config ?? continuation;
        if (boundary) continuation = boundary.continuation;
        const availableHeight = page.height - page.marginTop - page.marginBottom;
        // 以本页首行为原点；负行距可能使后续行高于首行。
        let lastHeight = measure(start, page).height;
        let minY = 0, maxY = lastHeight;
        if (maxY > availableHeight + 1e-6) throw new PageLayoutError(start, maxY, availableHeight);
        lineTops[start] = 0;
        let end = start + 1;
        for (; end < lineCount && !pageStarts[end]; end++) {
            const { height, gap } = measure(end, page);
            const y = lineTops[end - 1] + lastHeight + gap;
            const top = Math.min(minY, y), bottom = Math.max(maxY, y + height);
            if (bottom - top > availableHeight + 1e-6) break;
            lineTops[end] = y;
            lastHeight = height;
            minY = top;
            maxY = bottom;
        }

        const contentHeight = maxY - minY;
        const share = Number.isFinite(page.height) && end < lineCount && pageStarts[end]?.justify !== false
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