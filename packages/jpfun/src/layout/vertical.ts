import type { Extent, Track, TrackGroup } from "../lowering/track.js";
import { localBounds, placeHost } from "./host.js";
import type { Fragment } from "./measure.js";
import type { LayoutHost, Rect } from "./types.js";

/** 把新的上下界原地并入已有纵向占用范围；尚无占用时新建 */
export function includeExtent(extent: Extent | null | undefined, top: number, bottom: number): Extent {
    if (!extent) return { top, bottom };
    extent.top = Math.min(extent.top, top);
    extent.bottom = Math.max(extent.bottom, bottom);
    return extent;
}

/** 一条视觉行。主体按时间列排，附件在行内或分组排好后测量，共用同一份占用 */
export class Row {
    readonly hosts: LayoutHost[] = [];
    readonly cols: number[] = [];
    readonly lefts: number[] = [];
    spans = false;
    start?: number;
    end = -Infinity;
    top = Infinity;
    bottom = -Infinity;

    readonly local: Fragment[] = [];
    readonly group: Fragment[] = [];
    readonly occupied: Rect[] = [];
    /** 展开显式依赖后，最后一份贯穿本行的谱表所在的位置 */
    through?: number;
    /** 同一横区间复用相对行轴的上下沿，cut 之前的占用已计入 */
    cached?: Extent & { left: number; right: number; cut: number };
    private reach?: { rightmost: Float64Array; leftmost: Float64Array };

    /** 横排定稿后记下各主体的原位，后置平移只影响绘制 */
    index() {
        for (const host of this.hosts) {
            const { box, node } = host;
            const { x, y, h } = localBounds(host);
            const top = y - box.visualAxis;
            includeExtent(this, top, top + h);
            if (!node.T.isZero()) this.start = Math.min(this.start ?? Infinity, box.x);
            this.end = Math.max(this.end, box.x + box.w);
            this.lefts.push(box.x + x);
        }
    }

    /** 按右沿前缀最大、左沿后缀最小二分出可能相交的主体，只在横向查询时建立 */
    reachOf() {
        if (this.reach) return this.reach;
        const { hosts, lefts } = this;
        const rightmost = new Float64Array(hosts.length), leftmost = new Float64Array(hosts.length);
        for (let at = 0, max = -Infinity; at < hosts.length; at++) rightmost[at] = max = Math.max(max, lefts[at] + localBounds(hosts[at]).w);
        for (let at = hosts.length - 1, min = Infinity; at >= 0; at--) leftmost[at] = min = Math.min(min, lefts[at]);
        return this.reach = { rightmost, leftmost };
    }
}

/** 一条谱面行的纵向解 */
export interface VerticalSolution {
    /** 每条音轨的视觉轴，相对于谱面行顶部 */
    axes: Map<Track, number>;
    height: number;
}

/**
 * 沿 Track 树自内向外求出一条谱面行里所有音轨的纵向轴：每条轨先排完成员，再测行框架，再排分组，最后测分组框架。
 * 每组只调一次 measure；居中组落在宿主轴上（宿主的内容与它在时间上错开），外贴组贴到宿主的完整占用之外。
 * 宿主行并入了同时发声的成员、被贯穿，或一方的附件与另一方的内容横向相交时居中不再成立，这个分组也让位到外面
 */
export function solveVerticalAxes(
    rows: ReadonlyMap<Track, Row>,
    rootTrack: Track,
    rowOf: (track: Track) => Track,
    axes: Map<Track, number>,
    measure: (queue: readonly Fragment[], row: Row, extent: Extent | null) => Extent | null,
): VerticalSolution {
    // 成员基线相对宿主基线的偏移；只属于当前这一行
    const offsets = new Map<Track, number>();
    /** 已解的轨在本行的内容，按后序排列：每棵子树是连续的一段 */
    const sides: Row[] = [];

    /** 返回该音轨连同其全部分支的占用；null 表示本行完全没有内容 */
    const solveTrack = (track: Track): Extent | null => {
        const solved = track.groups.map(group => {
            const first = sides.length;
            const members = group.members.map(solveTrack);
            return { group, members, first, end: sides.length };
        });
        const row = rows.get(track);
        let extent: Extent | null = row?.hosts.length ? { top: row.top, bottom: row.bottom } : null;
        if (row?.local.length) extent = measure(row.local, row, extent);
        if (row?.through !== undefined) extent = includeExtent(extent, 0, 0);
        if (solved.length) extent = arrange(solved, row, extent, track.scale);
        if (row?.group.length) {
            project(track, 0, true);
            extent = measure(row.group, row, extent);
        }
        if (row && (row.hosts.length || row.occupied.length)) sides.push(row);
        return extent;
    };

    /** 先合并能居中的分组，等宿主占用完整后再排其余分组 */
    const arrange = (solved: readonly Solved[], own: Row | undefined, extent: Extent | null, scale: number) => {
        const centered = own ? [own] : [];
        const spanned = own?.spans || own?.through !== undefined;
        const yields = (first: number, end: number) => {
            if (spanned) return true;
            for (let at = first; at < end; at++) if (centered.some(side => clash(side, sides[at]))) return true;
            for (let at = first; at < end; at++) centered.push(sides[at]);
            return false;
        };
        const apply = ({ group, members }: Solved, host?: Extent) => {
            group.measure(members, host, scale).forEach((placement, i) => {
                if (!placement) return;
                const { offset, extent: { top, bottom } } = placement;
                offsets.set(group.members[i], offset);
                extent = includeExtent(extent ?? { top: 0, bottom: 0 }, offset + top, offset + bottom);
            });
        };
        const outside: Solved[] = [];
        for (const item of solved) {
            // 整组在本行没有任何内容时不占位，避免共用音轨的分组在空行上浪费高度
            if (item.members.every(member => member === null)) continue;
            if (item.group.outside || yields(item.first, item.end)) outside.push(item);
            else apply(item);
        }
        for (const item of outside) apply(item, extent ?? { top: 0, bottom: 0 });
        return extent;
    };

    // 测跨轨段时按相对轴同步主体；最后将整行归一化，分页之后再放置
    const project = (track: Track, base: number, sync: boolean) => {
        const row = rowOf(track);
        const axis = row === track ? base : axes.get(row) ?? base;
        if (sync && axis !== (axes.get(track) ?? 0)) rows.get(track)?.hosts.forEach(host => placeHost(host, axis));
        axes.set(track, axis);
        for (const group of track.groups) {
            for (const member of group.members) project(member, base + (offsets.get(member) ?? 0), sync);
        }
    };

    const extent = solveTrack(rootTrack);
    if (extent) project(rootTrack, -extent.top, false);
    return { axes, height: extent ? extent.bottom - extent.top : 0 };
}

/** 已解出成员的分组：成员的子树占用，以及子树在后序 sides 里的一段 [first, end) */
interface Solved {
    readonly group: TrackGroup;
    readonly members: readonly (Extent | null)[];
    readonly first: number;
    readonly end: number;
}

/** 一方的附件与另一方的主体或附件横向相交 */
const clash = (a: Row, b: Row) =>
    a.occupied.some(region => hits(b, region.x, region.x + region.w)
        || b.occupied.some(other => crosses(region.x, region.x + region.w, other.x, other.x + other.w)))
    || b.occupied.some(region => hits(a, region.x, region.x + region.w));

/** 两个横向区间相交：重叠超过舍入误差，仅接触边缘不算；初测、重测、主体与附件都按它 */
export const crosses = (left: number, right: number, from: number, to: number) => Math.min(right, to) - Math.max(left, from) > TOUCH;
const TOUCH = 1e-6;

/** 行上有主体的完整占用与横向区间 [left, right] 相交；二分只粗筛，是否相交只按 crosses */
function hits(row: Row, left: number, right: number) {
    const { hosts, lefts } = row;
    if (!hosts.length) return false;
    const { rightmost, leftmost } = row.reachOf();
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
