/**
 * 时间线事件的基类
 * 由 AST 产生，跨越 lowering / layout / playback 三个阶段
 */
import { ASTFunctionNode, type ASTNodeBase } from "./ASTtypes.js";
import { Fraction } from "../fraction.js";
import type {
    LayoutHost,
    LayoutPoint,
    LayoutPrepareContext,
    HorizontalLineView,
    TimeLineEvent,
} from "../layout/types.js";
import type { Track } from "../lowering/track.js";
import type { LineGap, PageStart } from "../layout/page.js";
import type { AccidentalMemory } from "../lowering/accidentalMemory.js";
import type { PlaybackEmitter, PlaybackState } from "../playback/types.js";
import type { Painter } from "../render/types.js";

/**
 * 沿记谱顺序流动的时间状态
 *
 * 速度、力度、调性、音色是系统级字段：有确定的类型和初值，任何时刻都能直接读，不用写兼容分支。
 * 拍号仅在显式设置后有值；其余自定义键由具体函数约定，核心不认识。
 *
 * velocity 和 program 按音轨各自流动，新音轨继承分叉处父轨的值；其余键整篇共享。
 */
export interface TimeState {
    bpm: number;
    velocity: number;
    keySignature: string;
    program: number;
    /** 小节内变音记忆。系统字段，由 solidifyColumns 创建，任何时刻都能直接读写 */
    accidentals: AccidentalMemory;
    /** 当前小节时长（QN）；尚无显式拍号或散板时为 undefined */
    meter?: Fraction;
    /** 当前可输出的拍号；尚无显式拍号或散板时为 undefined */
    timeSignature?: { readonly numerator: number; readonly denominator: number };
    [key: string]: any;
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
/** 普通事件的公共组 */
export const MERGE_KEY_DEFAULT = Infinity;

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
     * 缺省取事件自身的 order，因而互不相等、各自独占一列；需要合并的显式取相同的值。
     * 数值同时决定同时刻的列先后，越小越靠左。已占用的共享常量：-1 换行/换页，-2 声部名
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
     * 后置平移：在 lowering 阶段声明，引擎在占用测量后叠加到 box 上并再次调用 onPlaced，不参与占用求解
     * 折叠成员经复合体的 onPlaced 跟随外层平移，再叠加自己的平移
     */
    declare placementOffset?: LayoutPoint;

    /**
     * 时间状态 修改&冻结 入口
     * 当前列定位后固化状态；偏移仅支持非负值，整列取最大值累加到后续列
     */
    onTimeState?(state: TimeState): Fraction | void;

    /** 把已固化的音乐语义声明为播放事件；不执行实时播放 */
    emitPlayback?(emitter: PlaybackEmitter): void;
    /** 给自己所在的时间列贴播放标记，供控制流游标查询 */
    playbackMarks?(): readonly string[];
    /** 向播放系统告知自己这个记谱位置上的力度、音色等状态 */
    playbackState?: PlaybackState;

    // 可见节点的缺省画法（HostPainter），生命周期与约束见 HostPainter；host 是本轮排版的主体
    prepareLayout?(host: LayoutHost, context: LayoutPrepareContext): void;
    finalizeLayout?(host: LayoutHost, context: LayoutPrepareContext): void;
    prepareHorizontal?(host: LayoutHost, line: HorizontalLineView, context: LayoutPrepareContext): void;
    onPlaced?(host: LayoutHost): void;
    paint?(host: LayoutHost, painter: Painter): void;
}

/** 可见函数在 parse 时冻结的 px 字号；没有字号的节点为 0 */
export function sizeOf(node: TemporalNodeBase): number {
    return (node.ast as unknown as { size?: number }).size ?? 0;
}
