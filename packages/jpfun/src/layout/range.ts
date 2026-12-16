import type { TemporalNodeBase } from "../functions/temporal.js";
import type { Track } from "../lowering/track.js";
import type { LayoutRange, LineOf, LineView } from "./types.js";

/** 范围在本域视图中覆盖的闭区间列，start > end 表示空 */
interface ResolvedRange {
    readonly start: number;
    readonly end: number;
}

const EMPTY: ResolvedRange = Object.freeze({ start: 0, end: -1 });

/**
 * 把轨归入以 root 为根的 Track 树
 *
 * 复合体的私有根轨从它所在的轨分出却不挂进分组，所以沿 Track.parent 上溯总会回到外层的树；回不到这棵树的轨不在本域，返回 undefined
 */
export function liftInto(root: Track): (track: Track) => Track | undefined {
    const tracks = new Set<Track>();
    const collect = (track: Track) => {
        tracks.add(track);
        for (const group of track.groups) {
            for (const member of group.members) collect(member);
        }
    };
    collect(root);
    return track => {
        for (let lane: Track | null = track; lane; lane = lane.parent) {
            if (tracks.has(lane)) return lane;
        }
        return undefined;
    };
}

/** 本域里代表节点的列：折叠成员沿 foldedInto 上溯到本域的主体 */
function columnOf(view: LineView, node: TemporalNodeBase): number {
    for (let current: TemporalNodeBase | undefined = node; current; current = current.foldedInto) {
        const column = view.columnOf(current);
        if (column >= 0) return column;
    }
    return -1;
}

/**
 * 在正文行或子域的视图里解析一次范围查询，省略范围表示整行
 *
 * 对象端点可以逆序或跨行，按本行截取。
 */
export function resolveRange(
    view: LineView,
    lineOf: LineOf,
    range?: LayoutRange,
): ResolvedRange {
    if (!range) return { start: 0, end: view.columns.length - 1 };
    let [from, to] = range;
    let first = lineOf(from), last = lineOf(to);
    if (first > last) {
        [from, to] = [to, from];
        [first, last] = [last, first];
    }
    if (view.index < first || view.index > last) return EMPTY;
    const start = first < view.index ? 0 : columnOf(view, from);
    const end = last > view.index ? view.columns.length - 1 : columnOf(view, to);
    if (start < 0 || end < 0) return EMPTY;
    return { start: Math.min(start, end), end: Math.max(start, end) };
}
