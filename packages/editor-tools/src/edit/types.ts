/**
 * 可视化编辑引擎的数据契约与类型定义
 *
 * 本模块仅包含宿主无关的纯数据结构，供索引层（index-targets.ts）、
 * 源码改写层（transform.ts）与前端交互层共同依赖。
 */
import {
    Fraction,
    type ASTFunctionNode,
    type ASTLabelNode,
    type ASTNodeBase,
    type CompileScoreResult,
    type DivNode,
    type GraceNode,
    type NoteNode,
    type Rect,
    type SourceEdit,
    type SourceSpan,
} from "jpfun";
import type { ReflowLineBreaksOptions } from "./reflow-lines.js";

/** 简谱时值，面板动作限制减时线 div 为 0~3、附点 dot 为 0~2 */
export interface RhythmSpec {
    readonly div: number;
    readonly dot: number;
}

/** 支持可视化拾取与删除的多音关系命令类别 */
export const RELATION_KINDS = ["tie", "gliss", "tuplet", "dyn", "ottava", "volta", "beam", "tempocurve"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

/** 所有谱面可编辑目标共享的基础几何与源码定位字段 */
export interface BaseEditTarget {
    /** 目标核心语法节点的源码区间 */
    readonly span: SourceSpan;
    /** 包含外层单音包装器、折叠符号（^$...）与尾随 @label 在内的完整词法单元区间 */
    readonly unitSpan: SourceSpan;
    /** 当该元素位于 @tuplet / @div / @grace 等分组末尾时，跳出分组右括号后的安全插入偏移 */
    readonly postGroupInsertEnd: number;
    /** 谱面布局包围盒（用于Overlay高亮与点击命中） */
    readonly region: Rect;
    /** 编译器 lowering 产出的实际拍数时值（已计入 @tuplet 等缩放） */
    readonly compiledDuration: Fraction;
    /** 若位于 @tuplet 内部，记录外层 @tuplet 调用区间以免在其内部误插小节线 */
    readonly enclosingTupletSpan?: SourceSpan;
    /** 若为 `@up` / `@down` 和弦的非根音成员，记录其所属折叠节点与对应直接子节点 */
    readonly chordParent?: { readonly fold: ASTFunctionNode; readonly child: ASTNodeBase };
    /** 所属声部轨道索引（0 为主旋律轨道） */
    readonly trackIndex: number;
}

/** 谱面流元素目标共享的底层 AST 引用 */
interface StreamTargetBase extends BaseEditTarget {
    readonly ast: ASTFunctionNode;
}

/** 音符目标（含语法糖 `1/.` 与显式函数 `@note(...)`） */
export interface NoteEditTarget extends StreamTargetBase {
    readonly kind: "note";
    /** 音符对应的底层 AST 节点（本体区间为 `ast.sourceSpan`，默认升降号标志为 `ast.hasDefaultAcc`） */
    readonly ast: NoteNode;
    /** 若挂载了 `^$symbol` 或和弦 `@up/@down`，记录该折叠节点 */
    readonly foldAst?: ASTFunctionNode;
    /** 若位于 `{1 2}/` 等多音共享减时线块内，指向最外层共享 `@div` AST 节点 */
    readonly outerSharedDiv?: DivNode;
    /** 若自身是倚音分支中的音符，指向所属 `@grace` 节点 */
    readonly graceBranchParent?: GraceNode;
    /** 若自身是挂载了倚音的宿主音符，指向所属 `@grace` 节点（删除宿主时一并清理倚音） */
    readonly graceHostParent?: GraceNode;
    readonly pitch: string;
    readonly acc: string;
    readonly octave: number;
    readonly rhythm: RhythmSpec;
    readonly symbols: readonly string[];
    /** 绑定到当前目标的 `@label` 节点 */
    readonly labelNode?: ASTLabelNode;
}

export interface DashEditTarget extends StreamTargetBase {
    readonly kind: "dash";
    readonly outerSharedDiv?: DivNode;
    readonly rhythm: RhythmSpec;
    readonly labelNode?: ASTLabelNode;
}

export interface BarEditTarget extends StreamTargetBase {
    readonly kind: "bar";
    readonly barType: number;
}

export interface MeterEditTarget extends StreamTargetBase {
    readonly kind: "meter";
    readonly numerator: number;
    readonly denominator: number;
    readonly inHeader: boolean;
}

export interface KeyEditTarget extends StreamTargetBase {
    readonly kind: "key";
    readonly tonality: string;
    readonly displayName: string;
    readonly displayAcc: string;
    readonly inHeader: boolean;
}

export interface TempoEditTarget extends StreamTargetBase {
    readonly kind: "tempo";
    readonly bpm: number;
    readonly inHeader: boolean;
}

export interface RestEditTarget extends StreamTargetBase {
    readonly kind: "rest";
    readonly measures: number;
    readonly labelNode?: ASTLabelNode;
}

export type LabelTarget = NoteEditTarget | DashEditTarget | RestEditTarget;

export function isLabelTarget(target: ScoreEditTarget): target is LabelTarget {
    return target.kind === "note" || target.kind === "dash" || target.kind === "rest";
}

/** 和弦共用根音的时值，批量编辑时只取一次 */
export function isRhythmTarget(target: ScoreEditTarget): target is NoteEditTarget | DashEditTarget {
    return (target.kind === "note" || target.kind === "dash") && !target.chordParent;
}

export interface RelationEditTarget extends BaseEditTarget {
    readonly kind: "relation";
    readonly relationKind: RelationKind;
    readonly regions: readonly Rect[];
    /** 离散源码记号区间（如成对括号连音线的 `(` 与 `)`）；存在时按各区间定向删改而非整段删去 */
    readonly sourceSpans?: readonly SourceSpan[];
}

export type ScoreStreamTarget =
    | NoteEditTarget
    | DashEditTarget
    | BarEditTarget
    | MeterEditTarget
    | KeyEditTarget
    | TempoEditTarget
    | RestEditTarget;

export type ScoreEditTarget = ScoreStreamTarget | RelationEditTarget;

export interface ActiveMeterInfo {
    readonly numerator: number;
    readonly denominator: number;
    readonly measureDuration: Fraction;
}

export interface ScoreInsertSlot {
    readonly insertAt: number;
    readonly afterSpan: SourceSpan | null;
    /** 倚音正文的源码范围，用于在单个操作数扩展成一组音符时保留归属 */
    readonly graceSpan?: SourceSpan;
    readonly region: Rect;
    readonly meter: ActiveMeterInfo | null;
    readonly measureUsed: Fraction;
    readonly measureRemaining: Fraction | null;
}

export interface ScoreEditIndex {
    readonly targets: readonly ScoreEditTarget[];
    readonly streamTargets: readonly ScoreStreamTarget[];
    readonly defaultInsertSlot: ScoreInsertSlot;
}

export type ScoreEditAction =
    | { readonly type: "set-pitch"; readonly pitch: string; readonly advance?: boolean }
    | { readonly type: "set-accidental"; readonly acc: "" | "#" | "b" | "n" }
    | { readonly type: "adjust-octave"; readonly delta: number }
    | { readonly type: "set-rhythm"; readonly rhythm: Partial<RhythmSpec> }
    | { readonly type: "toggle-symbol"; readonly symbol: string }
    | { readonly type: "insert-grace"; readonly side: "pre" | "post"; readonly pitch?: string }
    | {
        readonly type: "insert-note";
        readonly slot: ScoreInsertSlot;
        readonly pitch: string;
        readonly acc?: string;
        readonly octave?: number;
        readonly rhythm: RhythmSpec;
        readonly autoBar?: boolean;
    }
    | { readonly type: "set-bar"; readonly barType: number; readonly slot?: ScoreInsertSlot }
    | { readonly type: "insert-line-break"; readonly slot?: ScoreInsertSlot }
    | { readonly type: "set-meter"; readonly numerator: number; readonly denominator: number; readonly slot?: ScoreInsertSlot }
    | { readonly type: "reflow-bars"; readonly slot?: ScoreInsertSlot }
    | ({ readonly type: "reflow-lines" } & Omit<ReflowLineBreaksOptions, "ranges">)
    | { readonly type: "set-key"; readonly tonality: string; readonly slot?: ScoreInsertSlot }
    | { readonly type: "set-tempo"; readonly bpm: number; readonly slot?: ScoreInsertSlot }
    | { readonly type: "delete"; readonly slot?: ScoreInsertSlot };

export type RelationCommandSpec =
    | { readonly kind: "tie" | "gliss" | "beam"; readonly targets: readonly ScoreEditTarget[] }
    | { readonly kind: "tuplet"; readonly targets: readonly ScoreEditTarget[]; readonly normal?: number }
    | { readonly kind: "dyn"; readonly targets: readonly ScoreEditTarget[]; readonly dv?: number }
    | {
        readonly kind: "tempoCurve" | "tempocurve";
        readonly targets: readonly ScoreEditTarget[];
        /** 只给偏移量时默认隐藏文字，两者都省略时默认 rit. */
        readonly text?: string;
        /** 相对起速的 BPM 偏移量，按记谱时值等距分布 */
        readonly deltas?: readonly number[];
    }
    | { readonly kind: "ottava"; readonly targets: readonly ScoreEditTarget[]; readonly shift?: number }
    | { readonly kind: "volta"; readonly targets: readonly ScoreEditTarget[]; readonly pass?: number };

export interface ScoreEditResult {
    readonly edits: SourceEdit[];
    readonly nextMode: "select" | "insert";
    readonly nextSpan: SourceSpan | null;
    /** 动作内部已编译新源码并建好索引时附带，调用方可直接复用，避免重复编译 */
    readonly next?: { readonly compiled: CompileScoreResult; readonly index: ScoreEditIndex };
}

export const BAR_SUGAR = ["|", "||", "|||", "|:", ":|", ":|:"] as const;
const RELATION_KIND_SET = new Set<string>(RELATION_KINDS);

export function isRelationKind(value: string): value is RelationKind {
    return RELATION_KIND_SET.has(value);
}

/** 交互编辑可步进到的最大八度 */
export const MAX_EDIT_OCTAVE = 3;

/** 八度步进，夹在 ±MAX_EDIT_OCTAVE 内；已超出范围的八度只能向内收 */
export function stepOctave(octave: number, delta: number): number {
    const limit = Math.max(MAX_EDIT_OCTAVE, Math.abs(octave));
    return Math.max(-limit, Math.min(limit, octave + delta));
}

export function rhythmDuration(rhythm: RhythmSpec): Fraction {
    const div = Math.max(0, Math.trunc(rhythm.div));
    const dot = Math.max(0, Math.trunc(rhythm.dot));
    return new Fraction(2 ** (dot + 1) - 1, 2 ** (div + dot));
}
