import {
    CompilationError, ErrorDiagnostic, NoteNode, analyzeScoreSyntax, createLayoutResources, defaultFunctions, layoutDocument, lowerScore, parseGrammar,
    type CallInfo, type CompileScoreOptions, type CompileScoreResult, type Grammar, type LowerScoreResult, type NoteTemporalNode,
    type SourceSpan, type SyntaxAnalysis,
} from "jpfun";
import { definitionsFor, functionDefinitions } from "../language.js";
import { groupFor } from "./collections.js";
import type { FunctionEditContext } from "./function-call.js";
import { createScoreEditIndex } from "./index-targets.js";
import { createScoreStructure, type ScoreObject } from "./structure.js";
import { checkSnapshot, editScore, type ScoreChange, type ScoreEdit } from "./transaction.js";
import type { ScoreEditIndex, ScoreEditTarget } from "./types.js";

/** 同一处写下的音符在乐谱变量或函数中可能展开多次 */
export interface NoteSite {
    readonly span: SourceSpan;
    readonly ast: NoteNode;
    readonly instances: readonly NoteTemporalNode[];
}

export type ScoreSelectionInput =
    | { ranges: readonly SourceSpan[]; match?: "overlap" | "contained" }
    | { items: readonly ScoreObject[] }
    | { targets: readonly ScoreEditTarget[] };

export interface ScoreSelection {
    notes(): readonly NoteSite[];
    calls(): readonly CallInfo[];
    objects(): readonly ScoreObject[];
    targets(): readonly ScoreEditTarget[];
}

/** 可复用同一份源码和注册表的分析结果，编辑索引须与生成它的编译结果一起传入 */
export type ScoreEditorOptions = CompileScoreOptions & {
    syntax?: SyntaxAnalysis;
} & (
    | { compiled?: CompileScoreResult; index?: never }
    | { compiled: CompileScoreResult; index?: ScoreEditIndex }
);

export interface ScoreEditor extends Readonly<Required<FunctionEditContext>> {
    readonly lowered: LowerScoreResult;
    readonly ast: LowerScoreResult["ast"];
    readonly lowering: LowerScoreResult["lowering"];
    readonly structure: ReturnType<typeof createScoreStructure>;
    notes(): readonly NoteSite[];
    calls(): readonly CallInfo[];
    select(input: ScoreSelectionInput): ScoreSelection;
    edit(write: (edit: ScoreEdit) => void): ScoreChange;
}

function noteSites(lowering: LowerScoreResult["lowering"]): NoteSite[] {
    const sites = new Map<string, NoteTemporalNode[]>();
    for (const [ast, nodes] of lowering.astToTemporal) {
        if (!(ast instanceof NoteNode) || !nodes.length) continue;
        const { start, end } = ast.sourceSpan;
        const instances = groupFor(sites, start + ":" + end);
        for (const node of nodes) instances.push(node as NoteTemporalNode);
    }
    return [...sites.values()].map(instances => {
        const { ast } = instances[0];
        return { span: ast.sourceSpan, ast, instances };
    }).sort((a, b) => a.span.start - b.span.start);
}

function select(score: ScoreEditor, input: ScoreSelectionInput): ScoreSelection {
    if ("ranges" in input) {
        const matches = (span: SourceSpan) => input.ranges.some(r => r.start < r.end && (input.match === "contained"
            ? r.start <= span.start && span.end <= r.end
            : r.start < span.end && span.start < r.end));
        return {
            notes: () => score.notes().filter(note => matches(note.span)),
            calls: () => score.calls().filter(call => matches(call.span)),
            objects: () => score.structure.items.filter(item => matches(item.span)),
            targets() {
                // 展开的音符可能以调用为 span、以定义为写入点，只暴露谱面结构中可直接编辑的目标
                const writable = new Set(score.structure.items.map(item => item.target));
                return score.index.targets.filter(t => writable.has(t) && (t.kind === "relation" && t.sourceSpans
                    ? t.sourceSpans.some(matches) : matches(t.span)));
            },
        };
    }

    // 谱面沿正文槽深入。连音线的包围区间与自定义调用展开的定义都不属于选中内容
    const picked = new Set<ScoreObject>();
    function visit(item: ScoreObject) {
        if (picked.has(item)) return;
        picked.add(item);
        for (const slot of item.slots) slot.items.forEach(visit);
    }
    if ("items" in input) {
        for (const item of input.items) {
            checkSnapshot(score, item);
            visit(item);
        }
    } else if (input.targets.length) {
        // 同一次编译可建多个交互索引，共享流元素的 AST 和附件的实际命中区域
        const key = (t: ScoreEditTarget) => t.kind === "relation" ? t.regions : t.ast;
        const targets = new Set(input.targets.map(key));
        for (const item of score.structure.items) if (item.target && targets.has(key(item.target))) visit(item);
    }
    const objects = [...picked];
    const notes = new Set(objects.map(item => item.ast));
    return {
        notes: () => notes.size ? score.notes().filter(note => note.instances.some(t => notes.has(t.ast))) : [],
        calls: () => objects.flatMap(item => item.call ?? []),
        objects: () => objects,
        targets: () => objects.flatMap(item => item.target ?? []),
    };
}

/** 一份源码快照。语法、语义、排版与交互索引按需计算，共享同一棵 AST */
export function createScoreEditor(source: string, options: ScoreEditorOptions = {}): ScoreEditor {
    let { syntax, compiled, index } = options;
    if (compiled && compiled.rawSource !== source || syntax && syntax.rawSource !== source) {
        throw new ErrorDiagnostic("E_EDIT_SNAPSHOT", "分析结果与源码不符", { start: 0, end: 0 });
    }
    if (index) {
        const events = compiled?.lowering.astToTemporal;
        if (!events || index.streamTargets.some(t => !events.has(t.ast))) {
            throw new ErrorDiagnostic("E_EDIT_SNAPSHOT", "复用编辑索引时须提供同一轮编译结果", { start: 0, end: 0 });
        }
        // 空索引没有可核对的 AST 引用，按需重建
        if (!index.streamTargets.length) index = undefined;
    }
    let grammar: Grammar | undefined;
    let lowered: LowerScoreResult | undefined = compiled;
    // 只在语法分析与求值之间保留语法树，先读任一结果都能复用
    function parse() {
        const result = grammar ?? parseGrammar(source, options);
        grammar = syntax || lowered ? undefined : result;
        return result;
    }
    // 复用的语法和编译结果可能来自两次解析，校验时只查已有的索引
    const ownsCall = (call: CallInfo) => syntax?.callsByStart.get(call.span.start) === call
        || lowered?.callsByStart.get(call.span.start) === call;
    let structure: ScoreEditor["structure"] | undefined;
    let notes: NoteSite[] | undefined;
    const score: ScoreEditor = {
        source,
        functions: options.functions ?? defaultFunctions,
        definitions: options.functions ? definitionsFor(options.functions) : functionDefinitions,
        selected: null,
        get insertAt() { return score.structure.insertAt; },
        get syntax() { return syntax ??= analyzeScoreSyntax(parse()).syntax; },
        get lowered() { return lowered ??= lowerScore(parse(), options); },
        get ast() { return score.lowered.ast; },
        get lowering() { return score.lowered.lowering; },
        get compiled() {
            if (compiled) return compiled;
            const result = score.lowered;
            const layout = CompilationError.capture(result.diagnostics, () => {
                const resources = createLayoutResources(score.functions, options);
                return layoutDocument(result.lowering, resources, options);
            }, result.ast.sourceSpan);
            return compiled = { ...result, layout };
        },
        get index() { return index ??= createScoreEditIndex(source, score.compiled); },
        get structure() { return structure ??= createScoreStructure(score, options.textMeasurer); },
        notes: () => notes ??= noteSites(score.lowering),
        calls: () => score.syntax.calls,
        select: input => select(score, input),
        edit: write => editScore(score, write, ownsCall),
    };
    return score;
}
