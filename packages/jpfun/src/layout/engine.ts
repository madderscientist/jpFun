import { Diagnostic } from "../diagnostic.js";
import { sizeOf, type TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringResult } from "../lowering/types.js";
import { ABSENT, createHost, isSettled, localBounds, offsetOf, placeHost } from "./host.js";
import { alignHorizontalBars, prepareHorizontalLine, type HorizontalWindow } from "./horizontal.js";
import { createMeasurement } from "./measure.js";
import { bindNotation, type NotationFactory } from "./notation.js";
import { paginateLayoutLines, PageLayoutError, placePageNumbers, splitLayoutLines, type DocumentLayoutPage } from "./page.js";
import { createSubdomains } from "./subdomain.js";
import type { HorizontalSolver, LayoutContext, LayoutHost, LayoutPrepareContext, LayoutResources, LineOf, PlacedAttachment, Rect, Scratch } from "./types.js";
import type { VerticalSolution } from "./vertical.js";


/** 零尺寸的主体落在 to 的锚点上 */
function settleAt({ box }: LayoutHost, to: LayoutHost) {
    box.x = to.box.x + to.box.anchor;
    box.y = to.box.y + to.box.visualAxis;
}

export interface DocumentLayoutOptions {
    horizontalOnly?: boolean | "natural"; // 只做横排，natural 不施加页宽约束
    solver?: HorizontalSolver;  // 横向求解算法，默认 solveSpring
    notation?: NotationFactory; // 记谱法；缺省为节点与附件自带的简谱画法
}

export interface DocumentLayoutResult {
    readonly lineOf: LineOf;
    /** 节点在本次排版中的主体，含复合体内部的成员与记谱法不给主体的节点（零尺寸，见 Notation.host）；未参与排版的节点返回 undefined */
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
    const { lines, lineOf } = splitLayoutLines(result);
    const hosts = new Map<TemporalNodeBase, LayoutHost>();
    const diagnostics = [...result.diagnostics];
    const scratches = new Map<object, unknown>();
    const scratch: Scratch = <T>(owner: object, init: () => T) => {
        if (!scratches.has(owner)) scratches.set(owner, init());
        return scratches.get(owner) as T;
    };
    // 准备主体之外的一切只读本轮：主体只由画法在准备时新建，几何不会静默落在原点
    const query: LayoutContext = {
        textMeasurer: resources.textMeasurer,
        decorationHandlers: resources.decorationHandlers,
        lineOf,
        hostOf(node) {
            const host = hosts.get(node);
            if (!host || !isSettled(host)) throw new Error(`Layout host requested for unprepared node "${node.kind}"`);
            return host;
        },
        scratch,
    };
    const notation = bindNotation(result, query, options.notation);
    const { hostPainter, rowOf } = notation;
    /** 声明了后置平移的主体 */
    const displaced: LayoutHost[] = [];
    /** 记谱法不给主体的节点的主体 */
    const absent: LayoutHost[] = [];
    const create = (node: TemporalNodeBase) => {
        const host = createHost(node, hostPainter(node) ?? ABSENT);
        hosts.set(node, host);
        if (host.painter === ABSENT) absent.push(host);
        else {
            const { x, y } = offsetOf(node);
            if (x || y) displaced.push(host);
        } return host;
    };
    const placed = (host: LayoutHost) => host.painter !== ABSENT;
    /** 画法为成员新建的主体：只为本份 lowering 的可见节点，别份文档的节点在 lineOf 处报错 */
    const adopted: LayoutHost[] = [];
    const adopt = (node: TemporalNodeBase) => {
        if (!node.visual) throw new Error(`Layout host requested for invisible node "${node.kind}"`);
        lineOf(node);
        const host = create(node);
        adopted.push(host);
        return host;
    };
    /** 准备画法交来的主体；子域的成员占列，复合体自己排列的成员不占列 */
    const prepare = (host: LayoutHost, inColumn?: boolean) => {
        if (hosts.get(host.node) !== host) throw new Error("Layout host is not created by this layout");
        return measurement.prepareHost(host, context, inColumn);
    };
    // 子域在主体准备时定尺寸，排好的块随复合体放置；它认领的附件与正文的一起平移、绘制
    const context: LayoutPrepareContext = {
        ...query,
        hostOf: node => hosts.get(node) ?? adopt(node),
        prepareHost: host => prepare(host),
        layoutSubdomain: (owner, columns, root, attachments) => subdomain(context, owner, columns, root, attachments),
    };
    const measurement = createMeasurement(query, notation, displaced, !!options.horizontalOnly);
    const subdomain = createSubdomains(notation, measurement, prepare, options.solver);

    // 1. 列拓扑在准备之前就已确定，记谱法不给主体的节点不占列；准备可见主体的固有尺寸与装饰尺寸
    const lineColumns = lines.map(line => line.columns.map(column => column.map(create)));
    if (absent.length) for (const [i, columns] of lineColumns.entries()) lineColumns[i] = columns.map(column => column.filter(placed)).filter(column => column.length);
    for (const host of absent) measurement.prepareHost(host, context);
    const window: HorizontalWindow = {};
    const horizontal = lineColumns.map((columns, index) => prepareHorizontalLine(columns, index, rowOf, window));
    const views = horizontal.map(line => line.view);
    const lineHosts: LayoutHost[][] = [];
    const visible: LayoutHost[] = [];
    for (const view of views) {
        const hosts: LayoutHost[] = [];
        for (const column of view.columns) {
            for (const host of column) {
                measurement.prepareHost(host, context, true);
                hosts.push(host);
                visible.push(host);
            }
        }
        lineHosts.push(hosts);
    }
    // 画法建了却既没准备也没被摆放的主体没有几何，不算参与排版
    for (const host of adopted) if (!isSettled(host)) hosts.delete(host.node);

    // 2. 横向弹簧布局，得到 box.x；两个显式页首之间的行共用版心宽度并对齐小节线
    // 子域已认领的附件之外都归正文
    const size = measurement.prepareDomain({ lines: views, window, root: result.rootTrack, pageOfLine: i => lines[i].config });
    const finish: (() => void)[] = [];
    if (options.horizontalOnly === "natural") {
        for (const line of horizontal) finish.push(...line.layout(Infinity, options.solver).finish);
    } else {
        for (let start = 0, end; start < lines.length; start = end) {
            for (end = start + 1; end < lines.length && !lines[end].pageStart; end++);
            const page = lines[start].config;
            const width = page.width - page.marginLeft - page.marginRight;
            const regions = horizontal.slice(start, end).map(line => line.layout(width, options.solver, page.fillRatio));
            alignHorizontalBars(views.slice(start, end), regions, width);
            for (let i = start; i < end; i++) {
                for (const host of lineHosts[i]) host.box.x += page.marginLeft;
            }
            for (const region of regions) finish.push(...region.finish);
        }
    }
    for (const then of finish) then();
    // 主体先落在各自的行轴上
    for (const host of visible) placeHost(host, 0);
    /** 不占列的主体落在本行其后第一个主体的锚点上，行尾时为其前一个 */
    const follow = () => absent.length && lines.forEach(line => {
        let pending: LayoutHost[] = [], last: LayoutHost | undefined;
        for (const host of line.columns.flat().map(node => hosts.get(node)!)) {
            if (!placed(host)) pending.push(host);
            else {
                for (const absent of pending) settleAt(absent, host);
                pending = [];
                last = host;
            }
        }
        if (last) for (const absent of pending) settleAt(absent, last);
    });
    follow();
    if (options.horizontalOnly) {
        return {
            diagnostics,
            hostOf: hosts.get.bind(hosts),
            hosts: visible,
            attachments: [],
            bounds: { x: 0, y: 0, w: 0, h: 0 },
            lineCount: lines.length,
            lineOf,
            pages: [],
        };
    }

    // 3. 纵向：逐行沿 Track 树由内向外排轨并给附件定尺寸，再分页、放置（子域块随复合体）、施加后置平移、按定尺寸的顺序绘制
    /** 行顶高出主旋律上沿（基线 - 半字高）的外扩先借用行距，再保留 minGap */
    const gapOf = (i: number, { axes }: VerticalSolution) => {
        let top = Infinity;
        for (const [track, run] of views[i].trackRuns) {
            const axis = axes.get(track) ?? 0;
            for (const { node } of run) top = Math.min(top, axis - sizeOf(node) / 2);
        }
        const { gap = 0, minGap = 0 } = lines[i].breakBefore ?? {};
        return Math.max(gap - (top < Infinity ? Math.max(0, top) : 0), Math.min(gap, minGap));
    };
    const { solutions, place } = size();
    let paginated: ReturnType<typeof paginateLayoutLines>;
    try {
        paginated = paginateLayoutLines(lines, i => ({ height: solutions[i].height, gap: gapOf(i, solutions[i]) }));
    } catch (error) {
        if (!(error instanceof PageLayoutError)) throw error;
        let start = Infinity;
        let end = -Infinity;
        for (const { node } of lineHosts[error.line] ?? []) {
            start = Math.min(start, node.ast.sourceSpan.start);
            end = Math.max(end, node.ast.sourceSpan.end);
        }
        const span = Number.isFinite(start) ? { start, end }    // 有可见主体，标记整行内容
            : lines[error.line].pageStart?.sourceSpan           // 空行由 @page() 开启，标记这个 page
            ?? result.columns.find(column => lineOf(column[0]) === error.line)![0].ast.sourceSpan;  // 遍历时间列，找到该行的第一个事件，通常就是 @br()
        throw Diagnostic.error.PageOverflow(error.requiredHeight, error.availableHeight, span);
    }
    const { pages, lineTops } = paginated;
    place(lineTops);
    const attachments = measurement.finish();
    follow();
    const pageNumbers = placePageNumbers(lines, pages, resources.textMeasurer);
    if (pageNumbers) attachments.push(pageNumbers);

    // 最终画布只使用排版盒，不追踪盒外悬挂图形
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const include = (x: number, y: number, w: number, h: number) => {
        if (x < left) left = x;
        if (y < top) top = y;
        if (x + w > right) right = x + w;
        if (y + h > bottom) bottom = y + h;
    };
    for (const { bounds: { x, y, w, h } } of pages) include(x, y, w, h);
    for (const host of visible) {
        const { x, y, w, h } = localBounds(host);
        include(host.box.x + x, host.box.y + y, w, h);
    }
    for (const attachment of attachments) for (const { x, y, w, h } of attachment.regions) include(x, y, w, h);
    const bounds: Rect = left < Infinity ? { x: left, y: top, w: right - left, h: bottom - top } : { x: 0, y: 0, w: 0, h: 0 };

    return {
        diagnostics,
        hostOf: hosts.get.bind(hosts),
        hosts: visible,
        attachments,
        bounds,
        lineCount: lines.length,
        lineOf,
        pages,
    };
}
