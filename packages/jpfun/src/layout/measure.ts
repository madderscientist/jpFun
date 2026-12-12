import type { Extent, Track } from "../lowering/track.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringResult } from "../lowering/types.js";
import { TranslatingPainter } from "../render/translate.js";
import { getLayoutBounds, hostSpan, unionLayoutBoxes } from "./host.js";
import type { AttachmentPainter } from "./notation.js";
import { rangeColumns, resolveRange, type QueryLine } from "./range.js";
import { isLayoutAttachment } from "./types.js";
import type {
    AttachmentGeometry,
    AttachmentLayoutContext,
    LayoutAttachment,
    LayoutHost,
    LayoutPoint,
    LayoutPrepareContext,
    LayoutRange,
    Rect,
} from "./types.js";
import { includeExtent, includeTrackExtent } from "./vertical.js";

/** 仅发生越界的行和轨；行号稀疏索引。 */
export type Overhangs = Map<Track, Extent>[];

/** 一个附件测量域，按行号稀疏索引：正文是全部谱面行，子域只占自己所在的那一行 */
export interface AttachmentDomain {
    hostExtents(line: number): Map<Track, Extent> | undefined;
    views: readonly QueryLine[];
    /** 子域的私有轨归入外层可见的轨 */
    lift: (track: Track) => Track;
    /** 本轮记谱法下附件的画法 */
    painterOf: (attachment: LayoutAttachment) => AttachmentPainter;
}

export type BaseAttachmentContext = Omit<AttachmentLayoutContext, "getAttachmentBox" | "getAttachmentOccupancy" | "getRangeExtents" | "getHorizontalExtents" | "getContentBounds">;

export interface AttachmentItem {
    geometry: AttachmentGeometry;
    box?: Rect;
}
export type AttachmentLookup = (attachment: LayoutAttachment, layoutOnly?: boolean) => AttachmentItem | undefined;

/** 一个测量域里的后置平移 */
export interface Displacement {
    /** 域内声明了平移的主体，外层在前 */
    hosts: readonly LayoutHost[];
    /** 域内（含内层子域）有主体或附件平移：首轮只测布局位置的占用，平移后另测绘制几何 */
    layoutOnly: boolean;
}

/** 一块 attachment 的轴局部占用 */
interface ExtentRange extends Extent {
    track: Track;
    left: number;
    right: number;
}

/** 正文与子域的附件上下文只差页面坐标系与视觉轴来源 */
export function attachmentContext(
    context: LayoutPrepareContext,
    { hostExtents, views, lift }: AttachmentDomain,
    frame: Pick<BaseAttachmentContext, "pageOfLine" | "pages">,
    axisOf: (line: number, track: Track) => number,
): BaseAttachmentContext {
    return {
        ...context,
        ...frame,
        lines: views,
        getVisualAxis: (line, track) => axisOf(line, lift(track)),
        getHostExtent: (line, track) => hostExtents(line)?.get(lift(track)),
        getRangeColumns: (line, range, track) => rangeColumns(views[line], range, track, lift),
    };
}

/**
 * 正文与子域共用的纵向流程：放置 → 测占用 → 按需重排 → 后置平移 → 测绘制几何
 *
 * place 按 reserved 写入主体坐标并返回本轮附件上下文。附件越出「主体 ∪ 已预留」时并入 reserved 重排，
 * 直到不再增长；正文有后置平移时，重排后分页不变就不再复测，平移后统一生成绘制几何。
 * 既无平移也无增长时首轮几何就是最终结果。keepLayout 时另留一份最终布局位置下的占用几何，供外层读取。
 */
export function placeAndMeasure(
    domain: AttachmentDomain,
    place: (reserved: Overhangs) => BaseAttachmentContext,
    attachments: readonly LayoutAttachment[],
    lookup: AttachmentLookup,
    { hosts, layoutOnly }: Displacement,
    keepLayout = false,
): { items: AttachmentItem[]; layoutItems?: AttachmentItem[] } {
    const reserved: Overhangs = [];
    let context = place(reserved);
    const measure = (layoutOnly: boolean, reserve?: Overhangs) =>
        measureAttachmentPass(attachments, context, domain, lookup, layoutOnly, reserve);
    let measured = measure(layoutOnly, reserved);
    while (measured.grew) {
        const before = context.pages;
        context = place(reserved);
        const repaginated = before.length !== context.pages.length
            || context.pages.some((page, i) => page.lineEnd !== before[i].lineEnd);
        if (layoutOnly && !keepLayout && !repaginated) break;
        measured = measure(layoutOnly, reserved);
    }
    const layoutItems = keepLayout && layoutOnly ? measured.items : undefined;
    displace(hosts);
    return { items: layoutOnly ? measure(false).items : measured.items, layoutItems };
}

export function translateGeometry(geometry: AttachmentGeometry, dx: number, dy: number): AttachmentGeometry {
    const move = <T extends Rect>(rect: T): T => ({ ...rect, x: rect.x + dx, y: rect.y + dy });
    return {
        regions: geometry.regions.map(move),
        occupancy: geometry.occupancy?.map(move),
        // attachment 的绘制大多用闭包保存几何，只能代理 painter
        paint: painter => geometry.paint(new TranslatingPainter(painter, dx, dy)),
    };
}

export function isDisplaced(target: { placementOffset?: LayoutPoint }) {
    return !!(target.placementOffset?.x || target.placementOffset?.y);
}

/** 按 foldedInto 深度排序，外层先平移：复合体的 onPlaced 带动成员，成员再叠加自己的平移 */
export function collectDisplaced(result: LoweringResult): TemporalNodeBase[] {
    const depths = new Map<TemporalNodeBase, number>();
    for (const nodes of result.astToTemporal.values()) {
        for (const node of nodes) {
            if (!node.visual || !isDisplaced(node)) continue;
            let depth = 0;
            for (let host = node.foldedInto; host; host = host.foldedInto) depth++;
            depths.set(node, depth);
        }
    }
    return [...depths.keys()].sort((left, right) => depths.get(left)! - depths.get(right)!);
}

/** 占用测量完成后施加后置平移；之后不得再放置，否则复合体会把成员同步回布局位置 */
function displace(hosts: readonly LayoutHost[]) {
    for (const host of hosts) {
        host.box.x += host.node.placementOffset!.x;
        host.box.y += host.node.placementOffset!.y;
        host.painter.onPlaced?.(host);
    }
}

/**
 * 按声明顺序测量几何，后注册的附件可以查询此前的区域和占用；只读主体坐标，不改写主体占用
 *
 * layoutOnly 用于有后置平移时的占用测量：主体尚未平移，附件自身的平移也不施加，依赖的子域附件取布局快照。
 * 传入 reserved 时，越出「主体 ∪ 已预留」的占用并入其中，grew 报告是否需要重排
 */
function measureAttachmentPass(
    attachments: readonly LayoutAttachment[],
    baseContext: BaseAttachmentContext,
    { lift, painterOf }: AttachmentDomain,
    lookup: AttachmentLookup,
    layoutOnly: boolean,
    reserved?: Overhangs,
): { items: AttachmentItem[]; grew: boolean } {
    const measured = new Map<LayoutAttachment, AttachmentItem>();
    const occupancy: ExtentRange[][] = [];

    // 同一测量轮坐标不变，子域几何只需平移一次
    function resolveAttachment(dependency: LayoutAttachment) {
        let item = measured.get(dependency);
        if (!item) {
            item = lookup(dependency, layoutOnly);
            if (item) measured.set(dependency, item);
        }
        return item;
    }

    function getExtents(line: number, range?: LayoutRange | { left: number; right: number }): ReadonlyMap<Track, Readonly<Extent>>;
    function getExtents(line: number, range: LayoutRange | undefined, track: Track): Readonly<Extent> | undefined;
    function getExtents(line: number, range?: LayoutRange | { left: number; right: number }, track?: Track): ReadonlyMap<Track, Readonly<Extent>> | Readonly<Extent> | undefined {
        const view = baseContext.lines[line];
        const extents = track === undefined ? new Map<Track, Extent>() : undefined;
        let extent: Extent | undefined;
        const horizontal = range && "left" in range ? range : undefined;
        if (!view || (horizontal && horizontal.left >= horizontal.right)) return extents;
        const include = (owner: Track, top: number, bottom: number) => {
            if (extents) includeTrackExtent(extents, owner, top, bottom);
            else extent = includeExtent(extent, top, bottom);
        };
        // 主体和附件共用范围筛选，仅累加结果的容器随查询模式变化。
        const elementRange = range && !("left" in range) ? range : undefined;
        const { start, end } = resolveRange(view, elementRange);
        const target = track && lift(track);

        const page = baseContext.pageOfLine(line);
        let left = horizontal?.left ?? (elementRange ? Infinity : page.marginLeft);
        let right = horizontal?.right ?? (elementRange ? -Infinity : page.width - page.marginRight);
        for (let column = start; column <= end; column++) {
            for (const host of view.columns[column]) {
                if (target && host.track !== target) continue;
                if (horizontal && (host.box.x + host.box.w <= left || host.box.x >= right)) continue;
                if (elementRange) {
                    if (host.box.x < left) left = host.box.x;
                    if (host.box.x + host.box.w > right) right = host.box.x + host.box.w;
                }
                const { top, height } = hostSpan(host);
                const hostTop = host.box.y + top - baseContext.getVisualAxis(line, host.track);
                include(host.track, hostTop, hostTop + height);
            }
        }

        for (const range of occupancy[line] ?? []) {
            if (target && range.track !== target) continue;
            if (range.right <= left || range.left >= right) continue;
            include(range.track, range.top, range.bottom);
        }
        return extents ?? extent;
    }

    const context: AttachmentLayoutContext = {
        ...baseContext,
        getRangeExtents: getExtents,
        getHorizontalExtents: (line, left, right) => getExtents(line, { left, right }),
        getAttachmentOccupancy(dependency) {
            const geometry = resolveAttachment(dependency)?.geometry;
            return geometry && (geometry.occupancy ?? geometry.regions);
        },
        getAttachmentBox(dependency) {
            const resolved = resolveAttachment(dependency);
            if (!resolved) throw new Error("Layout attachment dependency has not been measured");
            if (!resolved.box) {
                resolved.box = { x: 0, y: 0, w: 0, h: 0 };
                unionLayoutBoxes(resolved.box, resolved.geometry.regions);
            }
            return resolved.box;
        },
        getContentBounds(content) {
            const boxes: Rect[] = [];
            for (const node of content.nodes) {
                const host = node.visual ? baseContext.hostOf(node) : undefined;
                if (host && (host.box.w > 0 || host.box.h > 0)) boxes.push(getLayoutBounds(host, true));
            }
            for (const attachment of content.attachments) {
                if (!isLayoutAttachment(attachment)) continue;
                // 端点越出本域的关系交给外层测量，此时还没有几何；被记谱法丢弃的不在本域
                const resolved = resolveAttachment(attachment);
                if (!resolved && !attachments.includes(attachment)) continue;
                if (!resolved) throw new Error("Layout attachment dependency has not been measured");
                for (const region of resolved.geometry.regions) {
                    if (region.w > 0 || region.h > 0) boxes.push(region);
                }
            }
            const bounds = { x: 0, y: 0, w: 0, h: 0 };
            return unionLayoutBoxes(bounds, boxes) ? bounds : undefined;
        },
    };

    let grew = false;
    const items = attachments.map(attachment => {
        let geometry = painterOf(attachment).createGeometry(context);
        if (!layoutOnly && isDisplaced(attachment)) {
            geometry = translateGeometry(geometry, attachment.placementOffset!.x, attachment.placementOffset!.y);
        }
        const item: AttachmentItem = { geometry };
        measured.set(attachment, item);
        // 当前项立即登记，保证后注册的 attachment 能看到并避让它
        for (const region of geometry.occupancy ?? geometry.regions) {
            if (region.line === void 0) continue;
            const track = lift(region.track);
            const top = region.y - baseContext.getVisualAxis(region.line, track);
            const bottom = top + region.h;
            if (reserved) {
                const host = baseContext.getHostExtent(region.line, track);
                const previous = reserved[region.line]?.get(track);
                if (top < Math.min(host?.top ?? Infinity, previous?.top ?? Infinity) - 1e-6 ||
                    bottom > Math.max(host?.bottom ?? -Infinity, previous?.bottom ?? -Infinity) + 1e-6) {
                    includeTrackExtent(reserved[region.line] ??= new Map(), track, top, bottom);
                    grew = true;
                }
            }
            (occupancy[region.line] ??= []).push({
                track,
                left: region.x,
                right: region.x + region.w,
                top,
                bottom,
            });
        }
        return item;
    });
    return { items, grew };
}
