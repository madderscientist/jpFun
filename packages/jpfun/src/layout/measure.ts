import { Track, type Extent } from "../lowering/track.js";
import type { LoweringAttachment } from "../lowering/types.js";
import { TemporalNodeBase } from "../functions/temporal.js";
import { prepareHorizontal, type HorizontalWindow } from "./horizontal.js";
import { localBounds, offsetOf, placeHost, prepareLayoutHost } from "./host.js";
import { completeSpringConfig } from "./model.js";
import { accept, bend, delivered, displace, displacementOf, draw, translateGeometry, type Motion } from "./motion.js";
import type { AttachmentPainter, BoundNotation } from "./notation.js";
import type { PageConfig } from "./page.js";
import { liftInto, resolveRange } from "./range.js";
import { isLayoutAttachment } from "./types.js";
import type {
    AttachmentGeometry,
    AttachmentLayoutContext,
    AttachmentRead,
    LayoutAttachment,
    LayoutContext,
    LayoutHost,
    LayoutPoint,
    LayoutPrepareContext,
    LayoutRange,
    LineView,
    PlacedAttachment,
} from "./types.js";
import { bound, crosses, includeExtent, Row, solveVerticalAxes, type VerticalSolution } from "./vertical.js";

/** 一个附件测量域：正文是全部谱面行，子域只有复合体所在的那一行 */
interface AttachmentDomain {
    lines: readonly LineView[];
    /** 本域各行共用的横向登记窗口 */
    window: HorizontalWindow;
    /** 本域 Track 树的根 */
    root: Track;
    pageOfLine(line: number): Readonly<PageConfig>;
    /** 子域的块，它的节点就是复合体：块内坐标以块的左上角为原点，块作为复合体的成员随它放置与平移 */
    block?: LayoutHost;
}

/** 测量中的域；位移以域为参照：子域不含复合体及其外层的平移，它们随块施加 */
interface Domain {
    readonly owner?: TemporalNodeBase;
    /** 坐标原点：子域是块的左上角，正文是 0 与各行行顶 */
    left(): number;
    axisOf(line: number, track: Track): number;
    /** 测一段；重测时 shift 是锚的代表位移 */
    measure(fragment: Fragment, shift?: LayoutPoint): AttachmentGeometry;
}

/** 本轮的画法。横向准备跟随端点，几何归读到的一切都在其中的最内层域 */
interface Binding {
    readonly attachment: LayoutAttachment;
    readonly painter: AttachmentPainter;
    readonly index: number;
    constrained: boolean;
    plan?: { domain: Domain; fragments: Map<number, Fragment> };
}

const ROW = 0, TREE = 1, LINE = 2;
type Tier = typeof ROW | typeof TREE | typeof LINE;

/** 附件在一行上的一段。order 为实际测量次序，重测只读此前的布局占用 */
export interface Fragment {
    readonly binding: Binding;
    readonly line: number;
    track: Track;
    tier: Tier;
    containers?: Track[];
    order: number;
    cut: number;
    geometry?: AttachmentGeometry;
    motion?: Motion;
}

const NONE: readonly never[] = Object.freeze([]);

/**
 * 附件按登记顺序处理。先满足显式读取的依赖，每一行只等这一段真正需要的相对坐标。
 * 定尺寸后立即登记占用。分页、平移之后按同一顺序完成绘制几何（见 motion.ts）。
 */
export function createMeasurement(query: LayoutContext, notation: BoundNotation, displaced: readonly LayoutHost[], horizontalOnly: boolean) {
    const { lineOf } = query;
    const rowOf = notation.rowOf ?? ((track: Track) => track);
    const bindings = new Map<LayoutAttachment, Binding>();
    /** 以节点为端点、在它准备时预留空间的附件 */
    const reserves = new Map<TemporalNodeBase, Binding[]>();
    /** 首端点所在的各层复合体上的附件，子域从中认领端点都在块内的 */
    const folded = new Map<TemporalNodeBase, Binding[]>();
    const add = (index: Map<TemporalNodeBase, Binding[]>, node: TemporalNodeBase, binding: Binding) => {
        const list = index.get(node);
        // 同一附件的端点连续登记，重复的端点只预留一次
        if (!list) index.set(node, [binding]);
        else if (list[list.length - 1] !== binding) list.push(binding);
    };
    notation.eachAttachment((attachment, painter) => {
        // 登记的先后就是同框的测量顺序与输出顺序，同一个附件登记两次没有确定的含义
        if (bindings.has(attachment)) throw new Error("Layout attachment is registered twice");
        const binding: Binding = { attachment, index: bindings.size, painter, constrained: false };
        bindings.set(attachment, binding);
        const ends = attachment.endPoints ?? NONE;
        if (painter.reserve) for (const node of ends) add(reserves, node, binding);
        for (let owner = ends[0]?.foldedInto; owner; owner = owner.foldedInto) add(folded, owner, binding);
    });
    /** 定尺寸的完成顺序；绘制照此进行，读到的附件因此已有最终几何 */
    const sequence: Fragment[] = [];
    /** 附件本轮画在谱面行 line 上时的画法：画法生成几何，已认领几何时这一行有段（见 LineView.painterOf） */
    const painterOn = (attachment: object, line: number) => {
        const binding = bindings.get(attachment as LayoutAttachment);
        if (!binding?.painter.createGeometry || binding.plan && !binding.plan.fragments.has(line)) return;
        return binding.painter;
    };

    /**
     * 准备一个域：认领附件、执行横向准备，返回横向求解之后的定尺寸。内层先认领；子域认领写在块内（declared）与首端点在块内、
     * 端点都在块内的附件，正文认领其余全部
     */
    function prepareDomain(spec: AttachmentDomain, declared: readonly LoweringAttachment[] = NONE) {
        const { lines, block } = spec;
        const root = rowOf(spec.root);
        const owner = block?.node;
        /** 按谱面行号查本域的行：子域的是稀疏的，遍历只走 lines。本域主体都已准备，弹簧参数先补齐，读集与横向准备看到的都是完整的 */
        const views: LineView[] = [];
        for (const view of lines) {
            views[view.index] = view;
            for (const column of view.columns) for (const host of column) completeSpringConfig(host.springConfig);
        }
        const laneOf = liftInto(root);
        /** 本域的段要不要定锚：已有主体声明了平移 */
        const moving = displaced.length > 0;
        /** 正在测量的段；纵向查询都在它的谱面行上，只看得见它的框架 */
        let current: Fragment | undefined;
        /** 重测时锚的代表位移：范围查询与视觉轴加上它，横向区间减去它；初测时为 undefined */
        let lift: LayoutPoint | undefined;
        /** 同一复合体可有多个块，按直接成员所在的块认领附件，私有轨上的控制事件也随块走 */
        const contains = (node: TemporalNodeBase) => {
            if (!laneOf(node.track)) return false;
            for (let child = node; child.foldedInto; child = child.foldedInto) {
                if (child.foldedInto === owner) return !child.visual || lines[0].columnOf(child) >= 0;
            }
            return false;
        };
        const viewOf = (line: number) => {
            const view = views[line];
            if (!view) throw new RangeError("Layout attachment reads a line outside its domain");
            return view;
        };

        // 每个在场的视觉行只建一份记录。分部成组在场（含空槽），并入的轨沿用宿主行。
        const rows: Map<Track, Row>[] = [];
        const mark = (map: Map<Track, Row>, raw: Track) => {
            for (let lane: Track | null | undefined = laneOf(raw); lane && !map.has(lane); lane = lane.parent) {
                const group = lane.part === lane && lane.parent!.groups.find(group => group.members.includes(lane!));
                for (const member of group ? group.members : [lane]) {
                    if (!map.has(member) && rowOf(member) === member) map.set(member, new Row());
                }
            }
        };
        const rowsOf = (line: number) => {
            if (rows[line]) return rows[line];
            const view = viewOf(line);
            const map = rows[line] = new Map([[root, new Row()]]);
            for (const track of view.trackRuns.keys()) mark(map, track);
            for (let c = 0; c < view.columns.length; c++) for (const host of view.columns[c]) {
                const track = host.node.track, key = rowOf(track);
                const row = map.get(key)!;
                row.spans ||= key !== track;
                row.hosts.push(host);
                row.cols.push(c);
            }
            return map;
        };
        /** 缺席的轨、并入的声部和折叠成员都落到最近的在场祖先 */
        const rowOn = (line: number, track: Track) => {
            const map = rowsOf(line);
            if (map.has(track)) return track;
            let lane = laneOf(track);
            if (!lane) throw new Error("Layout attachment reads a track outside its domain");
            while (!map.has(lane)) lane = lane.parent!;
            return lane;
        };
        /** 没有自身实高主体或谱表、只有分组的行，跨行中段以整组为基准 */
        const container = (line: number, track: Track) => {
            if (!track.groups.length) return false;
            const row = rows[line].get(track)!;
            if (row.through !== undefined || row.hosts.some(host => localBounds(host, true).h > 0)) return false;
            for (const child of rows[line].keys()) if (child !== track && child.within(track)) return true;
            return false;
        };
        /** 各谱面行上各轨的视觉轴：定尺寸时相对正在测量的框架，放置之后加上行顶或块顶 */
        const axes: Map<Track, number>[] = [];
        let tops: readonly number[] = [];
        const axisOf = (line: number, track: Track) => (block ? block.box.y : tops[line] ?? 0) + (axes[line]?.get(track) ?? 0);
        const left = () => block?.box.x ?? 0;

        const visible = (row: Track) => {
            const { track, tier } = current!;
            return tier === ROW ? row === track : row.within(track);
        };
        /** 按轨查询的行；须在正在测量的段的框架之内 */
        const check = (track: Track) => {
            const row = rowOn(current!.line, track);
            if (!visible(row)) throw new Error("Layout attachment reads a track outside its declared reads");
            return row;
        };
        const outside = () => new Error("Layout attachment depends on an attachment outside its frame");

        /** 测量附件时读它可见的占用；子域定稿时读整块已排好的内容 */
        function rangeExtents(line: number, range?: LayoutRange | { left: number; right: number }, track?: Track): Readonly<Extent> | undefined {
            const reader = current;
            const view = views[line];
            // 行级附件与显式按轨查询只看单行；跨行延续升到分组框架的容器行按其子树查
            const scope = track ? check(track) : reader?.track ?? root;
            const exact = (track ? !reader?.containers?.includes(scope) : reader?.tier === ROW) ? scope : undefined;
            const shift = (lift?.x ?? 0) + left();
            const horizontal = range && "left" in range ? range : undefined;
            if (horizontal && horizontal.left >= horizontal.right) return undefined;
            const shown = (row: Track) => exact ? row === exact : row.within(scope);
            const limitOf = (row: Row, track: Track) => track === reader?.track ? reader.cut : row.occupied.length;
            const columns = range && !horizontal ? resolveRange(view, lineOf, range as LayoutRange) : undefined;
            // 按列查询时逐列扩展。整行查询包含零宽对象，缓存键与任何有效横区间都不同。
            let first = horizontal ? horizontal.left - shift : Infinity;
            let last = horizontal ? horizontal.right - shift : -Infinity;
            let extent: Extent | undefined;
            // 主体按行轴加上相对位置计算，因此总是布局位置，后置平移不改变避让；列范围的横向区间是这些列本身，不论看不看得见它们所在的行
            const scan = (indexed: Row, row: Track) => {
                const { hosts, cols, lefts } = indexed;
                const show = shown(row);
                if (!show && !columns) return;
                const cached = !columns && indexed.cached;
                if (cached && cached.left === first && cached.right === last && cached.cut <= limitOf(indexed, row)) return;
                let top = Infinity, bottom = -Infinity;
                const reach = horizontal && hosts.length && indexed.reachOf();
                const start = columns ? bound(cols, columns.start, false) : reach ? bound(reach.rightmost, first, true) : 0;
                const end = columns ? bound(cols, columns.end, true) : reach ? bound(reach.leftmost, last, false) : hosts.length;
                for (let at = start; at < end; at++) {
                    const host = hosts[at], x = lefts[at], { w } = localBounds(host);
                    if (horizontal && !crosses(x, x + w, first, last)) continue;
                    if (columns) {
                        if (x < first) first = x;
                        if (x + w > last) last = x + w;
                    }
                    if (!show) continue;
                    // 端点纯留白用于排成员与轨距。避让只读主体内容及已发布的附件几何。
                    const { y, h } = localBounds(host, true);
                    const offset = y - host.box.visualAxis;
                    top = Math.min(top, offset);
                    bottom = Math.max(bottom, offset + h);
                }
                if (!columns) indexed.cached = { left: first, right: last, top, bottom, cut: 0 };
                else if (top < Infinity) {
                    const axis = axisOf(line, row);
                    extent = includeExtent(extent, axis + top, axis + bottom);
                }
            };
            // 连续查询同一区间只需并入新登记的占用。重测回到更早的截点时，scan 已从主体重新算起。
            const occupy = (row: Row, track: Track) => {
                if (!shown(track)) return;
                const limit = limitOf(row, track);
                const cached = columns ? undefined : row.cached;
                let local: Extent | undefined = cached;
                for (let at = cached?.cut ?? 0; at < limit; at++) {
                    const region = row.occupied[at];
                    if (range && !crosses(region.x, region.x + region.w, first, last)) continue;
                    local = includeExtent(local, region.y, region.y + region.h);
                }
                if (cached) cached.cut = limit;
                if (local && local.top < Infinity) {
                    const axis = axisOf(line, track);
                    extent = includeExtent(extent, axis + local.top, axis + local.bottom);
                }
            };
            const map = rows[line];
            if (exact && !columns) scan(map.get(exact)!, exact);
            else map.forEach(scan);
            if (exact) occupy(map.get(exact)!, exact);
            else map.forEach(occupy);
            return extent && lift?.y ? { top: extent.top + lift.y, bottom: extent.bottom + lift.y } : extent;
        }

        const context: AttachmentLayoutContext = {
            ...query,
            pageOfLine(line) {
                viewOf(line);
                return spec.pageOfLine(line);
            },
            lines: views,
            rowOf: (track, line = current!.line) => rowOn(line, track),
            line: -1,
            getVisualAxis: track => axisOf(current!.line, check(track)) + (lift?.y ?? 0),
            staffExtent(track) {
                check(track);
                const extent = notation.staffExtent(track, context);
                // 画出的谱表是行结构，纵向不动
                if (extent && moving && !lift) accept(current!, undefined, 0);
                return extent;
            },
            getRangeExtents: (range, track) => rangeExtents(current!.line, range, track),
            lineSpan(line, track) {
                const page = context.pageOfLine(line);
                const row = rowOn(line, track);
                if (!views[line].columns.length) return { left: page.marginLeft, right: page.width - page.marginRight };
                const own = rows[line].get(row)!;
                // 行自己没有主体时是空槽，从它所在的分组开始；只有声部名等前缀时在前缀之后
                const group = !own.hosts.length && row.parent?.groups.find(group => group.members.includes(row));
                let first = Infinity, right = -Infinity, slot = Infinity, prefix = -Infinity;
                for (const [lane, hosts] of rows[line]) {
                    first = Math.min(first, hosts.start ?? Infinity);
                    right = Math.max(right, hosts.end);
                    if (group && group.members.some(member => lane.within(member))) {
                        slot = Math.min(slot, hosts.start ?? Infinity);
                        prefix = Math.max(prefix, hosts.end);
                    }
                }
                const x = own.hosts.length ? own.start ?? own.end : slot < Infinity ? slot : prefix > -Infinity ? prefix : first < Infinity ? first : right;
                const origin = left();
                return { left: origin + x, right: Math.max(page.marginLeft, origin + right) };
            },
            geometryOf(dependency) {
                const reader = current!;
                const binding = bindings.get(dependency);
                if (!binding) throw outside();
                const { plan } = binding;
                // 本轮会画却还没有归属的，是外层的附件
                if (!plan) {
                    if (owner && binding.painter.createGeometry) throw outside();
                    return undefined;
                }
                const at = plan.domain;
                if (at !== domain && owner && !(at.owner && contains(at.owner))) throw outside();
                const fragment = plan.fragments.get(reader.line);
                if (!fragment) return undefined;
                // 内层子域认领的附件是认领它的复合体的一部分
                if (!(at === domain ? inside(fragment, reader) : visible(rowOn(reader.line, at.owner!.track)))) throw outside();
                if (fragment.order >= reader.order) {
                    throw new Error("Layout attachment reads an attachment measured after it; declare it in reads");
                }
                const geometry = fragment.geometry!;
                // 读者看到它相对自己声明的平移：一同平移时不重复，只有它平移时读者跟上
                const theirs = offsetOf(dependency), mine = offsetOf(reader.binding.attachment);
                const dx = theirs.x - mine.x, dy = theirs.y - mine.y;
                if (lift) return translateGeometry(geometry, dx, dy);
                // 它可能随别的锚、相对的平移或它自己的重测移动，读者只能在最终坐标里重测
                if (moving || dx || dy || fragment.motion?.bent) bend(reader);
                return translateGeometry(geometry, at.left(), at.axisOf(fragment.line, fragment.track));
            },
        };
        const domain: Domain = {
            owner,
            left,
            axisOf,
            measure(fragment, shift) {
                current = fragment;
                lift = shift;
                (context as { line: number }).line = fragment.line;
                try {
                    return fragment.binding.painter.createGeometry!(context);
                } finally {
                    current = lift = undefined;
                }
            },
        };

        const horizontal: Binding[] = [];
        let fresh: Iterable<Binding> = bindings.values();
        if (owner) {
            const picked = new Set<Binding>();
            const pick = (binding?: Binding) => {
                if (binding && (binding.attachment.endPoints ?? NONE).every(contains)) picked.add(binding);
            };
            for (const attachment of declared) pick(bindings.get(attachment as LayoutAttachment));
            for (const binding of folded.get(owner) ?? NONE) pick(binding);
            fresh = [...picked].sort((a, b) => a.index - b.index);
        }
        // 每个域只询问一次读集。null 表示正在访问，false 表示读到了域外的对象，交由外层认领。
        const pending = new Map<Binding, readonly AttachmentRead[] | null | false>();
        for (const binding of fresh) {
            const { attachment, painter } = binding;
            if (painter.prepareHorizontal && !binding.constrained) {
                horizontal.push(binding);
                binding.constrained = true;
            }
            if (!binding.plan && painter.createGeometry && (owner || !horizontalOnly)) {
                pending.set(binding, painter.reads?.(views, query) ?? attachment.endPoints ?? NONE);
            }
        }

        /** 遇到依赖先认领它。即使一项读到域外也要检查完其余依赖，避免漏掉读环 */
        const order: Binding[] = [];
        const isView = (item: AttachmentRead): item is LineView => views[(item as LineView).index] === item;
        const claim = (binding: Binding): boolean => {
            const claimed = binding.plan?.domain;
            if (claimed) return claimed === domain || !owner || !!claimed.owner && contains(claimed.owner);
            const items = pending.get(binding);
            if (items === null) throw new Error("Layout attachments read each other");
            if (!items) return false;
            if (binding.painter.reads) {
                let local = true;
                let spans: Extract<AttachmentRead, { line: number }>[] | undefined;
                pending.set(binding, null);
                for (const item of items) {
                    if (!item || isView(item)) continue;
                    if (item instanceof TemporalNodeBase) {
                        if (owner && !contains(item)) local = false;
                    } else if (isLayoutAttachment(item)) {
                        const dep = bindings.get(item);
                        if (!dep || dep.painter.createGeometry && !claim(dep)) local = false;
                    } else if (!Number.isInteger(item.line) || !(item.track instanceof Track) || !laneOf(item.track)) local = false;
                    else if (!views[item.line]) local &&= !owner && item.line === views.length;
                    else if (item.through) (spans ??= []).push(item);
                }
                pending.set(binding, local && items);
                if (!local && !owner) throw new Error("Layout attachment reads an object outside the layout");
                if (!local) return false;
                for (const { line, track } of spans ?? NONE) {
                    mark(rowsOf(line), track);
                    rows[line].get(rowOn(line, track))!.through = order.length;
                }
            }
            binding.plan = { domain, fragments: new Map() };
            order.push(binding);
            return true;
        };
        for (const binding of pending.keys()) claim(binding);
        const whole: Fragment[] = [];
        for (let i = 0; i < order.length; i++) {
            const binding = order[i];
            project(binding, i);
            for (const part of binding.plan!.fragments.values()) {
                if (part.tier === LINE) whole.push(part);
                else {
                    const row = rows[part.line].get(part.track)!;
                    (part.tier === ROW ? row.local : row.group).push(part);
                }
            }
        }
        for (const part of whole) rows[part.line].get(root)!.group.push(part);
        prepareHorizontal(spec.window, lines, views, query, horizontal, painterOn);

        /** 每行一段，读到不同视觉行时才需要它们的公共分组 */
        function project(binding: Binding, position: number) {
            const items = pending.get(binding) as readonly AttachmentRead[];
            const { fragments } = binding.plan!;
            const at = (line: number, row: Track, tier: Tier = ROW) => {
                let part = fragments.get(line);
                if (!part) {
                    part = { binding, line, track: row, tier, order: Infinity, cut: 0 };
                    fragments.set(line, part);
                } else {
                    if (row !== part.track) {
                        part.track = rowOf(common(part.track, row));
                        tier = Math.max(tier, TREE) as Tier;
                    }
                    part.tier = Math.max(part.tier, tier) as Tier;
                }
                return part;
            };
            let previous: TemporalNodeBase | undefined, last = -1;
            for (const item of items) {
                if (!item) continue;
                if (item instanceof TemporalNodeBase) {
                    const line = lineOf(item);
                    if (views[line]) {
                        const part = at(line, rowOn(line, item.track));
                        if (moving && item.visual) {
                            const { x, y } = displacementOf(item, owner);
                            accept(part, x, y);
                        }
                    }
                    if (binding.painter.reads) continue;
                    // 缺省按相邻端点跨行：首尾钉住行边，中间沿较早端点的轨延续
                    if (previous && line !== last) {
                        const start = Math.min(line, last), end = Math.max(line, last);
                        const track = (line < last ? item : previous).track;
                        if (moving) {
                            if (views[start]) accept(fragments.get(start)!, 0, undefined);
                            if (views[end]) accept(fragments.get(end)!, 0, undefined);
                        }
                        for (let i = start + 1; i < end; i++) {
                            const row = rowOn(i, track), group = container(i, row);
                            const part = at(i, row, group ? TREE : ROW);
                            if (group) (part.containers ??= []).push(row);
                            if (moving) accept(part, 0, undefined);
                        }
                    }
                    previous = item;
                    last = line;
                } else if (isLayoutAttachment(item)) {
                    const dep = bindings.get(item)!.plan;
                    if (!dep) continue;
                    for (const part of dep.fragments.values()) {
                        if (dep.domain === domain) at(part.line, part.track, part.tier);
                        else at(part.line, rowOn(part.line, dep.domain.owner!.track));
                    }
                } else if (isView(item)) {
                    const line = item.index;
                    const map = rowsOf(line);
                    const wait = (map.get(root)!.through ?? -1) > position;
                    at(line, root, wait ? LINE : map.size > 1 ? TREE : ROW);
                } else if (views[item.line]) {
                    const part = at(item.line, rowOn(item.line, item.track));
                    if (moving) accept(part, 0, item.through ? 0 : undefined);
                }
            }
        }

        /** 测完即发布，每段只持有一份初测占用，绘制时即使重测也沿用 */
        function sizeAll(queue: readonly Fragment[], frame: Row, extent: Extent | null) {
            for (const fragment of queue) {
                fragment.cut = frame.occupied.length;
                fragment.order = sequence.length;
                const { occupancy, regions } = fragment.geometry = domain.measure(fragment);
                sequence.push(fragment);
                for (const region of occupancy ?? regions) {
                    frame.occupied.push(region);
                    extent = includeExtent(extent, region.y, region.y + region.h);
                }
            }
            return extent;
        }

        function size() {
            const solutions: VerticalSolution[] = [];
            for (const { index } of lines) for (const row of rowsOf(index).values()) row.index();
            for (const { index } of lines) {
                axes[index] = new Map();
                solutions[index] = solveVerticalAxes(rows[index], root, rowOf, axes[index], sizeAll);
            }
            return {
                solutions,
                blockContent: block && rangeExtents(lines[0].index),
                /** 按各行行顶放置主体，复合体带动成员与子域块 */
                place(lineTops: readonly number[]) {
                    tops = lineTops;
                    for (const { index, trackRuns } of lines) for (const [track, run] of trackRuns) {
                        const axis = axisOf(index, track);
                        for (const host of run) placeHost(host, axis);
                    }
                },
            };
        }

        return size;
    }

    return {
        /** 准备主体（见 LayoutPrepareContext.prepareHost）：以它为端点的附件按登记顺序为它预留 */
        prepareHost: (host: LayoutHost, context: LayoutPrepareContext, inColumn?: boolean) => prepareLayoutHost(host, context, query, reserves.get(host.node), inColumn),
        prepareDomain,
        /** 放置之后：施加后置平移，按完成顺序得出每段的最终几何，按登记顺序交付成品；之后不得再放置，否则复合体会把成员同步回布局位置 */
        finish(): PlacedAttachment[] {
            displace(displaced);
            for (const fragment of sequence) draw(fragment);
            return Array.from(bindings.values(), deliver);
        },
    };
}

/** 附件的成品：各段的最终几何按谱面行合成，只持有几何，不经闭包挂住本轮的工作集 */
function deliver({ attachment, plan }: Binding): PlacedAttachment {
    const { kind, layer, sourceSpan } = attachment;
    if (plan?.fragments.size === 1) {
        const { regions, paint } = delivered(plan.fragments.values().next().value!);
        return { kind, layer, sourceSpan, regions, paint };
    }
    const drawn = plan ? [...plan.fragments.values()].sort((a, b) => a.line - b.line).map(delivered) : [];
    return {
        kind, layer, sourceSpan,
        regions: drawn.flatMap(geometry => geometry.regions),
        paint(painter) { for (const geometry of drawn) geometry.paint(painter); },
    };
}

/** 两条轨最近的公共祖先 */
function common(left: Track, right: Track) {
    let lane = left;
    while (!right.within(lane)) lane = lane.parent!;
    return lane;
}

/** inner 段的框架在 outer 段的框架之内 */
const inside = (inner: Fragment, outer: Fragment) =>
    outer.tier === ROW ? inner.tier === ROW && inner.track === outer.track : inner.track.within(outer.track);
