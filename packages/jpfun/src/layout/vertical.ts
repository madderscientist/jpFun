import type { Extent, Track, TrackGroup, TrackPlacement } from "../lowering/track.js";
import { localBounds } from "./host.js";
import type { LayoutHost, Rect, Scratch } from "./types.js";

/** 把新的上下界原地并入已有纵向占用范围；尚无占用时新建 */
export function includeExtent(extent: Extent | null | undefined, top: number, bottom: number): Extent {
    if (!extent) return { top, bottom };
    extent.top = Math.min(extent.top, top);
    extent.bottom = Math.max(extent.bottom, bottom);
    return extent;
}

/**
 * 一行上的主体及其占用：相对行轴的整体纵向范围，以及按列排列的各主体、所在列与完整占用的左沿（全局坐标，取自横排之后、后置平移之前；
 * 宽高与相对行轴的纵向范围由 localBounds 读取，它们不随平移变化）；横向查询的二分索引由 reachOf 在首次查询时建立。
 * spans 表示行上并入了与宿主同时发声的成员，内容贯穿整行。
 * start 是首个占时值主体的墨迹左沿（只有声部名等前缀时为 undefined），end 是墨迹的最大右沿：行结构（AttachmentLayoutContext.lineSpan）取它们
 */
export interface RowHosts extends Extent {
    spans?: true;
    start?: number;
    end: number;
    readonly hosts: LayoutHost[];
    readonly cols: number[];
    readonly lefts: number[];
    reach: { readonly rightmost: Float64Array; readonly leftmost: Float64Array } | undefined;
}

/** 行上主体右沿的前缀最大与左沿的后缀最小：横向查询据此二分出与区间相交的主体；只在有横向查询的行上建立一次 */
export function reachOf(row: RowHosts) {
    if (row.reach) return row.reach;
    const { hosts, lefts } = row;
    const rightmost = new Float64Array(hosts.length), leftmost = new Float64Array(hosts.length);
    for (let at = 0, max = -Infinity; at < hosts.length; at++) rightmost[at] = max = Math.max(max, lefts[at] + localBounds(hosts[at]).w);
    for (let at = hosts.length - 1, min = Infinity; at >= 0; at--) leftmost[at] = min = Math.min(min, lefts[at]);
    return row.reach = { rightmost, leftmost };
}

/** 一条谱面行上各行的主体占用，以行首轨为键（见 Notation.sameRow）；正文行与子域共用，横排之后不再变 */
export function indexHosts(columns: readonly (readonly LayoutHost[])[], rowOf: (track: Track) => Track) {
    const rows = new Map<Track, RowHosts>();
    /** 各轨所在的行，每条轨只归一次 */
    const rowOfTrack = new Map<Track, RowHosts>();
    for (let at = 0; at < columns.length; at++) for (const host of columns[at]) {
        const { box, node } = host;
        const { x, y, h } = localBounds(host);
        const left = box.x + x, top = y - box.visualAxis;
        let row = rowOfTrack.get(node.track);
        if (!row) {
            const key = rowOf(node.track);
            row = rows.get(key);
            if (!row) rows.set(key, row = {
                top, bottom: top + h, spans: undefined, start: undefined, end: -Infinity,
                hosts: [], cols: [], lefts: [], reach: undefined,
            });
            if (key !== node.track) row.spans = true;
            rowOfTrack.set(node.track, row);
        }
        includeExtent(row, top, top + h);
        if (!node.T.isZero() && (row.start === undefined || box.x < row.start)) row.start = box.x;
        row.end = Math.max(row.end, box.x + box.w);
        row.hosts.push(host);
        row.cols.push(at);
        row.lefts.push(left);
    }
    return rows;
}

/**
 * 一条谱面行上的附件框架，纵向求解沿 Track 后序逐轨测量它们；占用都相对键轨的视觉轴
 *
 * row 在轨的分组排列之前测本行的附件：它们撑开轨所在的行，分组随之排到外面；through 表示有附件贯穿这一行。
 * tree 在分组排好之后测跨分组的附件，axes 给出子树各轨相对它的轴：它们只扩大整体外沿，内部不动；之后 regions 含两者的占用，
 * 居中分组是否让位（见 solveVerticalAxes）读它们的横向区间
 */
export interface LineFrames {
    row(track: Track): { readonly extent?: Extent; readonly regions: readonly Rect[]; readonly through: boolean } | undefined;
    tree(track: Track, axes: () => ReadonlyMap<Track, number>): Extent | undefined;
}

/** 一条谱面行的纵向解 */
export interface VerticalSolution {
    /** 每条音轨的视觉轴，相对于谱面行顶部 */
    axes: Map<Track, number>;
    height: number;
}

/**
 * 沿 Track 树自内向外求出一条谱面行里所有音轨的纵向轴，附件框架也在这次后序里测量
 *
 * 引擎只做三件通用的事：递归求出每个成员的子树高度、调用该分组自己声明的 measure、
 * 再用完整宿主占用调可选的 place 定位整组。上方叠放还是局部居中完全由函数决定，
 * 因此这里不需要认识 stack、voices 或任何将来新增的排版函数。
 * 每条轨先排完成员，再测本行的附件，再排分组，最后测跨分组的附件：内部总是先于外部确定，附件推不动它读到的行。
 * rows 以行首轨为键：并入宿主行的成员没有自己的占用，主体落在行轴上，
 * 它的分组仍以分组给它排出的位置为基线，与没有并入时一样
 *
 * 居中分组落在宿主轴上，是因为宿主自己的内容与它在时间上错开，同一宿主上的几个居中分组彼此也是这样。
 * 宿主行并入了同时发声的成员（RowHosts.spans）、有附件贯穿宿主行，或一方的附件与另一方的主体或附件横向相交
 * （如越过分组的连音线、从分组延伸到行尾的连音线；只比横向，因为纵向此时还没定；主体之间本就错开，不比）时这不再成立：
 * 宿主行与先前留在宿主轴上的分组为一方，分组连同它的子树为另一方，按声明顺序逐个判断。
 * 让位的分组的 measure 改为收到宿主的完整占用，把成员排在它之外，宿主留在原位：间距仍由分组决定
 */
export function solveVerticalAxes(
    rows: ReadonlyMap<Track, RowHosts>,
    rootTrack: Track,
    scratch: Scratch,
    rowOf: (track: Track) => Track,
    frames?: LineFrames,
): VerticalSolution {
    // 成员基线相对宿主基线的偏移；只属于当前这一行
    const offsets = new Map<Track, number>();
    /** 已解的轨在本行的内容，按后序排列：每棵子树是连续的一段 */
    const sides: Side[] = [];

    /** 返回该音轨连同其全部分支的占用；null 表示本行完全没有内容 */
    const solveTrack = (track: Track): Extent | null => {
        const solved = track.groups.map(group => {
            const first = sides.length;
            const members = group.members.map(solveTrack);
            return { group, members, first, end: sides.length };
        });
        const row = rows.get(track);
        const frame = frames?.row(track);
        // 下面会原地并入分支占用，所以必须复制：rows 在整个纵向布局中不变
        let extent: Extent | null = row ? { top: row.top, bottom: row.bottom } : null;
        if (frame?.extent) extent = includeExtent(extent, frame.extent.top, frame.extent.bottom);
        // 被贯穿的行在场（与附件按行查询的在场规则一致），轴总在它的范围里
        if (frame?.through) extent = includeExtent(extent, 0, 0);

        const own: Side = { row, regions: frame?.regions ?? [] };
        if (solved.length) extent = arrange(solved, own, !!(row?.spans || frame?.through), extent);
        const outer = frames?.tree(track, () => project(track, 0, new Map()));
        // 本轨的占用此时含分组框架的，祖先判断让位时与子树一起读
        if (row || own.regions.length) sides.push(own);
        return outer ? includeExtent(extent, outer.top, outer.bottom) : extent;
    };

    /** 把一条轨上各分组排到宿主的占用 extent 里并返回合并后的占用；spanned 表示宿主行贯穿整行，居中分组都让位 */
    const arrange = (solved: readonly Solved[], own: Side, spanned: boolean, extent: Extent | null) => {
        // 留在宿主轴上的一方：宿主行与已接纳的居中分组；与它们横向相交的分组等宿主占用完整后才 measure
        const centered = [own];
        const yields = (first: number, end: number) => {
            if (spanned) return true;
            for (let at = first; at < end; at++) if (centered.some(side => clash(side, sides[at]))) return true;
            for (let at = first; at < end; at++) centered.push(sides[at]);
            return false;
        };
        /** 整组并入宿主的占用，成员记下相对宿主基线的偏移；place 由完整的宿主占用给出整组的偏移，整组不占位时跳过 */
        const apply = (group: TrackGroup, placements: readonly (TrackPlacement | null)[]) => {
            let span: Extent | null = null;
            for (const placement of placements) {
                if (placement) span = includeExtent(span, placement.offset + placement.extent.top, placement.offset + placement.extent.bottom);
            }
            if (!span) return;
            const offset = group.place?.(extent ?? { top: 0, bottom: 0 }, span, scratch) ?? 0;
            placements.forEach((placement, i) => placement && offsets.set(group.members[i], offset + placement.offset));
            extent = includeExtent(extent ?? { top: 0, bottom: 0 }, offset + span.top, offset + span.bottom);
        };

        // 先完成不依赖宿主的局部布局，依赖宿主的分组（外贴的与让位的）再按声明顺序贴到完整占用之外
        const later: { group: TrackGroup; members: readonly (Extent | null)[]; placements?: readonly (TrackPlacement | null)[] }[] = [];
        for (const { group, members, first, end } of solved) {
            // 整组在本行没有任何内容时不占位，避免共用音轨的分组在空行上浪费高度
            if (members.every(member => member === null)) continue;
            if (group.place) later.push({ group, members, placements: group.measure(members, scratch) });
            else if (yields(first, end)) later.push({ group, members });
            else apply(group, group.measure(members, scratch));
        }
        for (const { group, members, placements } of later) {
            apply(group, placements ?? group.measure(members, scratch, extent ?? { top: 0, bottom: 0 }));
        }
        return extent;
    };

    // 偏移沿树传播成相对 base 的视觉轴；每条轨在每行都有轴：本行没有排出位置的轨落在父轨的轴上，并入的成员在行轴上
    const project = (track: Track, base: number, axes: Map<Track, number>) => {
        const row = rowOf(track);
        axes.set(track, row === track || !axes.has(row) ? base : axes.get(row)!);
        for (const group of track.groups) {
            for (const member of group.members) project(member, base + (offsets.get(member) ?? 0), axes);
        }
        return axes;
    };

    const totalExtent = solveTrack(rootTrack);
    if (!totalExtent) return { axes: new Map(), height: 0 };
    // 行顶归一化到 0
    return { axes: project(rootTrack, -totalExtent.top, new Map()), height: totalExtent.bottom - totalExtent.top };
}

/** 已解出成员的分组：成员的子树占用，以及子树在后序 sides 里的一段 [first, end) */
interface Solved {
    readonly group: TrackGroup;
    readonly members: readonly (Extent | null)[];
    readonly first: number;
    readonly end: number;
}

/** 一条轨在本行的横向内容：主体按行索引，附件是已测的占用 */
interface Side {
    readonly row?: RowHosts;
    readonly regions: readonly Rect[];
}

/** 一方的附件与另一方的主体或附件横向相交 */
const clash = (a: Side, b: Side) =>
    a.regions.some(region => b.row && hits(b.row, region.x, region.x + region.w)
        || b.regions.some(other => crosses(region.x, region.x + region.w, other.x, other.x + other.w)))
    || !!a.row && b.regions.some(region => hits(a.row!, region.x, region.x + region.w));

/** 两个横向区间相交：重叠超过舍入误差，仅接触边缘不算；初测、重测、主体与附件都按它 */
export const crosses = (left: number, right: number, from: number, to: number) => Math.min(right, to) - Math.max(left, from) > TOUCH;
const TOUCH = 1e-6;

/** 行上有主体的完整占用与横向区间 [left, right] 相交；二分只粗筛，是否相交只按 crosses */
function hits(row: RowHosts, left: number, right: number) {
    const { hosts, lefts } = row;
    const { rightmost, leftmost } = reachOf(row);
    const end = bound(leftmost, right, false);
    for (let at = bound(rightmost, left, true); at < end; at++) {
        if (crosses(lefts[at], lefts[at] + localBounds(hosts[at]).w, left, right)) return true;
    }
    return false;
}

/** 非降序数组里第一个不小于 value（above 时大于 value）的下标，都不满足时为长度 */
export function bound(values: ArrayLike<number>, value: number, above: boolean) {
    let low = 0;
    let high = values.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (above ? values[middle] > value : values[middle] >= value) high = middle;
        else low = middle + 1;
    }
    return low;
}
