import type { Diagnostic } from "../diagnostic.js";
import type { Fraction } from "../fraction.js";
import type { Clock } from "./time.js";
import type { PlaybackState, ScoreTimelines } from "./state.js";
import type { LoweringAttachment, LoweringResult } from "../lowering/types.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { Track } from "../lowering/track.js";
import type { SourceSpan } from "../parser/types.js";
import type {
    PlaybackEvent,
    PlaybackOrigin,
} from "./event.js";

export type { PlaybackState, TimeSignature } from "./state.js";
export type { Clock, TempoPoint } from "./time.js";

/** 在本轮播放编译开始时，按最终谱面位置安排跨节点编辑 */
export type PlaybackSetup = (result: LoweringResult, time: {
    readonly diagnostics: Diagnostic[];
    edit(anchor: TemporalNodeBase | Fraction, apply: (state: PlaybackState) => void, span?: SourceSpan): void;
}) => void;

declare module "../lowering/types.js" {
    interface LoweringAttachment {
        /** 按附件登记顺序执行，每轮播放编译中相同的函数只执行一次 */
        readonly playbackSetup?: PlaybackSetup;
    }
}

export type {
    PlaybackEvent,
    PlaybackNoteId,
    PlaybackNoteOffEvent,
    PlaybackNoteOnEvent,
    PlaybackOrigin,
    PlaybackProgramChangeEvent,
    PlaybackTimeSignatureEvent,
} from "./event.js";

/**
 * 播放列游标
 *
 * 控制流只能通过它查询已经发生的事实，因此自身不保存状态，同一份 lowering 结果重复编译结果一致
 */
export interface PlaybackCursor {
    /** 正在决定去留的列 */
    readonly column: number;
    /** 该列到目前为止被到达的次数，含本次；被跳过的到达也算 */
    visits(column: number): number;
    /** 从 from 出发沿 direction 找最近一个带该标记的列，不含 from 自身 */
    seek(mark: string, from: number, direction: -1 | 1): number | undefined;
}

/**
 * 对游标的一次干预
 * - jump: 当前列不演奏，直接跳到目标列
 * - stop: 在当前列之前结束
 */
export type PlaybackFlowAction =
    | { kind: "jump"; column: number }
    | { kind: "stop" };

/** 默认查询起点列；end 查询宿主时值内的最后一列，不包含结束时刻的列。折叠成员映射到宿主 */
export type PlaybackColumnOf = (node: TemporalNodeBase, edge?: "start" | "end") => number | undefined;

/** 控制流在编译开始时生成的执行声明；range 是运行的升序闭区间，缺省表示每列都运行 */
export interface PlaybackFlowHook {
    readonly range?: readonly [number, number];
    run(cursor: PlaybackCursor): PlaybackFlowAction | undefined;
}

/** 参与播放顺序决策的能力 */
export interface PlaybackFlow {
    /** 根据本轮列索引声明生效范围和运行逻辑 */
    playbackFlow(columnOf: PlaybackColumnOf): PlaybackFlowHook | undefined;
}

/** 一个完整时间区间；时间位于演奏 QN 轴 */
export interface PlaybackSpanInput {
    start: Fraction;
    end: Fraction;
}

/**
 * 编译期区间；有声与无声目标共享结构边界及来源
 * 结构阶段允许修改 start/end，完成后核心会冻结区间、时间对象和来源元数据
 */
export interface PlaybackSpan extends PlaybackSpanInput {
    readonly track: Track;
    readonly origins: readonly PlaybackOrigin[];
    readonly sourceSpans: readonly Readonly<SourceSpan>[];
}

/** 一个完整音段的发声声明 */
export interface PlaybackNoteInput extends PlaybackSpanInput {
    midi: number;
    velocity: number;
    percussion?: true;
    transpose?: (steps: number) => number;
}

/** 编译期音段；对象身份与来源在连接及声音展开期间保持独立 */
export interface PlaybackNote extends PlaybackNoteInput, PlaybackSpan {}

/** 按最终速度展开一个音段；结果须位于原音段区间内并保持原起点 */
export type PlaybackTransform = (
    context: PlaybackTransformContext,
    notes: PlaybackNote[],
) => PlaybackNote[] | void;

/** 同一演奏位置的基础速度、区间倍率和最终速度 */
export interface PerformanceState {
    readonly bpm: number;
    readonly bpmScale: Fraction;
    readonly effectiveBpm: number;
}

/** 声音阶段按演奏时间读取已结算的状态 */
export interface PlaybackTransformContext {
    readonly diagnostics: Diagnostic[];
    stateAt(performanceTime: Fraction): PerformanceState;
}

/** 关系在控制流展开后连接音段 */
export interface PlaybackRelationContext {
    /** 全部结构已确定的音段；连接保留各音段的区间和修饰 */
    readonly notes: readonly Readonly<PlaybackNote>[];
    readonly diagnostics: Diagnostic[];
    /**
     * 尝试连接当前计划内的相接音段；外来对象或不相接的边界会抛出诊断
     * 每段最多一个前驱和后继；既有配对冲突返回 false，重复声明同一连接返回 true
     */
    connect(from: Readonly<PlaybackNote>, to: Readonly<PlaybackNote>): boolean;
}

/** 节点发布音段，处理结构并登记声音变换 */
export interface PlaybackEmitter {
    /** 当前已发布的区间，包含无声目标；结构阶段中区间边界可修改 */
    readonly spans: readonly PlaybackSpan[];
    /** spans 中已发布的有声音段，保留原对象和顺序 */
    readonly notes: readonly PlaybackNote[];
    readonly diagnostics: Diagnostic[];
    /** 为已发布的音段追加声音展开变换 */
    transform(note: PlaybackNote, transform: PlaybackTransform): void;
    /** 当前访问在演奏 QN 轴上的起点 */
    readonly start: Fraction;
    /**
     * 当前访问在演奏 QN 轴上的终点
     * 和 t+T 不一定相等，例如 up 中的折叠节点
     */
    readonly end: Fraction;
    /** 当前访问发声所在的 Track，折叠成员沿用正文事件的轨；最终输出时转换为 PlaybackPlan.tracks 的索引 */
    readonly track: Track;
    /** 默认读取当前成员的起音状态，也可查询其他成员或指定谱面位置 */
    stateAt(nodeOrScoreTime?: TemporalNodeBase | Fraction, track?: Track): ReturnType<ScoreTimelines["stateAt"]>;
    /** 发布无声区间，参与结构及速度效果处理，不生成音符事件 */
    span(span: PlaybackSpanInput): void;
    /** 发布完整音段；core 自动补轨道和来源，最终统一分配 NoteOn/NoteOff 身份 */
    note(note: PlaybackNoteInput): void;
    /**
     * 用当前相接区间延长已有区间，继承的速度效果从新增部分开始
     * 保留原区间的对象身份和声音变换，不创建新的结构目标
     */
    extend(span: PlaybackSpan): void;
    /** 在本次访问的演奏 QN 轴写入基础速度，至下一次独立改速或路线跳转 */
    setTempo(at: Fraction, value: number | Clock): void;
    /**
     * 缩放后续有声及无声区间的 BPM；同 key 对应固定比例，重叠或相邻范围按并集生效
     * 默认只覆盖各区间自身；followConnections 可延续到逻辑连接链尾，效果起点保持不变
     */
    scaleFollowingBpm(key: object, numerator: number, denominator?: number,
        options?: { followConnections?: boolean }): void;
    /** 对同一 play frame 的后续音段登记声音展开，内部新增修饰不泄漏到外层 */
    affectFollowing(transform: PlaybackTransform): void;
    /** 在当前轨上同步发布折叠成员，借时由谱面位置决定 */
    play(child: TemporalNodeBase): void;
}

/** 结构确定后，attachment 声明播放关系 */
export interface PlaybackRelation extends LoweringAttachment {
    applyPlayback(context: PlaybackRelationContext): void;
}
/** 按能力识别播放关系，避免核心依赖具体附件类 */
export function isPlaybackRelation(attachment: LoweringAttachment): attachment is PlaybackRelation {
    return typeof (attachment as Partial<PlaybackRelation>).applyPlayback === "function";
}

/** 控制流展开后的演奏位置到记谱位置映射 */
export interface PlaybackScorePoint {
    /** 控制流展开后的连续演奏位置；反复继续前进，跳转处也不回退，单位 QN */
    readonly performance: Fraction;
    /** 与该演奏位置对应的原始谱面位置；反复时会回退，跳过房子时会前跳，单位 QN */
    readonly score: Fraction;
}

/** 演奏时钟的一个边界。恒速段只需起始 BPM，函数段在下一个边界结束 */
export interface PlaybackTempoPoint {
    /** 速度生效的演奏位置，单位 QN */
    readonly performance: number;
    /** 该演奏位置对应的播放秒数 */
    readonly seconds: number;
    readonly bpm: number;
    readonly clock?: Clock;
}

/**
 * 完整且可查询的演奏计划
 *
 * 刻意不做成 generator：随机定位、总时长和 MIDI 导出都需要完整计划，
 * 跨音段关系也需要完整的演奏位置。无限反复属于播放器的循环控制，
 * 应表示为有限计划加循环点，不是无限序列。
 */
export interface PlaybackPlan {
    /** 按反复展开前的谱面位置查询演奏属性 */
    readonly score: Pick<ScoreTimelines, "stateAt" | "timeline">;
    /** 按演奏时间升序，同刻依次为 time-signature、program-change、note-off、note-on */
    readonly events: readonly PlaybackEvent[];
    readonly scoreMap: readonly PlaybackScorePoint[];
    /** 按演奏位置与秒数同时升序，首点位于演奏位置 0 */
    readonly tempoMap: readonly PlaybackTempoPoint[];
    /** 最终至少含一个 NoteOn 的原始 Track；事件 track 是此数组的索引 */
    readonly tracks: readonly Track[];
    /** 谱面路线的终点，单位为演奏 QN */
    readonly flowEnd: Fraction;
    /** 包括余音在内的总时长，单位为演奏 QN */
    readonly performanceDuration: Fraction;
    readonly durationSeconds: number;
    readonly diagnostics: readonly Diagnostic[];
}