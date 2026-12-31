import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringAttachment, LoweringContent } from "../lowering/types.js";
import type { AttachmentPainter } from "./notation.js";
import {
    isLayoutAttachment,
    type AttachmentLayoutContext,
    type AttachmentRead,
    type Extent,
    type HostPainter,
    type LayoutAttachment,
    type LayoutContext,
    type LayoutHost,
    type LayoutPoint,
    type LayoutPrepareContext,
    type Rect,
    type Scratch,
} from "./types.js";

/** 每轮排版一份；需要按公共节点共享数据的画法可在自己的键下再建一份 */
export function createScratch(): Scratch {
    const values = new Map<object, unknown>();
    return <T>(owner: object, init: () => T) => {
        if (!values.has(owner)) values.set(owner, init());
        return values.get(owner) as T;
    };
}

/** 四边的量，正值向外 */
export type Sides = Record<"left" | "right" | "top" | "bottom", number>;

/**
 * 主体准备时记录可见上沿、预留的四边距离和附件报出的墨迹。完整范围和内容框定稿后，
 * 复合体在合成前还需要成员含内框的可见上沿，合成后草稿即丢弃。
 */
interface Draft {
    contentTop?: number;
    reach?: Sides;
    ink?: Map<object, Readonly<Rect>>;
}
const DRAFT = Symbol("layout.draft");
/** 准备完成时冻结的完整范围与内容框（没有草稿时是同一个），之后不再变化；完整范围在准备期间为 null */
const BOUNDS = Symbol("layout.bounds");
const CONTENT = Symbol("layout.content");
type ExtendedHost = LayoutHost & { [DRAFT]?: Draft; [BOUNDS]?: Rect | null; [CONTENT]?: Rect };
/** 以主体为端点、在它准备时预留空间的附件与本轮画法 */
interface Relation {
    readonly attachment: LayoutAttachment;
    readonly painter: AttachmentPainter;
}
const NO_RELATIONS: readonly Relation[] = Object.freeze([]);

/** lowering 声明的微调，见 adjustLayout */
const ADJUSTMENT = Symbol("layout.adjustment");
type Adjusted = { [ADJUSTMENT]?: Sides & LayoutPoint };

/**
 * 在 lowering 中为节点或附件声明微调，多次声明累加。四边（只对可见节点）在装饰排列之后、附件预留之前增减排版尺寸：
 * 邻居随之让开、框随之包住，内缩不越过锚点与视觉轴，墨迹不动。x/y 在定位之后只平移绘制几何，不推开邻居；附件随读到的节点移动（见 motion.ts），
 * 读到别的附件时看到它相对自己的平移，因此平移一个附件时，它读到的附件至少也要声明同样的平移（@adjust 的作用域里没有可见对象时平移其中全部附件）
 */
export function adjustLayout(target: TemporalNodeBase | LayoutAttachment, delta: Partial<Sides & LayoutPoint>) {
    const adjustment = (target as Adjusted)[ADJUSTMENT] ??= { left: 0, right: 0, top: 0, bottom: 0, x: 0, y: 0 };
    adjustment.left += delta.left ?? 0;
    adjustment.right += delta.right ?? 0;
    adjustment.top += delta.top ?? 0;
    adjustment.bottom += delta.bottom ?? 0;
    adjustment.x += delta.x ?? 0;
    adjustment.y += delta.y ?? 0;
}

const STILL: Readonly<LayoutPoint> = Object.freeze({ x: 0, y: 0 });

/** 声明的平移之和 */
export function offsetOf(target: TemporalNodeBase | LayoutAttachment): Readonly<LayoutPoint> {
    return (target as Adjusted)[ADJUSTMENT] ?? STILL;
}

/** 内容边界不含纯留白，完整占用含纯留白；两者都计入尺寸增减。每次返回新矩形 */
export function getLayoutBounds(host: LayoutHost, contentOnly = false): Rect {
    const { box } = host;
    const { x, y, w, h } = localBounds(host, contentOnly);
    return { x: box.x + x, y: box.y + y, w, h };
}

/**
 * 预留纯留白：排版范围至少伸到距锚点（左右）与视觉轴（上下）这么远，多次预留取最远；
 * 只推开邻居，不进入内容边界。例如连音线在端点上方留出弧高，框为单个主体留出内边距
 */
export function reserveHost(host: LayoutHost, reach: Partial<Sides>) {
    const extended = host as ExtendedHost;
    if (extended[BOUNDS] !== null) throw new Error("Layout space must be reserved while the host is being prepared");
    const draft = draftOf(host);
    const reserved = draft.reach ??= { left: -Infinity, right: -Infinity, top: -Infinity, bottom: -Infinity };
    const { top } = reach;
    reserved.left = Math.max(reserved.left, reach.left ?? -Infinity);
    reserved.right = Math.max(reserved.right, reach.right ?? -Infinity);
    reserved.top = Math.max(reserved.top, top ?? -Infinity);
    reserved.bottom = Math.max(reserved.bottom, reach.bottom ?? -Infinity);
    // 主体内容已经定下，另记这一次 reserve 伸到的上沿。
    if (extended[CONTENT] && top !== undefined) draft.contentTop = Math.min(draft.contentTop ?? Infinity, host.box.visualAxis - top);
}

const draftOf = (host: ExtendedHost): Draft => host[DRAFT] ??= {};

/**
 * 预留期间作用域内容在这个主体上的墨迹：主体的内容边界（不含纯留白）与作用域里（scope 是作用域内的附件）先预留、本轮会画的关系报出的墨迹
 * （见 LayoutAttachment.reserve），与绘制时的 getContentBounds 逐项对应，什么也没有时同样为 undefined。每次返回新矩形
 */
export function getEnclosingBounds(host: LayoutHost, scope: ReadonlySet<object>): Rect | undefined {
    const boxes = [getLayoutBounds(host, true)];
    const inks = (host as ExtendedHost)[DRAFT]?.ink;
    if (inks) for (const [attachment, ink] of inks) {
        if (scope.has(attachment)) boxes.push({ ...ink, x: host.box.x + ink.x, y: host.box.y + ink.y });
    }
    return enclose(boxes);
}

/** 非空盒子的并集，没有时为 undefined */
function enclose(boxes: readonly Rect[]): Rect | undefined {
    const bounds = { x: 0, y: 0, w: 0, h: 0 };
    return unionLayoutBoxes(bounds, boxes.filter(box => box.w > 0 || box.h > 0)) ? bounds : undefined;
}

/**
 * 排版范围相对墨迹盒左上角的矩形，只读：准备完成后是冻结的结果
 * 内容框是墨迹与可见装饰按尺寸增减外扩，内缩不越过锚点与视觉轴；完整范围再伸到预留的距离
 */
export function localBounds(host: ExtendedHost, contentOnly = false): Readonly<Rect> {
    return (contentOnly ? host[CONTENT] : host[BOUNDS]) ?? measureBounds(host, contentOnly);
}

function measureBounds(host: ExtendedHost, contentOnly: boolean, resize?: Sides): Rect {
    const { w, h, anchor, visualAxis } = host.box;
    const reach = contentOnly ? undefined : host[DRAFT]?.reach;
    const top = host[DRAFT]?.contentTop ?? 0;
    const body = host[CONTENT] ?? { x: 0, y: top, w, h: h - top };
    if (!reach && !resize) return body;
    const left = distance(anchor - body.x, resize?.left, reach?.left);
    const right = distance(body.x + body.w - anchor, resize?.right, reach?.right);
    const above = distance(visualAxis - body.y, resize?.top, reach?.top);
    const below = distance(body.y + body.h - visualAxis, resize?.bottom, reach?.bottom);
    return { x: anchor - left, y: visualAxis - above, w: left + right, h: above + below };
}

/** 内缩以参考点为限，已经越过参考点的边不再内缩。 */
function distance(side: number, delta = 0, reach = -Infinity) {
    return Math.max(side + delta, Math.min(side, 0), reach);
}

/**
 * 把多个已经定位的盒子合并到 target
 */
export function unionLayoutBoxes(target: Rect, boxes: Iterable<Rect>): boolean {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (const box of boxes) {
        left = Math.min(left, box.x);
        top = Math.min(top, box.y);
        right = Math.max(right, box.x + box.w);
        bottom = Math.max(bottom, box.y + box.h);
    }

    if (!Number.isFinite(left)) {
        target.x = target.y = target.w = target.h = 0;
        return false;
    }

    target.x = left;
    target.y = top;
    target.w = right - left;
    target.h = bottom - top;
    return true;
}

/** 默认按端点定位的关系交给包住它的外层容器；自定义读集要到排版时才确定 */
export function relationEndpoints(attachment: LoweringAttachment) {
    if (!isLayoutAttachment(attachment) || attachment.reads) return;
    const { endPoints } = attachment;
    // 函数可以先登记附件，再从 loweringEnter 返回端点供引擎分轨、编号
    if (endPoints && endPoints.length > 1 && endPoints.every(node => node.order !== undefined)) return endPoints;
}

/** getContentBounds 读到的一切：作用域里的可见主体与附件，供包住内容的附件作为 reads */
export const contentReads = ({ nodes, attachments }: LoweringContent): AttachmentRead[] =>
    [...nodes.filter(node => node.visual), ...attachments.filter(isLayoutAttachment)];

/**
 * 作用域内容在谱面行 line 上的实际几何并集，什么也没有时为 undefined：可见主体的内容边界（不含纯留白）与作用域内附件在这一行的区域；
 * 读取附件须在 reads 中声明（见 contentReads）
 */
export function getContentBounds(context: AttachmentLayoutContext, content: LoweringContent): Rect | undefined {
    const { line } = context;
    const boxes: Rect[] = [];
    for (const node of content.nodes) {
        if (node.visual && context.lineOf(node) === line) boxes.push(getLayoutBounds(context.hostOf(node), true));
    }
    for (const attachment of content.attachments) {
        // 不画或不在这一行的关系没有区域；会画却越出本域的，框随它交给外层测量（它在 reads 里）
        if (isLayoutAttachment(attachment)) boxes.push(...context.geometryOf(attachment)?.regions ?? []);
    }
    return enclose(boxes);
}

/** 记谱法不给主体的节点（见 Notation.host）也有主体供查询：零尺寸的点，不经准备，因此不画、不装饰、不增减也不为关系预留 */
export const ABSENT: HostPainter = Object.freeze<HostPainter>({ prepareLayout() {} });

/** 本轮主体的初值：几何全部归零，修饰取自节点 */
export function createHost(node: TemporalNodeBase, painter: HostPainter): LayoutHost {
    const host: ExtendedHost = {
        node,
        painter,
        addon: node.addon,
        box: { x: 0, y: 0, w: 0, h: 0, anchor: 0, visualAxis: 0 },
        // 六个键齐全，各种主体的弹簧参数形状一致；画法就地改写各键
        springConfig: { alpha_L: undefined, alpha_R: undefined, mu_L: undefined, mu_R: undefined, beta_L: undefined, beta_R: undefined },
        ports: {},
        decorations: [],
        members: undefined,
        data: undefined,
        [DRAFT]: undefined,
        [BOUNDS]: undefined,
        [CONTENT]: undefined,
    };
    return host;
}

/**
 * 准备主体，见 LayoutPrepareContext.prepareHost；relations 是以它为端点的附件，按登记顺序，inColumn 表示主体占列（见 LayoutAttachment.reserve）。
 * 只有画法的 prepareLayout 拿到 context，装饰与预留拿只读的 query
 */
export function prepareLayoutHost(host: ExtendedHost, context: LayoutPrepareContext, query: LayoutContext, relations: readonly Relation[] = NO_RELATIONS, inColumn = false): number {
    if (host[BOUNDS] !== undefined) throw new Error("Layout host is prepared twice");
    const { painter, decorations } = host;
    if (painter === ABSENT) {
        settleBox(host);
        return 0;
    }
    host[BOUNDS] = null;
    painter.prepareLayout(host, context); // 计算大小等 layout 需要的参数

    // 画法可能已把修饰转交给成员，因此在 prepareLayout 之后读取
    const { addon } = host;
    if (addon) {
        for (const key in addon) {
            const decoration = context.decorationHandlers.get(key)?.(host, addon[key as `@${string}`], query);
            if (decoration) decorations.push(decoration);
        }
    }

    arrangeDecorations(host);
    const content = host[CONTENT] = measureBounds(host, true, (host.node as Adjusted)[ADJUSTMENT]);
    // 只统计报出墨迹的附件自己的纵向预留。合成时要容下内框，侧边滑音的尖端不能借用连音线的留白。
    let inkTop = content.y, reservedTop = content.y;
    for (const { attachment, painter } of relations) {
        if (host[DRAFT]) host[DRAFT].contentTop = content.y;
        const ink = painter.reserve!(host, query, inColumn);
        if (!ink || !painter.createGeometry) continue;
        const draft = draftOf(host);
        (draft.ink ??= new Map()).set(attachment, ink);
        inkTop = Math.min(inkTop, ink.y);
        reservedTop = Math.min(reservedTop, draft.contentTop ?? content.y);
    }
    const full = host[BOUNDS] = host[DRAFT]?.reach ? measureBounds(host, false) : content;
    const top = Math.max(inkTop, reservedTop);
    host[DRAFT] = !inColumn && top < content.y ? { contentTop: top } : undefined;
    settleMembers(host);
    host.box.x = -full.x;
    return full.w;
}

/** 主体的几何是否已定：它自己准备完，或摆放它的复合体准备完 */
export function isSettled(host: ExtendedHost): boolean {
    return host[BOUNDS] != null;
}

/** 冻结直接定尺寸的盒子。子域另有已排好的纵向内容范围，完整块高还包含端点预留。 */
export function settleBox(host: ExtendedHost, content?: Readonly<Extent>) {
    const full = host[BOUNDS] = measureBounds(host, false);
    host[CONTENT] = content ? { ...full, y: content.top, h: content.bottom - content.top } : full;
}

/** 复合体直接摆放的成员（如五线谱和弦里的符头）随它定下，已定下的成员保留自己的内容范围 */
function settleMembers({ members }: LayoutHost) {
    if (members) for (const { host } of members) {
        const member = host as ExtendedHost;
        member[DRAFT] = undefined;
        if (member[BOUNDS] !== undefined) continue;
        settleBox(host);
        settleMembers(host);
    }
}

/** 复合体以成员 inner 为代表：弹簧原样上提，端口平移 offset 到 outer 的盒坐标（整份浅拷，保留端口上的其他字段） */
export function liftHost(outer: LayoutHost, inner: LayoutHost, { x, y }: LayoutPoint) {
    outer.springConfig = { ...inner.springConfig };
    for (const name in inner.ports) {
        const port = inner.ports[name];
        outer.ports[name] = { ...port, x: x + port.x, y: y + port.y };
    }
}

/** 以首成员为代表的复合体。排布已用足成员的留白，顶端仍空着的部分继续算留白 */
export function composeHost(outer: LayoutHost, members: NonNullable<LayoutHost["members"]>) {
    outer.members = members;
    liftHost(outer, members[0].host, members[0]);
    let top = Infinity;
    for (const { host, y } of members) {
        const edge = (host as ExtendedHost)[DRAFT]?.contentTop ?? localBounds(host, true).y;
        top = Math.min(top, y + edge);
    }
    if (top > 0) {
        draftOf(outer).contentTop = top;
        reserveHost(outer, { top: outer.box.visualAxis });
    }
}

/** 把主体的视觉轴放到纵坐标 axis 上，成员随之同步 */
export function placeHost(host: LayoutHost, axis: number) {
    host.box.y = axis - host.box.visualAxis;
    placeMembers(host);
}

/** 按复合体记下的相对位置同步成员的坐标，成员的成员随之同步；引擎每次移动主体之后调用 */
export function placeMembers({ box, members }: LayoutHost) {
    if (!members) return;
    for (const { host, x, y } of members) {
        host.box.x = box.x + x;
        host.box.y = box.y + y;
        placeMembers(host);
    }
}

/**
 * 可见装饰上下分别由内向外排列：下方的并入墨迹盒高度，上方的上沿记为内容框顶，主体绘制坐标不变
 */
function arrangeDecorations(host: LayoutHost) {
    if (host.decorations.length === 0) return;
    let contentTop = 0;
    let contentBottom = -Infinity;
    for (const side of ["above", "below"] as const) {
        const above = side === "above";
        const decorations = host.decorations.length === 1 ? host.decorations : host.decorations.filter(item => item[side]);
        if (decorations.length > 1) decorations.sort((left, right) => left[side]!.order - right[side]!.order);
        // 下方可覆盖起点，避免把字体盒的留白当成可见正文；两侧仍独立排列
        let cursor = above ? 0 : (host.ports["decoration.below"]?.y ?? host.box.h);
        // 游标沿上一个装饰推进，负间隔可以让下一个缩回去；下沿取所有已放置装饰的最低处，下方没有装饰时是正文
        let sideBottom = -Infinity;
        for (const decoration of decorations) {
            const item = decoration[side];
            if (!item) continue;
            const height = Math.max(0, item.height ?? 0);
            const y = above ? cursor - (item.gap ?? 0) - height : cursor + (item.gap ?? 0);
            item.place?.(y);
            cursor = above ? y : y + height;
            contentTop = Math.min(contentTop, y);
            sideBottom = Math.max(sideBottom, y + height);
        }
        contentBottom = Math.max(contentBottom, !above && sideBottom === -Infinity ? host.box.h : sideBottom);
    }
    host.box.h = contentBottom;
    if (contentTop !== 0) draftOf(host).contentTop = contentTop;
}