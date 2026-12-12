import { Diagnostic } from "../diagnostic.js";
import type { Extent, Track } from "../lowering/track.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringResult } from "../lowering/types.js";
import { createHost, getLayoutBounds, prepareLayoutHost, unionLayoutBoxes } from "./host.js";
import { alignHorizontalBars, prepareHorizontalLine } from "./horizontal.js";
import {
    attachmentContext,
    collectDisplaced,
    isDisplaced,
    placeAndMeasure,
    type AttachmentDomain,
    type BaseAttachmentContext,
    type Overhangs,
} from "./measure.js";
import { bindNotation, type NotationFactory } from "./notation.js";
import { paginateLayoutLines, PageLayoutError, splitLayoutLines, type DocumentLayoutPage } from "./page.js";
import { liftInto } from "./range.js";
import { createSubdomains } from "./subdomain.js";
import type { HorizontalSolver, LayoutHost, LayoutPrepareContext, LayoutResources, LineOf, PlacedAttachment, Rect, Scratch } from "./types.js";
import { includeHostExtent, ROW_GAP_RATIO, solveVerticalAxes } from "./vertical.js";

export interface DocumentLayoutOptions {
    rowGap?: number;            // 强制覆盖每行的轨道间距；缺省按该行最大字号推导
    horizontalOnly?: boolean | "natural"; // 只做横排，natural 不施加页宽约束
    solver?: HorizontalSolver;  // 横向求解算法，默认 solveSpring
    notation?: NotationFactory; // 记谱法；缺省为节点与附件自带的简谱画法
}

export interface DocumentLayoutResult {
    readonly lineOf: LineOf;
    /** 节点在本次排版中的主体，含复合体内部的成员；未参与排版的节点返回 undefined */
    readonly hostOf: (node: TemporalNodeBase) => LayoutHost | undefined;
    diagnostics: Diagnostic[];       // 本轮私有：parser 与 lowering 诊断的副本，排版诊断只追加到这里
    hosts: LayoutHost[];             // 正文时间列中已准备尺寸并获得最终坐标的主体
    attachments: PlacedAttachment[]; // box、tie、beam、歌词等非时间对象的最终几何
    bounds: Rect;                    // 所有对象和辅助对象的最终外接矩形
    lineCount: number;               // 按换行控制切分后的谱面行数量
    pages: DocumentLayoutPage[];     // 全局坐标中的页面边界与谱面行范围
}

/**
 * 完成 lowering 结果的全部几何计算
 *
 * lowering 结果只读：几何写入本轮新建的 LayoutHost，同一份 lowering 可以并存多份排版
 */
export function layoutDocument(
    result: LoweringResult,
    resources: LayoutResources,
    options: DocumentLayoutOptions = {},
): DocumentLayoutResult {
    const { hostPainter, attachmentPainter, decorationHandlers, attachments: layoutAttachments }
        = bindNotation(result, resources.decorationHandlers, options.notation);
    const hosts = new Map<TemporalNodeBase, LayoutHost>();
    let prepared = false;
    const hostOf = (node: TemporalNodeBase) => {
        let host = hosts.get(node);
        if (!host) {
            // 准备阶段之后的新主体没有尺寸，几何会静默落在原点
            if (prepared) throw new Error(`Layout host requested for unprepared node "${node.kind}"`);
            hosts.set(node, host = createHost(node, hostPainter(node)));
        }
        return host;
    };
    const diagnostics = [...result.diagnostics];
    const scratches = new Map<object, unknown>();
    const scratch: Scratch = <T>(owner: object, init: () => T) => {
        if (!scratches.has(owner)) scratches.set(owner, init());
        return scratches.get(owner) as T;
    };
    const { lines, lineOf } = splitLayoutLines(result, hostOf);
    const lift = liftInto(result.rootTrack);
    const displaced = collectDisplaced(result);
    // 子域在主体准备时就排版完毕；它认领的附件保留块内几何，随块平移
    const subdomains = createSubdomains(layoutAttachments, displaced, attachmentPainter);
    const context: LayoutPrepareContext = {
        ...resources,
        decorationHandlers,
        lineOf,
        hostOf,
        scratch,
        solver: options.solver,
        layoutSubdomain: (owner, columns, root, attachments) => subdomains.layout(context, owner, columns, root, attachments),
    };

    // 1. 准备可见主体的固有尺寸与装饰尺寸
    const visible: LayoutHost[] = [];
    for (const line of lines) {
        for (const column of line.columns) {
            for (const host of column) {
                prepareLayoutHost(host, context);
                visible.push(host);
            }
        }
    }
    prepared = true;
    const documentAttachments = layoutAttachments.filter(attachment => !subdomains.claimed(attachment));

    // 2. 横向弹簧布局，得到 box.x；两个显式页首之间的行共用版心宽度并对齐小节线
    const horizontal = lines.map((line, index) => prepareHorizontalLine(line.columns, index, context));
    const views = horizontal.map(line => line.view);
    for (const attachment of documentAttachments) attachmentPainter(attachment).prepareHorizontal?.(views, context);
    if (options.horizontalOnly === "natural") {
        for (const line of horizontal) line.layout(Infinity);
    } else {
        for (let start = 0, end; start < lines.length; start = end) {
            for (end = start + 1; end < lines.length && !lines[end].pageStart; end++);
            const page = lines[start].config;
            const width = page.width - page.marginLeft - page.marginRight;
            const regions = horizontal.slice(start, end).map(line => line.layout(width, page.fillRatio));
            alignHorizontalBars(views.slice(start, end), regions, width);
            for (let i = start; i < end; i++) {
                for (const column of views[i].columns) for (const host of column) host.box.x += page.marginLeft;
            }
        }
    }
    if (options.horizontalOnly) {
        return {
            diagnostics,
            hostOf: node => hosts.get(node),
            hosts: visible,
            attachments: [],
            bounds: { x: 0, y: 0, w: 0, h: 0 },
            lineCount: lines.length,
            lineOf,
            pages: [],
        };
    }

    // 3. 纵向：主体占用与轨道间距在重排间不变，附件越出的部分由 reserved 逐行追加
    const hostExtents = lines.map(() => new Map<Track, Extent>());
    let documentGap = 0;
    const rowGaps = lines.map((line, i) => {
        let gap = 0;
        for (const column of line.columns) {
            for (const host of column) {
                includeHostExtent(hostExtents[i], host);
                gap = Math.max(gap, host.size * ROW_GAP_RATIO);
            }
        }
        documentGap = Math.max(documentGap, gap);
        return gap;
    });
    const domain: AttachmentDomain = { hostExtents: i => hostExtents[i], views, lift, painterOf: attachmentPainter };
    let pages: DocumentLayoutPage[] = [];
    const measureLine = (i: number, extra?: Map<Track, Extent>) => {
        const line = lines[i];
        const solved = solveVerticalAxes(hostExtents[i], result.rootTrack, options.rowGap ?? (rowGaps[i] || documentGap), scratch, extra);
        // 行顶高出主旋律上沿（基线 - 半字高）的外扩先借用行距，再保留 minGap
        let top = Infinity;
        for (const column of line.columns) {
            for (const host of column) {
                top = Math.min(top, (solved.axes.get(host.track) ?? 0) - host.size / 2);
            }
        }
        const { gap = 0, minGap = 0 } = line.breakBefore ?? {};
        return { ...solved, gap: Math.max(gap - (top < Infinity ? Math.max(0, top) : 0), Math.min(gap, minGap)) };
    };
    const rows = lines.map((_, i) => measureLine(i));
    const placeVertically = (reserved: Overhangs): BaseAttachmentContext => {
        // reserved 是稀疏数组，forEach 只重算有附件预留的行
        reserved.forEach((extra, i) => { rows[i] = measureLine(i, extra); });
        let lineTops: number[];
        try {
            ({ pages, lineTops } = paginateLayoutLines(lines, i => rows[i]));
        } catch (error) {
            if (!(error instanceof PageLayoutError)) throw error;
            // 用溢出的元素的 span 构成 Error
            const line = lines[error.line];
            let start = Infinity;
            let end = -Infinity;
            for (const column of line?.columns ?? []) {
                for (const { node } of column) {
                    start = Math.min(start, node.ast.sourceSpan.start);
                    end = Math.max(end, node.ast.sourceSpan.end);
                }
            }
            if (Number.isFinite(start)) {
                throw Diagnostic.error.PageOverflow(
                    error.requiredHeight,
                    error.availableHeight,
                    { start, end },
                );
            }
            throw error;
        }
        const visualAxisOf = (line: number, track: Track) => lineTops[line] + (rows[line].axes.get(track) ?? 0);
        lines.forEach(({ columns }, i) => {
            for (const column of columns) for (const host of column) {
                host.box.y = visualAxisOf(i, host.track) - host.box.visualAxis;
                host.painter.onPlaced?.(host);
            }
        });
        return attachmentContext(context, domain, { pageOfLine: i => lines[i].config, pages }, visualAxisOf);
    };

    // 4. 放置并测量正文 attachment，有新增占用才重排，最后施加后置平移
    // 正文的作用域是全文：子域认领的附件有平移时，正文依赖它也只能读布局快照
    const displacement = { hosts: displaced.map(hostOf), layoutOnly: displaced.length > 0 || layoutAttachments.some(isDisplaced) };
    const { items } = placeAndMeasure(domain, placeVertically, documentAttachments, subdomains.lookup, displacement);
    let next = 0;
    const attachments = layoutAttachments.map<PlacedAttachment>(attachment => {
        const { geometry } = subdomains.lookup(attachment) ?? items[next++];
        return {
            kind: attachment.kind,
            regions: geometry.regions,
            layer: attachment.layer,
            sourceSpan: attachment.sourceSpan,
            paint(painter) { geometry.paint(painter); },
        };
    });

    // 最终画布只使用排版盒，不追踪盒外悬挂图形
    const boxes = pages.map(page => page.bounds);
    for (const host of visible) boxes.push(getLayoutBounds(host));
    for (const attachment of attachments) for (const region of attachment.regions) boxes.push(region);
    const bounds: Rect = { x: 0, y: 0, w: 0, h: 0 };
    unionLayoutBoxes(bounds, boxes);

    return {
        diagnostics,
        hostOf: node => hosts.get(node),
        hosts: visible,
        attachments,
        bounds,
        lineCount: lines.length,
        lineOf,
        pages,
    };
}
