import type { Rect } from "./types.js";
import type { SourceSpan } from "../parser/types.js";
import { ErrorDiagnostic } from "../diagnostic.js";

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

export interface PageDirective {
    readonly sourceSpan: SourceSpan;
    readonly patch: Partial<PageConfig>;
    readonly currentFont: string;
    readonly once?: boolean;
    readonly justify?: boolean;
}
export interface LineGap {
    gap: number;
    minGap: number;
}
export function isPageDirective(boundary: PageDirective | LineGap): boundary is PageDirective {
    return "patch" in boundary;
}

export interface PageStart {
    config: PageConfig;
    continuation: PageConfig;
    justify: boolean;
    numberingSpan?: SourceSpan; // 本列为新页或延续页提供的非空页码格式
}
export const PAGE_NUMBER_FONT_SIZE = 16;

export function resolvePageStart(base: PageConfig, declarations: readonly PageDirective[]): PageStart {
    let config = base, justify = true;
    let numberedAt: SourceSpan | undefined, continuingAt: SourceSpan | undefined;
    for (const { patch, currentFont, once, justify: stretch, sourceSpan } of declarations) {
        const apply = (p: PageConfig) => {
            if (!Object.keys(patch).length && (p.numberingFont || !(p.numbering || p.barNumbering))) return p;
            const next = { ...p, ...patch };
            if (!next.numberingFont && (next.numbering || next.barNumbering)) next.numberingFont = currentFont;
            return next;
        };
        const next = apply(config);
        if (!once) base = base === config ? next : apply(base);
        config = next;
        justify &&= stretch !== false;
        if (patch.numbering !== undefined) {
            numberedAt = patch.numbering ? sourceSpan : undefined;
            if (!once) continuingAt = numberedAt;
        }
    }
    const sourceSpan = declarations[declarations.length - 1].sourceSpan;
    for (const p of [config, base]) {
        if (p.marginLeft + p.marginRight >= p.width || p.marginTop + p.marginBottom >= p.height)
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的边距没有留下可用的内容区域", sourceSpan);
        if (p.numbering && p.marginBottom < PAGE_NUMBER_FONT_SIZE)
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的 bottom 至少需要 {minBottom}px 才能放下页码", sourceSpan, { minBottom: PAGE_NUMBER_FONT_SIZE });
    }
    return { config, continuation: base, justify, numberingSpan: numberedAt ?? continuingAt };
}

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
 * 只有显式页首的行携带设置；自动分页后恢复该段的延续设置。
 * 行高和行距按候选页设置读取：同一行的编号或横向版心改变时，其附件占用可能不同。
 * 重排时 once 页只可缩短；上一轮已移到延续页的行不再回填，避免横排对齐与分页相互振荡。
 */
export function paginateLayoutLines(
    lines: readonly { pageStart?: PageStart }[],
    measure: (line: number, page: PageConfig) => { height: number; gap: number },
    previousEnd?: (start: number) => number | undefined,
): { pages: DocumentLayoutPage[]; lineTops: number[] } {
    const pages: DocumentLayoutPage[] = [];
    const lineTops: number[] = [];
    let pageTop = 0;
    let start = 0;
    let continuation = DEFAULT_PAGE_CONFIG;
    while (start < lines.length) {
        const boundary = lines[start].pageStart;
        const page = boundary?.config ?? continuation;
        if (boundary) continuation = boundary.continuation;
        const availableHeight = page.height - page.marginTop - page.marginBottom;
        // 以本页首行为原点；负行距可能使后续行高于首行。
        let lastHeight = measure(start, page).height;
        let minY = 0, maxY = lastHeight;
        if (maxY > availableHeight + 1e-6) throw new PageLayoutError(start, maxY, availableHeight);
        lineTops[start] = 0;
        let end = start + 1;
        const limit = page !== continuation ? previousEnd?.(start) ?? lines.length : lines.length;
        for (; end < limit && !lines[end].pageStart; end++) {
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
        const share = Number.isFinite(page.height) && end < lines.length && lines[end]?.pageStart?.justify !== false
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