import { Diagnostic } from "../diagnostic.js";
import { Fraction } from "../fraction.js";
import type { ASTNodeBase } from "../functions/ASTtypes.js";
import { DEFAULT_TONALITY, MERGE_KEY_ANCHOR, type TemporalNodeBase, type TimeState } from "../functions/temporal.js";
import { AccidentalMemory } from "./accidentalMemory.js";
import type {
    LoweringFinalizer,
    LoweringGroup,
    LoweringAttachment,
    LoweringResult,
} from "./types.js";
import { Track } from "./track.js";

/**
 * 把 AST 展开并固化为时间列和 attachment
 *
 * 标准用法：
 * 1. 创建 LoweringContext
 * 2. 调用 lowerDocument(root)，得到 LoweringResult
 * 3. 把结果交给 layoutDocument
 *
 * 大多数 AST 函数通过以下入口参与 lowering（按时间顺序）：
 * - [hook] loweringEnter/loweringExit：进入或离开节点时生成 TemporalNode、管理作用域
 * - [API] LoweringContext.beginLoweringGroup/endLoweringGroup：通常在 enter/exit 中被调用，以栈方式观察当前子树产生的 TemporalNode 和 attachment
 * - [API] LoweringContext.addAttachment：注册不推进时间的附属对象；当前外层分组会收到该对象
 * - [API] LoweringContext.deferFinalize：在 enter/exit 中按需登记本轮收尾回调，支持通过 order 指定执行优先级
 * - [config] timeFlowModel：声明子节点按 sequence 或 parallel 推进时间；parallel 还要声明音轨复用键与纵向排列策略
 * - [hook] Temporal.onTimeState：锚点归并后固化调性、时值等状态
 */
/** 文档级时间事件观察者（复用于 LoweringContext 内部登记，不额外暴露公开接口） */
type TemporalObserver = Required<Pick<LoweringGroup, "onTemporal">>;
type AttachmentMembers = (attachment: LoweringAttachment) => readonly TemporalNodeBase[] | undefined;

interface LoweringScope {
    /** 折叠隔离域身份（每次进入 isolateFromLoweringGroups 生成独立 symbol） */
    id: symbol;
    /** 当前递归路径上正在收集成员的分组栈，由 beginLoweringGroup/endLoweringGroup 维护 */
    groups: {
        owner: ASTNodeBase;  // 用于验证分组严格按栈顺序结束
        group: LoweringGroup;
        firstOrder: number;  // 分组开始时下一个事件的序号
    }[];
    parent?: LoweringScope;
    expose?: AttachmentMembers;
}

export class LoweringContext {
    private activeFinalizers = new Map<LoweringFinalizer, number>();
    private forks = new Map<TemporalNodeBase, Track[]>();
    private cnt = 0;  // 生成唯一id的计数器
    private usedTracks = new Set<Track>();
    private temporalObservers?: Map<Function, TemporalObserver>;
    private currentScope: LoweringScope = { id: Symbol(), groups: [] };

    /** 不推进时间的附属对象 */
    private attachments: LoweringAttachment[] = [];

    /**
     * 一个 AST 节点可能不产生 temporal，也可能产生多个 temporal
     * 不包含子节点的 TemporalNode
     */
    private astToTemporal = new Map<ASTNodeBase, TemporalNodeBase[]>();

    /** 收集本轮 lowering 产生的诊断信息 */
    diagnostics: Diagnostic[] = [];

    /**
     * 完整 lowering 入口
     *
     * 每次调用都会重置本轮产生的数据，可以复用同一个 LoweringContext
     */
    lowerDocument(node: ASTNodeBase, diagnostics: Diagnostic[] = []): LoweringResult {
        this.cnt = 0;
        this.usedTracks.clear();
        this.activeFinalizers.clear();
        this.forks = new Map();
        this.temporalObservers = undefined;
        this.currentScope = { id: Symbol(), groups: [] };
        this.attachments = [];
        this.astToTemporal = new Map();
        this.diagnostics = diagnostics;

        const rootTrack = new Track();
        const duration = new Fraction();
        const columns = this.trackedEvents(node, duration, rootTrack);
        const timeOrder: TemporalNodeBase[] = [];
        this.solidifyColumns(columns, duration, timeOrder);
        if (this.currentScope.groups.length > 0)
            throw new Error("Lowering groups must be closed before post-processing");
        const result: LoweringResult = {
            diagnostics: this.diagnostics,
            columns,
            timeOrder,
            forks: this.forks,
            attachments: this.attachments,
            astToTemporal: this.astToTemporal,
            duration,
            rootTrack,
            tracks: [...this.usedTracks],
        };
        // 按显式 order 升序执行本轮登记的收尾回调
        const scheduled = [...this.activeFinalizers].sort((left, right) => left[1] - right[1]);
        for (const [finalize] of scheduled) finalize(result);
        return result;
    }

    /**
     * 固化时间状态和最终时长
     */
    private solidifyColumns(columns: TimeColumn[], duration: Fraction, timeOrder: TemporalNodeBase[]) {
        const state: TimeState = {
            keySignature: DEFAULT_TONALITY,
            accidentals: new AccidentalMemory(),
            visit(node) {
                if (node.foldedInto) node.t.copyFrom(node.foldedInto.t);
                timeOrder.push(node);
                return node.onTimeState?.(state);
            },
        };
        const timeOffset = new Fraction();
        const end = new Fraction();
        for (const column of columns) {
            if (!timeOffset.isZero()) column.shiftTime(timeOffset);
            let insertion: Fraction | undefined;
            for (let i = 0; i < column.length; i++) {
                const node = column[i];
                const offset = state.visit(node);
                if (offset && offset.compare(insertion ?? 0) > 0) insertion = offset;
                if (!offset && timeOffset.isZero()) continue;
                // 插入时长只会推迟终点，沿途更新即可
                end.copyFrom(node.t).add(node.T);
                if (end.compare(duration) > 0) duration.copyFrom(end);
            }
            // 整列登记完再按时间先后结算变音，同一时刻的音互不影响
            state.accidentals.commit();
            // 同列声部一起开始，只在整列固化后累加一次偏移
            if (insertion) timeOffset.add(insertion);
        }
    }

    /**
     * 开始一个 lowering 分组作用域
     * group 可以观察当前子树产生的 TemporalNode 和 attachment
     */
    beginLoweringGroup(
        owner: ASTNodeBase,
        group: LoweringGroup,
    ) {
        this.currentScope.groups.push({ owner, group, firstOrder: this.cnt });
    }

    /**
     * 结束最近的分组并返回它
     * 调用方可在退出分组后按需注册自身 attachment，天然实现由内向外计算边界
     */
    endLoweringGroup<T extends LoweringGroup = LoweringGroup>(owner: ASTNodeBase): T {
        const active = this.currentScope.groups.pop();
        if (!active) throw new Error("No active lowering group to end");
        if (active.owner !== owner) throw new Error("Lowering groups must end in reverse order");
        return active.group as T;
    }

    /** 登记本轮需要执行的收尾回调；order 越小越先执行，默认 0 */
    deferFinalize(finalize: LoweringFinalizer, order = 0) {
        const current = this.activeFinalizers.get(finalize);
        if (current === undefined || order < current) {
            this.activeFinalizers.set(finalize, order);
        }
    }

    /** 当前隔离域身份；与 track 组合即可把折叠内部事件与外层同轨隔离 */
    get scope(): symbol { return this.currentScope.id; }

    /** 按 factory 获取或懒创建本轮文档级时间事件观察者，随每次 lowerDocument 重置 */
    useTemporalObserver<T extends TemporalObserver>(factory: (ctx: LoweringContext) => T): T {
        const map = this.temporalObservers ??= new Map();
        const existing = map.get(factory);
        if (existing) return existing as T;
        const observer = factory(this);
        map.set(factory, observer);
        return observer;
    }

    /**
     * 注册不推进时间的附属对象
     * 被 tie、beam、box 等函数使用
     */
    addAttachment(attachment: LoweringAttachment) {
        this.attachments.push(attachment);
        // 由内向外通知。分组尚未结束，只需比较它的起点与附件所需的最早事件
        let earliest = this.cnt;
        for (let scope: LoweringScope | undefined = this.currentScope; scope; scope = scope.parent) {
            const { groups } = scope;
            for (let i = groups.length - 1; i >= 0; i--) {
                const { group, firstOrder } = groups[i];
                if (firstOrder <= earliest) group.onAttachment?.(attachment);
            }
            const members = scope.expose?.(attachment);
            if (!members) break;
            for (const node of members) earliest = Math.min(earliest, node.order);
        }
    }

    /** 查询 AST 自己产生的 temporal；是否沿 foldedInto 投影由调用者决定 */
    getTemporalNodes(ast: ASTNodeBase): readonly TemporalNodeBase[] {
        return this.astToTemporal.get(ast) ?? [];
    }

    /**
     * 隔离成员事件和配对作用域。附件默认也隔离
     * expose 返回一组事件时，覆盖它们的外层分组也能观察到该附件；返回 undefined 则止于当前作用域
     *
     * 复合节点把子树折叠成一个符号时，成员不是外层分组的成员，宿主才是。
     * 否则 voice 的歌词按下标配对时，一个和弦会占掉成员数加一个槽位，
     * 而这些槽位都在同一个 x 上，后面的音符全部对不上歌词。
     */
    isolateFromLoweringGroups<T>(run: () => T, expose?: AttachmentMembers): T {
        const parent = this.currentScope;
        this.currentScope = { id: Symbol(), groups: [], parent, expose };
        try {
            return run();
        } finally {
            this.currentScope = parent;
        }
    }

    /**
     * 递归展开一棵子树，得到它的时间列与结束时间
     * @param timeOffset 当前节点的时间偏移量（单位QN） 由父节点传入，会被原地修改
     * @param track 当前所在的纵向音轨
     * @param columns 当前时间列数组，会被原地修改
     */
    trackedEvents(
        node: ASTNodeBase,
        timeOffset: Fraction,
        track: Track,
        columns: TimeColumn[] = [],
    ): TimeColumn[] {
        this.appendEvents(
            node.loweringEnter(this, track),
            node, timeOffset,
            track, columns,
        );

        // 处理子元素
        const model = node.timeFlowModel(this);
        if (model) {
            switch (model.mode) {
                case "sequence": {
                    for (const c of model.children) {
                        this.trackedEvents(c, timeOffset, track, columns);
                    }
                } break;
                case "parallel": {
                    // 具体函数只声明音轨复用方式和纵向排列策略
                    const { tracks: spec, children, memberOffset = 0 } = model;
                    const { hostIndex = 0 } = spec;
                    const count = hostIndex === null ? children.length : children.length - 1;
                    const group = track.group(spec, memberOffset + count);

                    const branches: TimeColumn[][] = [];
                    const ends: Fraction[] = [];
                    const forks: Track[] = [];
                    for (let i = 0, member = memberOffset; i < children.length; i++) {
                        const c = children[i];
                        // 宿主成员就地留在当前轨，其余成员按书写顺序拿分支音轨
                        const branchTrack = i === hostIndex ? track : group.members[member++];
                        const fresh = branchTrack !== track && !this.usedTracks.has(branchTrack);
                        // 每个分支从头开始
                        const branchTime = timeOffset.clone();
                        const branch = this.trackedEvents(c, branchTime, branchTrack);
                        if (branch.length === 0) {
                            this.diagnostics.push(Diagnostic.warning.ZeroTimeTrack(c.sourceSpan, i + 1));
                            continue;
                        }
                        branches.push(branch);
                        ends.push(branchTime);
                        if (fresh) forks.push(branchTrack);
                    }
                    // 归并 局部归并以限制对齐作用域
                    const first = columns.length;
                    const end = LoweringContext.anchorAlign(branches, ends, columns);
                    if (forks.length) {
                        // 先分叉再处理各声部的首个记号，嵌套分叉从外到内
                        const head = columns[first][0];
                        this.forks.set(head, forks.concat(this.forks.get(head) ?? []));
                    }
                    if (end && end.compare(timeOffset) > 0) timeOffset.copyFrom(end);
                } break;
            }
        }
        this.appendEvents(
            node.loweringExit(this, track, timeOffset),
            node, timeOffset,
            track, columns,
        );
        return columns;
    }

    /**
     * 将 hook 返回的事件规范化、加入索引与分组，再追加到时间列
     * 原地修改 timeOffset
     */
    private appendEvents(
        events: Iterable<TemporalNodeBase>,
        owner: ASTNodeBase,
        timeOffset: Fraction,
        track: Track,
        columns: TimeColumn[],
    ) {
        // 由于大部分时候不会有事件，所以延迟创建
        let eventEnd: Fraction | undefined;
        for (const event of events) {
            event.t.add(timeOffset);
            this.usedTracks.add(track);
            event.track = track;
            event.ast ??= owner;
            event.order = this.cnt++;
            event.mergeKey ??= event.order / (Number.MAX_SAFE_INTEGER + 1); // 默认为独立成列，用 order 保证唯一性。除以 2^53，精确映射到 [0, 1)
            // 记录 AST->TemporalNode 的映射
            const indexed = this.astToTemporal.get(event.ast);
            if (indexed) indexed.push(event);
            else this.astToTemporal.set(event.ast, [event]);
            if (this.temporalObservers) {
                for (const observer of this.temporalObservers.values()) observer.onTemporal(event);
            }
            const { groups } = this.currentScope;
            for (let i = groups.length - 1; i >= 0; i--) {
                groups[i].group.onTemporal?.(event);
            }
            const end = (eventEnd ??= new Fraction()).copyFrom(event.t).add(event.T);
            if (end.compare(timeOffset) > 0) timeOffset.copyFrom(end);
            columns.push(new TimeColumn(event));
        }
    }

    /**
     * 多轨时间上的 ANCHOR 对齐形成列，被 trackedEvents 在中间使用。会修改时间
     * @param tracks 多个非空的 trackedEvents 结果
     * @param ends 各轨道的结束时刻，会被原地平移
     * @param result 锚点对齐后的列追加到这里，多轨道相同时间的会被合并为一个列
     * @returns 对齐后最晚的轨道结束时刻；没有轨道时为 undefined
     */
    private static anchorAlign(tracks: TimeColumn[][], ends: Fraction[], result: TimeColumn[]): Fraction | undefined {
        const l = tracks.length;
        if (l <= 1) {
            if (l === 1) for (const column of tracks[0]) result.push(column);
            return ends[0];
        }

        // 归并多个轨道
        const p = new Uint32Array(l);   // 当前指向第几个
        const dt = Array.from({ length: l }, () => new Fraction()); // 每个轨道的偏移量
        const anchorBuffer: heapItem[] = [];
        // 已排完轨道的最晚终点：没有后续锚点的轨道会先排完，锚点要落在它们结束之后
        const end = new Fraction();
        const heap = new HeapSort(l); // 保证每个轨在堆里最多一个
        for (let i = 0; i < l; i++) heap.push({ e: tracks[i][0], i });

        const fetchNext = (i: number) => {
            const e = tracks[i][++p[i]];
            if (e) {
                if (!dt[i].isZero()) e.shiftTime(dt[i]);
                heap.push({ e, i });
            } else if (ends[i].add(dt[i]).compare(end) > 0) {
                // 排完时平移量已定，平移后的终点就是原终点加平移量
                end.copyFrom(ends[i]);
            }
        }

        while (true) {
            const front = heap.pop();
            if (front === void 0) {
                if (anchorBuffer.length === 0) break;   // 都完了

                // 有锚点的轨道已全部停在锚点，其余轨道已排完
                const maxT = end.clone();
                for (const { e } of anchorBuffer) if (e.t.compare(maxT) > 0) maxT.copyFrom(e.t);
                const container = anchorBuffer[0].e;
                for (const { e, i } of anchorBuffer) {
                    if (e !== container) container.append(e);
                    dt[i].add(maxT).sub(e.t);
                    fetchNext(i);
                }
                anchorBuffer.length = 0;
                container.t = maxT;
                container.sort((a, b) => a.order - b.order);    // 保证同一列的顺序和原来一致; 插入顺序和原来的时间有关
                result.push(container);
                continue;
            }
            if (front.e.mergeKey === MERGE_KEY_ANCHOR) {
                // 进入缓冲区 不补充本track的下一个元素
                anchorBuffer.push(front);
                continue;
            }
            // 找同时刻的同组
            const consumed = [front.i];
            while (true) {
                const f = heap.front();
                // 堆序保证同组相邻，遇到别的组即说明本组已取完
                if (!f || !f.e.t.equals(front.e.t) || f.e.mergeKey !== front.e.mergeKey) break;
                heap.pop();
                front.e.append(f.e);
                consumed.push(f.i);
            }
            result.push(front.e);
            // 最后再加新的，使得只合并每个轨道最前面的，防止把后面同时刻的都合并了
            for (const i of consumed) fetchNext(i);
        } return end;
    }
}

/**
 * 全局时间列：同一时刻且 mergeKey 相等的事件归并成一列
 *
 * 子类实例的原型不是 Array.prototype，V8 的 for...of、展开、push、some 等数组内建对它都走慢路径；
 * 逐列遍历的热路径改用下标读写。
 */
export class TimeColumn extends Array<TemporalNodeBase> {
    // map/filter/slice 默认会用本类重建，而构造器会把长度当事件用；统一退回普通数组
    static get [Symbol.species]() { return Array; }

    readonly mergeKey: number;

    constructor(n: TemporalNodeBase) {
        super(1);
        this.mergeKey = n.mergeKey;
        this[0] = n;
    }

    get t() {
        return this[0].t;
    }
    set t(value: Fraction) {
        for (let i = 0; i < this.length; i++) this[i].t.copyFrom(value);
    }

    shiftTime(offset: Fraction) {
        for (let i = 0; i < this.length; i++) this[i].t.add(offset);
    }

    /** 合列：把另一列的事件追加到本列 */
    append(other: TimeColumn) {
        for (let i = 0; i < other.length; i++) this[this.length] = other[i];
    }
}

interface heapItem {
    e: TimeColumn,
    i: number,  // 轨道索引
}

function heapItemCmp(a: heapItem, b: heapItem) {
    const timeOrder = a.e.t.compare(b.e.t);
    if (timeOrder !== 0) return timeOrder;
    // 有无穷所以不能直接减
    if (a.e.mergeKey !== b.e.mergeKey) return a.e.mergeKey < b.e.mergeKey ? -1 : 1;
    return a.i - b.i;
}
// 最小堆
class HeapSort extends Array<heapItem> {
    validLen: number = 0;
    constructor(n: number) {
        super(n);
    }
    front(): heapItem | undefined {
        if (this.validLen === 0) return void 0;
        return this[0];
    }
    push(item: heapItem) {
        this[this.validLen] = item;
        this.up(this.validLen++);
        return this.validLen;
    }
    pop(): heapItem | undefined {
        if (this.validLen === 0) return void 0;
        const item = this[0];
        this[0] = this[--this.validLen];
        this[this.validLen] = void 0 as any;
        this.down(0);
        return item;
    }
    up(i: number) {
        const item = this[i];
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heapItemCmp(item, this[parent]) >= 0) break;
            this[i] = this[parent];
            i = parent;
        } this[i] = item;
    }
    down(i: number) {
        const item = this[i];
        while (true) {
            let left = (i << 1) + 1;
            let right = left + 1;
            if (left >= this.validLen) break;
            let minChild = left;
            if (right < this.validLen && heapItemCmp(this[right], this[left]) < 0) minChild = right;
            if (heapItemCmp(this[minChild], item) >= 0) break;
            this[i] = this[minChild];
            i = minChild;
        } this[i] = item;
    }
}