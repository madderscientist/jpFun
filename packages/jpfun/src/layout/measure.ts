import { Track, type Extent } from "../lowering/track.js";
import type { LoweringAttachment } from "../lowering/types.js";
import { TemporalNodeBase } from "../functions/temporal.js";
import { TranslatingPainter } from "../render/translate.js";
import { prepareHorizontal } from "./horizontal.js";
import { localBounds, movesOf, placeHost, placeMembers, prepareLayoutHost } from "./host.js";
import { completeSpringConfig } from "./model.js";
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
    LayoutRegion,
    LineView,
    PlacedAttachment,
} from "./types.js";
import { bound, crosses, includeExtent, indexHosts, solveVerticalAxes, type LineFrames, type RowHosts, type VerticalSolution } from "./vertical.js";

/** 一个附件测量域：正文是全部谱面行，子域只有复合体所在的那一行 */
interface AttachmentDomain {
    lines: readonly LineView[];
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

type Edge = Extract<AttachmentRead, { readonly line: number }>;

/** 本轮登记的一个附件：横向约束归包含全部端点的最内层域，几何归读到的一切都在其中的最内层域 */
interface Binding {
    readonly attachment: LayoutAttachment;
    readonly index: number;
    readonly painter: AttachmentPainter;
    /** 已执行过横向约束 */
    constrained: boolean;
    /** 认领它的域与它在各谱面行上的段，认领时按读集投影 */
    plan?: { readonly domain: Domain; readonly fragments: Map<number, Fragment> };
}

/** 一个域读图里的附件：读集解码一次的结果（见 AttachmentRead）与解析状态；有平移时留到首测之后定锚，否则认领之后丢弃 */
interface Reads {
    readonly binding: Binding;
    readonly nodes: readonly TemporalNodeBase[];
    readonly edges: readonly Edge[];
    /** 读整行的谱面行 */
    readonly lines: readonly number[];
    /** 读到的会画的附件 */
    readonly deps: readonly Binding[];
    /** 读到了本域之外的对象：别的域的行视图、节点或行结构，或认不出的对象 */
    outside: boolean;
    /** 解析中为 null；解析后表示能否在本域测量 */
    local?: boolean | null;
}

/** 段的框架层级：轨所在的行、连同它的全部分组、读整行（根轨的整棵树里最后测量） */
const ROW = 0, TREE = 1, LINE = 2;
type Tier = typeof ROW | typeof TREE | typeof LINE;

/**
 * 附件在一个谱面行上的一段，即在这一行上的一次 createGeometry
 * 框架是 track 所在的行，tier 高于 ROW 时连同它的全部分组：框架内部的相对位置在测量它之前已经确定，附件的占用只撑开框架本身，因此不会推动自己读到的行
 */
interface Fragment {
    readonly binding: Binding;
    readonly line: number;
    track: Track;
    tier: Tier;
    /** 本行读到的同域附件段，先于它测量 */
    deps?: Fragment[];
    /** 定尺寸的完成序号，未测量时为 -1：读者只看得见序号在它之前的段。cut 是当时框架里已登记的占用数，重测时也只看得见这些 */
    order: number;
    cut: number;
    /** 定尺寸的几何（框架轴为 0）；绘制之后是最终几何 */
    geometry?: AttachmentGeometry;
    /** 有平移时：测量时实际取过的附件段（可重复），与本行读到的节点、行结构一起是这一段的锚；重测之后是最终的取用 */
    inputs?: Fragment[];
    /** 有平移时：首测之后是这一段的锚，绘制后是最终位移；没有时这一段只随所在的域平移 */
    motion?: Motion;
}

/**
 * 一组锚的代表位移：每轴取最接近 0 的（同号取近 0 的，异号为 0），没有锚的轴为 undefined；
 * bent 表示锚的位移不一致或读到了重测过的段，几何须在最终坐标里重测。
 * 有附件自身平移时 seen 是平移来源：绘制前是读到的节点与本域复合体连同外层带着的，绘制后是已施加到这一段的
 */
interface Motion {
    x?: number;
    y?: number;
    bent: boolean;
    seen?: ReadonlySet<object>;
}

/** 一条谱面行上一条轨的框架：行框架与分组框架的段，以及按测量顺序登记的占用（相对轨的视觉轴） */
interface Frame {
    readonly row: Fragment[];
    readonly tree: Fragment[];
    readonly occupied: LayoutRegion[];
    /** 有附件贯穿这一行（reads 的 through 项） */
    through: boolean;
}

const ORIGIN: Readonly<LayoutPoint> = Object.freeze({ x: 0, y: 0 });
const NONE: readonly never[] = Object.freeze([]);

/**
 * 本轮的附件测量，正文与子域共用一份登记与完成顺序。附件在它读到的每个谱面行上各测一段，每段在框架里只测一次。
 * 三种顺序互不相同：登记顺序（同框测量、输出），定尺寸的完成顺序（绘制），段内的谱面行顺序（合成成品）；
 * 三种读也不同：声明的读图（归属、框架、先后），测量时实际的取用（锚），框架里已登记的占用（避让）。
 *
 * 1. 认领（prepareDomain）：按登记顺序；横向约束归包含全部端点的最内层域，几何归读到的一切都在其中的最内层域。
 *    读到的附件先归属，读图必须无环；随后执行本域主体与附件的横向准备
 * 2. 定框：附件在一个谱面行读到的（reads）的最小公共框架，同一行即该行，否则是最近公共轨连同其分组，读整行的是整棵树；
 *    轨按它在这一行所在的行计（见 AttachmentLayoutContext.rowOf）
 * 3. 定尺寸（size）：纵向求解沿 Track 后序逐轨进行，每条轨排完成员后测行框架（主体在行轴上），排完分组后测分组框架
 *    （子树按已定的相对轴放好）；同一框架按登记顺序，读整行的最后，读到的附件段先测。几何的坐标以框架轴为 0，占用并入框架。
 *    有平移时随后定锚：每段的锚是本行读到的节点（它的位移）、行结构与读到的谱表（不动）与测量时实际取过的附件段（它的位移），
 *    没有锚的轴用附件读到的全部节点。子域在复合体准备时定尺寸，排好的块是复合体的成员
 * 4. 放置：正文按分页给出的行顶放置主体，复合体带动成员与块；之后统一施加后置平移
 * 5. 绘制（finish）：按定尺寸的完成顺序，内层子域先于外层。锚的位移逐轴一致时几何整体随它移动；
 *    不一致时在最终坐标里重测：主体与附件读最终位置，范围查询与视觉轴是布局位置加上锚的代表位移，
 *    因此锚定的部分跟着动，避让的部分尽量不动，位移的微小差异也不让位置跳变。
 *    附件自身声明、最终读到的对象都没带着的平移再叠加其上
 *
 * displaced 是声明了平移的主体，随主体创建追加：认领一个域时它的主体都已创建
 */
export function createMeasurement(query: LayoutContext, notation: BoundNotation, displaced: readonly LayoutHost[]) {
    const { lineOf } = query;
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
    /** 有会画的附件声明了自身平移 */
    let tracking = false;
    notation.eachAttachment((attachment, painter) => {
        // 登记的先后就是同框的测量顺序与输出顺序，同一个附件登记两次没有确定的含义
        if (bindings.has(attachment)) throw new Error("Layout attachment is registered twice");
        const binding: Binding = { attachment, index: bindings.size, painter, constrained: false, plan: undefined };
        bindings.set(attachment, binding);
        if (painter.createGeometry && movesOf(attachment).length) tracking = true;
        const ends = attachment.endPoints ?? NONE;
        if (painter.reserve) for (const node of ends) add(reserves, node, binding);
        for (let owner = ends[0]?.foldedInto; owner; owner = owner.foldedInto) add(folded, owner, binding);
    });
    /** 定尺寸的完成顺序；绘制照此进行，读到的附件因此已有最终几何 */
    const sequence: Fragment[] = [];

    /**
     * 准备一个域的横向求解：认领附件，再执行本域主体与附件的横向准备，返回横向求解之后的定尺寸。内层先认领；
     * 正文认领其余全部，子域认领写在块内（declared）与首端点在块内的附件里端点都在块内的。
     * 还没被内层约束的，由本域执行横向约束（prepareHorizontal）；读到的一切也都在本域或内层的，在本域定尺寸（size），
     * 之后与正文一起放置、平移与绘制
     */
    function prepareDomain(spec: AttachmentDomain, declared: readonly LoweringAttachment[] = NONE) {
        const { lines, root, block } = spec;
        const owner = block?.node;
        /** 按谱面行号查本域的行：子域的是稀疏的，遍历只走 lines。本域主体都已准备，弹簧参数先补齐，读集与横向准备看到的都是完整的 */
        const views: LineView[] = [];
        for (const view of lines) {
            views[view.index] = view;
            for (const column of view.columns) for (const host of column) completeSpringConfig(host.springConfig);
        }
        const laneOf = liftInto(root);
        /** 本域的段要不要定锚：有附件自身平移，或已有主体声明了平移 */
        const moving = tracking || displaced.length > 0;
        /** 正在测量的段；纵向查询都在它的谱面行上，只看得见它的框架 */
        let current: Fragment | undefined;
        /** 重测时锚的代表位移：范围查询与视觉轴加上它，横向区间减去它；初测时为 undefined */
        let lift: LayoutPoint | undefined;
        /** 块内是折入复合体、轨又在私有树上的节点，含不可见的控制事件；折入复合体却在外层轨上的（如倚音的宿主）不算 */
        const contains = (node: TemporalNodeBase) => {
            if (!laneOf(node.track)) return false;
            for (let host = node.foldedInto; host; host = host.foldedInto) if (host === owner) return true;
            return false;
        };
        const viewOf = (line: number) => {
            const view = views[line];
            if (!view) throw new RangeError("Layout attachment reads a line outside its domain");
            return view;
        };

        // 纵向按行登记与查询：同一行的声部互相避让，这一行缺席的轨落在最近的在场祖先上
        /** 各谱面行上各轨所在的行：先标出在场的轨（有主体的与被贯穿的），查询缺席的轨时记下它落到的行 */
        const rows: Map<Track, Track>[] = [];
        const mark = (on: Map<Track, Track>, raw: Track) => {
            for (let lane: Track | null | undefined = laneOf(raw); lane && !on.has(lane); lane = lane.parent) {
                // 分部在分组出现的行上都在场，缺席的是空槽；分部里的临时声部（samePart）缺席时落在宿主上
                const group = lane.part === lane && lane.parent!.groups.find(group => group.members.includes(lane!));
                for (const member of group ? group.members : [lane]) on.set(member, notation.rowOf(member));
            }
        };
        const rowsOf = (line: number) => {
            let on = rows[line];
            if (!on) {
                const view = viewOf(line);
                on = new Map([[root, notation.rowOf(root)]]);
                for (const track of view.trackRuns.keys()) mark(on, track);
                rows[line] = on;
            }
            return on;
        };
        const rowOn = (line: number, track: Track) => {
            const on = rowsOf(line);
            let row = on.get(track);
            if (!row) {
                let lane = laneOf(track);
                if (!lane) throw new Error("Layout attachment reads a track outside its domain");
                while (!on.has(lane)) lane = lane.parent!;
                on.set(track, row = on.get(lane)!);
            }
            return row;
        };

        // 各谱面行按行索引的主体，定尺寸时（后置平移之前）建立，本轮不再变；各行各轨的框架，段按登记顺序归入
        const lineHosts: ReadonlyMap<Track, RowHosts>[] = [];
        const hostsOf = (line: number) => lineHosts[line] ??= indexHosts(views[line].columns, track => rowOn(line, track));
        const frames: Map<Track, Frame>[] = [];
        const frameOf = (line: number, track: Track) => {
            const map = frames[line] ??= new Map();
            let frame = map.get(track);
            if (!frame) map.set(track, frame = { row: [], tree: [], occupied: [], through: false });
            return frame;
        };
        /** 各谱面行上各轨的视觉轴：定尺寸时相对正在测量的框架，放置之后加上行顶或块顶 */
        const axes: Map<Track, number>[] = [];
        let tops: readonly number[] = [];
        const axisOf = (line: number, track: Track) => (block ? block.box.y : tops[line] ?? 0) + (axes[line]?.get(track) ?? 0);
        const left = () => block?.box.x ?? 0;

        const visible = (row: Track) => {
            const { track, tier } = current!;
            return tier === ROW ? row === track : under(track, row);
        };
        /** 按轨查询的行；须在正在测量的段的框架之内 */
        const check = (track: Track) => {
            const row = rowOn(current!.line, track);
            if (!visible(row)) throw new Error("Layout attachment reads a track outside its declared reads");
            return row;
        };
        const outside = () => new Error("Layout attachment depends on an attachment outside its frame");

        function getRangeExtents(range?: LayoutRange | { left: number; right: number }, track?: Track): Readonly<Extent> | undefined {
            const reader = current!;
            const { line } = reader;
            const view = views[line];
            const target = track && check(track);
            const shift = (lift?.x ?? 0) + left();
            const horizontal = range && "left" in range ? { left: range.left - shift, right: range.right - shift } : undefined;
            if (horizontal && horizontal.left >= horizontal.right) return undefined;
            const shown = (row: Track) => target ? row === target : visible(row);
            const columns = range && !horizontal ? resolveRange(view, lineOf, range as LayoutRange) : undefined;
            let first = horizontal?.left ?? (columns ? Infinity : -Infinity);
            let last = horizontal?.right ?? (columns ? -Infinity : Infinity);
            let extent: Extent | undefined;
            // 主体按行轴加上相对位置计算，因此总是布局位置，后置平移不改变避让；列范围的横向区间是这些列本身，不论看不看得见它们所在的行
            const scan = (row: Track, { top, bottom, hosts, cols, lefts, rightmost, leftmost }: RowHosts) => {
                const show = shown(row);
                if (!show && !columns) return;
                const axis = axisOf(line, row);
                if (!range) return void (extent = includeExtent(extent, axis + top, axis + bottom));
                let start = columns ? bound(cols, columns.start, false) : 0;
                let end = (columns ? bound(cols, columns.end, true) : cols.length) - 1;
                if (horizontal) {
                    // 二分只粗筛出可能相交的主体，是否相交只按 crosses
                    start = Math.max(start, bound(rightmost, horizontal.left, true));
                    end = Math.min(end, bound(leftmost, horizontal.right, false) - 1);
                }
                for (let at = start; at <= end; at++) {
                    const host = hosts[at];
                    const x = lefts[at];
                    const { y, w, h } = localBounds(host);
                    if (horizontal && !crosses(x, x + w, first, last)) continue;
                    if (columns) {
                        if (x < first) first = x;
                        if (x + w > last) last = x + w;
                    }
                    const top = axis + y - host.box.visualAxis;
                    if (show) extent = includeExtent(extent, top, top + h);
                }
            };
            const rows = hostsOf(line);
            if (target && !columns) {
                const hosts = rows.get(target);
                if (hosts) scan(target, hosts);
            } else for (const [row, hosts] of rows) scan(row, hosts);
            // 附件的占用：自己的框架里只看先测的，内层框架此时都已测完
            frames[line]?.forEach((frame, row) => {
                if (!shown(row)) return;
                const axis = axisOf(line, row);
                const { occupied } = frame;
                const end = row === reader.track ? reader.cut : occupied.length;
                for (let at = 0; at < end; at++) {
                    const region = occupied[at];
                    if (range && !crosses(region.x, region.x + region.w, first, last)) continue;
                    extent = includeExtent(extent, axis + region.y, axis + region.y + region.h);
                }
            });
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
            get line() { return current!.line; },
            getVisualAxis: track => axisOf(current!.line, check(track)) + (lift?.y ?? 0),
            staffExtent(track) {
                check(track);
                const extent = notation.staffExtent(track, context);
                // 画出的谱表是行结构：首测读过它的段纵向锚定在行上；简谱的谱身就是主体，估计值随它们移动
                if (extent && moving && !lift) current!.motion ??= { x: undefined, y: 0, bent: false, seen: undefined };
                return extent;
            },
            getRangeExtents,
            lineSpan(line, track) {
                const page = context.pageOfLine(line);
                const rows = hostsOf(line);
                const row = rowOn(line, track);
                const own = rows.get(row);
                // 行自己没有主体时是空槽，从它所在的分组开始；只有声部名等前缀时在前缀之后
                const group = !own && row.parent?.groups.find(group => group.members.includes(row));
                let first = Infinity, right = -Infinity, slot = Infinity, prefix = -Infinity;
                for (const [lane, hosts] of rows) {
                    first = Math.min(first, hosts.start ?? Infinity);
                    right = Math.max(right, hosts.end);
                    if (group && group.members.some(member => under(member, lane))) {
                        slot = Math.min(slot, hosts.start ?? Infinity);
                        prefix = Math.max(prefix, hosts.end);
                    }
                }
                const x = own ? own.start ?? own.end : slot < Infinity ? slot : prefix > -Infinity ? prefix : first;
                const origin = left();
                return {
                    left: x < Infinity ? origin + x : page.marginLeft,
                    right: right > -Infinity ? Math.max(page.marginLeft, origin + right) : page.width - page.marginRight,
                };
            },
            regionsOf(dependency) {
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
                if (fragment.order < 0 || lift && fragment.order >= reader.order) {
                    throw new Error("Layout attachment reads an attachment measured after it; declare it in reads");
                }
                // 重复取用不改变锚，不必去重
                if (moving) (reader.inputs ??= []).push(fragment);
                const { regions } = fragment.geometry!;
                return lift ? regions : shiftRegions(regions, at.left(), at.axisOf(fragment.line, fragment.track));
            },
        };
        const domain: Domain = {
            owner,
            left,
            axisOf,
            measure(fragment, shift) {
                current = fragment;
                lift = shift;
                try {
                    return fragment.binding.painter.createGeometry!(context);
                } finally {
                    current = lift = undefined;
                }
            },
        };

        const horizontal: Binding[] = [];
        /** 定尺寸之后要定锚的读集 */
        const anchored = adopt();
        // 横向准备：先主体后附件，都在横向求解之前
        prepareHorizontal(lines, views, query, horizontal);

        /**
         * 认领：选出本域的附件并收下还没有执行的横向约束；会画的解码读集，读到的一切都在本域或已归内层子域的归本域，
         * 读到的附件先归属。段按读集投影后按登记顺序归入框架；有平移时返回本域认领的读集，依赖在前，定尺寸之后据此定锚
         */
        function adopt(): Reads[] {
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
            const graph = new Map<Binding, Reads>();
            for (const binding of fresh) {
                const { attachment, painter } = binding;
                if (!binding.constrained) {
                    binding.constrained = true;
                    if (painter.prepareHorizontal) horizontal.push(binding);
                }
                if (binding.plan || !painter.createGeometry) continue;
                const reads = decode(binding, painter.reads?.(views, query) ?? endPointsOf(attachment, lineOf), views, bindings);
                // 省略的尾行没有视图，正文里读它的行结构不算越界
                reads.outside ||= owner
                    ? !reads.nodes.every(contains) || reads.edges.some(({ line, track }) => !views[line] || !laneOf(track))
                    : reads.edges.some(({ line, track }) => !(views[line] || line === views.length) || !laneOf(track));
                if (reads.outside && !owner) throw new Error("Layout attachment reads an object outside the layout");
                graph.set(binding, reads);
            }

            /** 依赖先于读者的本域测量 */
            const order: Reads[] = [];
            /** 附件的测量能否在本域取用：在本域测量或已归内层子域。每条读边都走到，读图任何一处有环都报错，不论环上的附件最终归哪个域 */
            const visit = (binding: Binding): boolean => {
                const { plan } = binding;
                if (plan) return !owner || !!plan.domain.owner && contains(plan.domain.owner);
                const reads = graph.get(binding);
                if (!reads) return false;
                if (reads.local === null) throw new Error("Layout attachments read each other");
                if (reads.local !== undefined) return reads.local;
                reads.local = null;
                let local = !reads.outside;
                for (const dependency of reads.deps) if (!visit(dependency)) local = false;
                if (local) order.push(reads);
                return reads.local = local;
            };
            for (const binding of graph.keys()) visit(binding);

            for (const { binding, edges } of order) {
                binding.plan = { domain, fragments: new Map() };
                // 被贯穿的轨在这一行在场：先于任何按行查询标出
                for (const { line, track, through } of edges) if (through && views[line]) mark(rowsOf(line), track);
            }
            for (const reads of order) project(reads);
            // 同一框架按登记顺序，读整行的在整棵树里最后测量，看得见这一行的一切
            const whole: Fragment[] = [];
            for (const { binding, local } of graph.values()) {
                if (!local) continue;
                for (const fragment of binding.plan!.fragments.values()) {
                    if (fragment.tier === LINE) whole.push(fragment);
                    else {
                        const frame = frameOf(fragment.line, fragment.track);
                        (fragment.tier === ROW ? frame.row : frame.tree).push(fragment);
                    }
                }
            }
            for (const fragment of whole) frameOf(fragment.line, root).tree.push(fragment);
            return moving ? order : [];
        }

        /** 附件在各谱面行上的段：本行读到的一切的最小公共框架，读到的同域附件段先测；读到的附件先投影 */
        function project({ binding, nodes, edges, lines, deps }: Reads) {
            const { fragments } = binding.plan!;
            const at = (line: number, row: Track, tier: Tier = ROW) => {
                let fragment = fragments.get(line);
                if (!fragment) {
                    fragments.set(line, fragment = { binding, line, track: row, tier, deps: undefined, order: -1, cut: 0, geometry: undefined, inputs: undefined, motion: undefined });
                    return fragment;
                }
                if (row !== fragment.track) {
                    // 并入宿主行的成员轨，其主体画在宿主行上，框架因此上提到行
                    fragment.track = notation.rowOf(common(fragment.track, row));
                    tier = Math.max(tier, TREE) as Tier;
                }
                fragment.tier = Math.max(fragment.tier, tier) as Tier;
                return fragment;
            };
            for (const node of nodes) {
                // 省略的尾行上的控制事件没有视图，不成段
                const line = lineOf(node);
                if (views[line]) at(line, rowOn(line, node.track));
            }
            for (const { plan: dependency } of deps) {
                if (dependency!.domain === domain) {
                    for (const dep of dependency!.fragments.values()) (at(dep.line, dep.track, dep.tier).deps ??= []).push(dep);
                    continue;
                }
                // 内层子域认领的附件是复合体的一部分，在复合体所在的行上有段才读得到
                const claimer = dependency!.domain.owner!;
                const line = lineOf(claimer);
                if (dependency!.fragments.has(line)) at(line, rowOn(line, claimer.track));
            }
            for (const line of lines) at(line, root, LINE);
            for (const { line, track, through } of edges) {
                if (!views[line]) continue;
                const row = rowOn(line, track);
                at(line, row);
                // 贯穿的是这一行本身，段的框架上提时它照样被贯穿
                if (through) frameOf(line, row).through = true;
            }
        }

        /** 测一批段并返回它们撑开的范围：先测还没测的读到的段（只可能在同一批），再测它自己并立即登记占用，之后测量的段都能看到并避让它 */
        function sizeAll(queue: readonly Fragment[], frame: Frame) {
            let extent: Extent | undefined;
            const size = (fragment: Fragment) => {
                if (fragment.order >= 0) return;
                if (fragment.deps) for (const dep of fragment.deps) size(dep);
                fragment.cut = frame.occupied.length;
                const geometry = fragment.geometry = domain.measure(fragment);
                fragment.order = sequence.push(fragment) - 1;
                for (const region of geometry.occupancy ?? geometry.regions) {
                    frame.occupied.push(region);
                    extent = includeExtent(extent, region.y, region.y + region.h);
                }
            };
            for (const fragment of queue) size(fragment);
            return extent;
        }

        /** 给各段定尺寸并定锚，返回各行的纵向解；正文随后按行顶 place */
        function size() {
            const solutions: VerticalSolution[] = [];
            for (const { index: line } of lines) {
                const map = frames[line];
                const lineFrames: LineFrames | undefined = map && {
                    row(track) {
                        const frame = map.get(track);
                        return frame && { extent: sizeAll(frame.row, frame), regions: frame.occupied, through: frame.through };
                    },
                    tree(track, relative) {
                        const frame = map.get(track);
                        if (!frame?.tree.length) return undefined;
                        // 分组框架内部的相对位置已定：轴有变化的行按它重放，框架轴为 0
                        const placed = axes[line] ??= new Map();
                        const rows = hostsOf(line);
                        for (const [lane, axis] of relative()) {
                            if ((placed.get(lane) ?? 0) !== axis) rows.get(lane)?.hosts.forEach(host => placeHost(host, axis));
                            placed.set(lane, axis);
                        }
                        return sizeAll(frame.tree, frame);
                    },
                };
                const solution = solutions[line] = solveVerticalAxes(hostsOf(line), root, query.scratch, notation.rowOf, lineFrames);
                axes[line] = solution.axes;
            }
            // 首测的取用此时都已记下
            for (const reads of anchored) anchor(reads);
            return {
                solutions,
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

    /**
     * 各段的锚：本行直接读到的节点（它的位移）与行结构（不动）；首测没有取用附件段的段，没有锚的轴随读到的全部节点。
     * 有附件自身平移时记下读到的节点与本域复合体连同外层带着的平移来源
     */
    function anchor({ binding, nodes, edges }: Reads) {
        const { fragments, domain } = binding.plan!;
        const all: Motion = { x: undefined, y: undefined, bent: false, seen: undefined };
        // 首测读到谱表的段已锚定纵向
        for (const fragment of fragments.values()) fragment.motion ??= { x: undefined, y: undefined, bent: false, seen: undefined };
        const scopes = tracking ? new Set<object>() : undefined;
        // 复合体及其外层的来源只收一次，节点只上溯到复合体
        if (scopes) displacementOf(domain.owner, undefined, scopes);
        for (const node of nodes) {
            const { x, y } = displacementOf(node, domain.owner, scopes);
            // 不可见的节点没有几何，不是锚
            if (!node.visual) continue;
            const at = fragments.get(lineOf(node));
            if (at) accept(at.motion!, x, y);
            accept(all, x, y);
        }
        for (const { line, through } of edges) {
            const at = fragments.get(line);
            if (at) accept(at.motion!, 0, through ? 0 : undefined);
        }
        for (const fragment of fragments.values()) {
            const motion = fragment.motion!;
            // 取过附件段的段两轴都有锚（见 draw）
            if (!fragment.inputs) {
                motion.x ??= all.x;
                motion.y ??= all.y;
            }
            motion.seen = scopes;
        }
    }

    /** 按完成顺序绘制一段：它取过的段此时都已有最终位移与来源 */
    function draw(fragment: Fragment) {
        const { binding, line, track, motion } = fragment;
        const { domain } = binding.plan!;
        const geometry = fragment.geometry!;
        if (!motion) {
            fragment.geometry = translateGeometry(geometry, domain.left(), domain.axisOf(line, track), line);
            return;
        }
        for (const input of fragment.inputs ?? NONE) {
            const moved = input.motion;
            let x = moved?.x ?? 0, y = moved?.y ?? 0;
            // 子域的段以块为参照，块随复合体及其外层在本域里的平移移动；静止的子域没有锚，只随块移动
            const inner = input.binding.plan!.domain;
            if (inner !== domain) {
                const offset = displacementOf(inner.owner, domain.owner);
                x += offset.x;
                y += offset.y;
            }
            accept(motion, x, y, moved?.bent);
        }
        const { x = 0, y = 0 } = motion;
        let remeasured: AttachmentGeometry | undefined;
        if (motion.bent) {
            // 首测的取用决定重测；重测记下最终的取用，自身平移与传给下游的来源都按它
            fragment.inputs = undefined;
            remeasured = domain.measure(fragment, { x, y });
        }
        let own = ORIGIN;
        const base = motion.seen;
        if (base) {
            // 附件自身声明、最终读到的对象都没带着的平移；带着的来源连同自身声明的传给读它的段
            let carried: Set<object> | undefined;
            for (const input of fragment.inputs ?? NONE) {
                for (const scope of input.motion!.seen!) if (!base.has(scope)) (carried ??= new Set(base)).add(scope);
            }
            const seen = carried ?? base;
            const declared = movesOf(binding.attachment);
            let dx = 0, dy = 0;
            for (const move of declared) {
                if (seen.has(move.scope)) continue;
                dx += move.x;
                dy += move.y;
            }
            own = { x: dx, y: dy };
            motion.seen = declared.length ? new Set([...seen, ...declared.map(move => move.scope)]) : seen;
        }
        fragment.geometry = remeasured
            ? translateGeometry(remeasured, own.x, own.y, line)
            : translateGeometry(geometry, domain.left() + x + own.x, domain.axisOf(line, track) + y + own.y, line);
        motion.x = x + own.x;
        motion.y = y + own.y;
    }

    return {
        /** 准备主体（见 LayoutPrepareContext.prepareHost）：以它为端点的附件按登记顺序为它预留 */
        prepareHost: (host: LayoutHost, context: LayoutPrepareContext, line?: LineView) => prepareLayoutHost(host, context, query, reserves.get(host.node), line),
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
        const { regions, paint } = plan.fragments.values().next().value!.geometry!;
        return { kind, layer, sourceSpan, regions, paint };
    }
    const drawn = plan ? [...plan.fragments.values()].sort((a, b) => a.line - b.line).map(fragment => fragment.geometry!) : [];
    return {
        kind, layer, sourceSpan,
        regions: drawn.flatMap(geometry => geometry.regions),
        paint(painter) { for (const geometry of drawn) geometry.paint(painter); },
    };
}

/** 读项按身份判别一次：节点、本轮会画的附件、本域的行视图、带轨的行结构；登记了却不画的附件不是读项，没登记的与认不出的在本域之外 */
function decode(binding: Binding, items: readonly AttachmentRead[], views: readonly LineView[], bindings: ReadonlyMap<LayoutAttachment, Binding>): Reads {
    const nodes: TemporalNodeBase[] = [];
    const edges: Edge[] = [];
    const lines: number[] = [];
    const deps: Binding[] = [];
    let outside = false;
    // 读取结果可以是稀疏数组（如 lines.map），跳过空位
    for (const item of items) {
        if (!item) continue;
        if (item instanceof TemporalNodeBase) nodes.push(item);
        else if (isLayoutAttachment(item)) {
            const dependency = bindings.get(item);
            if (!dependency) outside = true;
            else if (dependency.painter.createGeometry) deps.push(dependency);
        } else if (views[(item as LineView).index] === item) lines.push((item as LineView).index);
        else if ((item as Edge).track instanceof Track && typeof (item as Edge).line === "number") edges.push(item as Edge);
        else outside = true;
    }
    return { binding, nodes, edges, lines, deps, outside, local: undefined };
}

/** 缺省读集是端点；相邻两个端点跨行时再读所跨各行的行结构，较晚一行在较晚端点的轨上，其余在较早端点的轨上 */
function endPointsOf({ endPoints = [] }: LayoutAttachment, lineOf: (node: TemporalNodeBase) => number): readonly AttachmentRead[] {
    let reads: AttachmentRead[] | undefined;
    for (let i = 1; i < endPoints.length; i++) {
        let [early, late] = [endPoints[i - 1], endPoints[i]];
        let [first, last] = [lineOf(early), lineOf(late)];
        if (first === last) continue;
        if (first > last) [early, late, first, last] = [late, early, last, first];
        reads ??= [...endPoints];
        for (let line = first; line <= last; line++) reads.push({ line, track: (line === last ? late : early).track });
    }
    return reads ?? endPoints;
}

/** outer 是 track 自己或它的祖先 */
function under(outer: Track, track: Track) {
    for (let lane: Track | null = track; lane; lane = lane.parent) if (lane === outer) return true;
    return false;
}

/** 两条轨最近的公共祖先 */
function common(left: Track, right: Track) {
    let lane = left;
    while (!under(lane, right)) lane = lane.parent!;
    return lane;
}

/** inner 段的框架在 outer 段的框架之内 */
const inside = (inner: Fragment, outer: Fragment) =>
    outer.tier === ROW ? inner.tier === ROW && inner.track === outer.track : under(outer.track, inner.track);

/** 节点连同所在各层复合体（放置时带动成员）声明的平移之和，算到 until 之内；给出 scopes 时顺带收下平移来源 */
function displacementOf(node: TemporalNodeBase | undefined, until: TemporalNodeBase | undefined, scopes?: Set<object>): LayoutPoint {
    let x = 0, y = 0;
    for (let at = node; at && at !== until; at = at.foldedInto) {
        if (!at.visual) continue;
        for (const move of movesOf(at)) {
            scopes?.add(move.scope);
            x += move.x;
            y += move.y;
        }
    }
    return { x, y };
}

/** 并入一个锚；bent 表示它来自重测过的段 */
function accept(motion: Motion, x: number | undefined, y: number | undefined, bent = false) {
    if (bent || x !== undefined && motion.x !== undefined && x !== motion.x || y !== undefined && motion.y !== undefined && y !== motion.y) motion.bent = true;
    if (x !== undefined) motion.x = nearest(motion.x, x);
    if (y !== undefined) motion.y = nearest(motion.y, y);
}

/** 两个位移里最接近 0 的：区间 [min, max] 里离 0 最近的点 */
const nearest = (a: number | undefined, b: number) => a === undefined ? b : a > 0 && b > 0 ? Math.min(a, b) : a < 0 && b < 0 ? Math.max(a, b) : 0;

function shiftRegions(regions: readonly LayoutRegion[], dx: number, dy: number): readonly LayoutRegion[] {
    return dx || dy ? regions.map(region => shifted(region, dx, dy, region.line)) : regions;
}

/** 平移后的区域，只带 LayoutRegion 的字段 */
function shifted({ x, y, w, h, sourceSpan }: LayoutRegion, dx: number, dy: number, line: number | undefined): LayoutRegion {
    const region: LayoutRegion = { x: x + dx, y: y + dy, w, h };
    if (line !== undefined) region.line = line;
    if (sourceSpan) region.sourceSpan = sourceSpan;
    return region;
}

/** 几何的副本整体平移，区域记下所在的谱面行 */
function translateGeometry(geometry: AttachmentGeometry, dx: number, dy: number, line: number): AttachmentGeometry {
    return {
        regions: geometry.regions.map(region => shifted(region, dx, dy, line)),
        // attachment 的绘制大多用闭包保存几何，只能代理 painter
        paint: dx || dy ? painter => geometry.paint(new TranslatingPainter(painter, dx, dy)) : painter => geometry.paint(painter),
    };
}

/** 施加后置平移：外层先平移，复合体带动成员，成员再叠加自己的平移 */
function displace(hosts: readonly LayoutHost[]) {
    const depth = ({ node }: LayoutHost) => {
        let depth = 0;
        for (let at = node.foldedInto; at; at = at.foldedInto) depth++;
        return depth;
    };
    for (const host of hosts.length > 1 ? [...hosts].sort((a, b) => depth(a) - depth(b)) : hosts) {
        for (const { x, y } of movesOf(host.node)) {
            host.box.x += x;
            host.box.y += y;
        }
        placeMembers(host);
    }
}
