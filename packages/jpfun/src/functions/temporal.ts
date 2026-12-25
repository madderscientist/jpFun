/**
 * 时间线事件的基类
 * 由 AST 产生，跨越 lowering / layout / playback 三个阶段
 */
import { ASTFunctionNode, type ASTNodeBase } from "./ASTtypes.js";
import { Fraction } from "../fraction.js";
import type {
    LayoutHost,
    LayoutContext,
    LayoutPrepareContext,
    LineView,
    TimeLineEvent,
} from "../layout/types.js";
import type { Track } from "../lowering/track.js";
import type { LineGap, PageStart } from "../layout/page.js";
import type { AccidentalMemory } from "../lowering/accidentalMemory.js";
import type { PlaybackEmitter, PlaybackState } from "../playback/types.js";
import type { Painter } from "../render/types.js";

/**
 * 沿记谱顺序流动的时间状态
 */
export interface TimeState {
    keySignature: string;
    /** 小节内变音记忆。系统字段，由 solidifyColumns 创建，任何时刻都能直接读写 */
    accidentals: AccidentalMemory;
    /** 当前小节时长（QN）；尚无显式拍号或散板时为 undefined */
    meter?: Fraction;
    [key: string]: any;
    /** 按生效顺序访问折叠成员 */
    visit(node: TemporalNodeBase): Fraction | void;
}
export const DEFAULT_BPM = 120;
export const DEFAULT_VELOCITY = 80;
export const DEFAULT_TONALITY = "C4";
export const DEFAULT_PROGRAM = 0;

/** 每个事件的可选语义声明；核心字段与函数私有的 @ 键分开 */
export interface TemporalAddon {
    /** 同列只切一次：有页首取最后一条，否则行距 gap/minGap（px）分别取最大值。同轨连续边界分别执行。 */
    breakBefore?: PageStart | LineGap;
    [key: `@${string}`]: unknown;
}

/** 时间对齐点（小节线）；必须是最小值，最先出队 */
export const MERGE_KEY_ANCHOR = -Infinity;
export const MERGE_KEY_PROGRAM = -4;
export const MERGE_KEY_BREAK = -3;
export const MERGE_KEY_VOICE = -2;
// [0, 1) 留给独占列，行内记号按组对齐，先于休止和音符出队
export const MERGE_KEY_TEXT = 1;
export const MERGE_KEY_SYMBOL = 2;
export const MERGE_KEY_TEMPO = 3;
export const MERGE_KEY_TONALITY = 4;
export const MERGE_KEY_METER = 5;
export const MERGE_KEY_FLOW = 6;
/** 整小节休止在 onTimeState 中确定时值，同列只插入一次 */
export const MERGE_KEY_INSERTION = 7;
/** 音符和增时线共用的节奏位置 */
export const MERGE_KEY_DEFAULT = Infinity;

/**
 * 时间事件的可选主体声明。复合记号用 mainMembers 指出直接主体，叶子用 noteRole 声明自身角色
 * noteMembers 沿主体逐层展开，例如 @up(-, @text(A)) 只取增时线，@grace(1, 2) 只取主音 1
 *
 * 新增或替换记号时，主体关系只需在记号自身定义一次，避免各处按函数名或内部字段分别推断
 * 各功能共享展开规则，各自决定如何使用主体。震音选择起音，整小节休止检查后续增时线，滑音查找音高，五线谱组织符头
 */
export interface NoteSource {
    /** 叶子声明发声起音、无声占位或延续前音，遍历到此为止 */
    readonly noteRole?: "attack" | "silent" | "sustain";
    /** 返回直接折叠到自身的主体。可代主体发音或用 emitter.play 委托发音，附属音由独立子项发布 */
    mainMembers?(): readonly TemporalNodeBase[];
}

/** 
 * 时间线事件
 * 
 * 由 AST 节点在 lowering 阶段产生，负责得到时间、设置布局参数
 */
export class TemporalNodeBase implements TimeLineEvent {
    // 下面这批字段统一由 LoweringContext.appendEvents 原地补全

    // 横向 layout 要用的三个属性
    /** 起始时间：从乐谱开头算起的记谱时间（不展开反复），单位 QN（四分音符为 1） */
    readonly t = new Fraction();
    /** 持续时长，单位 QN；小节线、换行、标注等不占时值的事件为 0 */
    readonly T = new Fraction();
    track!: Track;  // 所在的纵向音轨；同轨判断使用引用相等

    ast!: ASTNodeBase;  // 对应的 AST 节点
    order!: number;     // 事件创建序号，作为id。可用于区分同时发生的父子、排序同一时刻发生的事件
    addon?: TemporalAddon; // 仅在存在语义声明时创建，比如换行或 div 和 dot 的数目

    /**
     * 时间列合并组：同一时刻 mergeKey 相等的事件归并成一列
     *
     * 缺省按 order 映射到 [0, 1)，各自独占一列。需要合列时显式指定相同的共享键
     * 同刻只比较各分支当前的队首，键越小越先出队
     */
    mergeKey!: number;

    /**
     * 被折叠进哪个宿主的盒子（由宿主自己设置）
     *
     * 折叠成员不进入全局 columns，在时间流里没有独立位置，
     * 按全局事件工作的消费者可以沿链上溯到宿主。
     */
    foldedInto?: TemporalNodeBase;

    /** 沿 foldedInto 上溯到最外层宿主（未折叠时返回自身） */
    get rootHost(): TemporalNodeBase {
        let host: TemporalNodeBase = this;
        while (host.foldedInto) host = host.foldedInto;
        return host;
    }

    /**
     * 绘制分组的语义类型，渲染器据此输出 `<g data-kind>`；空串表示不开组。
     *
     * 缺省取来源函数的主名，同一函数生成的对象画法不同时由子类覆盖。
     */
    get kind(): string {
        return this.ast instanceof ASTFunctionNode ? this.ast.callName : "";
    }

    /**
     * 实现了 prepareLayout 的节点才进入视觉布局
     * 节点本身不持有几何：每次排版由引擎为它新建 LayoutHost，节点作为缺省画法填写它
     */
    get visual(): boolean {
        return this.prepareLayout !== undefined;
    }

    /**
     * 时间状态 修改&冻结 入口
     * 当前列定位后固化状态；偏移仅支持非负值，整列取最大值累加到后续列
     */
    onTimeState?(state: TimeState): Fraction | void;

    /** 每次编译播放计划时按谱面起点执行一次，先于反复展开 */
    onPlaybackState?(state: PlaybackState): void;
    /** 把已固化的音乐语义声明为播放事件；不执行实时播放 */
    emitPlayback?(emitter: PlaybackEmitter): void;
    /** 给自己所在的时间列贴播放标记，供控制流游标查询 */
    playbackMarks?(): readonly string[];
    /** 借时成员的实际发声时长，T 保留书写时值 */
    declare playDuration?: Fraction;

    // 可见节点的缺省画法（HostPainter），生命周期与约束见 HostPainter；host 是本轮排版的主体
    prepareLayout?(host: LayoutHost, context: LayoutPrepareContext): void;
    prepareHorizontal?(host: LayoutHost, line: LineView, context: LayoutContext): void;
    paint?(host: LayoutHost, painter: Painter): void;
}

/** 收集主体叶子，包装器由内向外记录。保留未声明角色的占时叶子供调用方定位诊断 */
export function noteMembers(root: TemporalNodeBase, wrappers?: Set<TemporalNodeBase>) {
    const notes: (TemporalNodeBase & NoteSource)[] = [];
    function visit(node: TemporalNodeBase & NoteSource) {
        if (node.noteRole) notes.push(node);
        else if (typeof node.mainMembers === "function") {
            const start = notes.length;
            for (const child of node.mainMembers()) {
                if (child.foldedInto === node) visit(child);
            }
            if (notes.length > start) wrappers?.add(node);
        } else if (!node.T.isZero()) {
            notes.push(node);
        }
    }
    visit(root);
    return notes;
}

/** 可见函数在当前轨道上的实际 px 字号；没有字号的节点为 0 */
export function sizeOf({ ast, track }: TemporalNodeBase): number {
    const { size = 0 } = ast as { size?: number };
    return size * (track?.scale ?? 1);
}
