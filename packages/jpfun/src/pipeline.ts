import { ASTBraceNode, type BuiltinFunction } from "./functions/ASTtypes.js";
import { defaultFunctions } from "./functions/default.js";
import { createLayoutPrepareContext } from "./layout/default.js";
import {
    layoutDocument,
    type DocumentLayoutOptions,
    type DocumentLayoutResult,
} from "./layout/engine.js";
import { LoweringContext } from "./lowering/loweringContext.js";
import type { LoweringResult } from "./lowering/types.js";
import { Diagnostic, isStackOverflow } from "./diagnostic.js";
import { ParserContext } from "./parser/parserContext.js";
import { preprocessSource } from "./parser/preprocess.js";
import { collectSyntax } from "./parser/syntax.js";
import type { TextMeasurer } from "./render/types.js";

export interface LowerScoreOptions {
    functions?: BuiltinFunction[];    // 替换默认函数注册表
    variables?: Record<string, any>;
}

export interface CompileScoreOptions extends LowerScoreOptions, DocumentLayoutOptions {
    textMeasurer?: TextMeasurer;       // 替换默认文本测量来源
}

export interface LowerScoreResult {
    lineStarts: number[];       // diagnostics 使用的逻辑行起点
    maskedSource: string;       // 保持源码偏移不变的预处理结果
    diagnostics: Diagnostic[];  // 解析与时间固化的诊断；排版时继续写入同一数组
    ast: ASTBraceNode;          // 完整 AST 根节点
    lowering: LoweringResult;   // 时间流与关系对象
}

export interface CompileScoreResult extends LowerScoreResult {
    layout: DocumentLayoutResult; // 最终几何结果
}

/** 嵌套只受调用栈限制：解析时由最内层就地转为诊断；AST 建成后的遍历（固化、排版）没有更细的位置，在此兜底 */
function withinStack<T>(source: string, run: () => T): T {
    try {
        return run();
    } catch (e) {
        throw isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep({ start: 0, end: source.length }) : e;
    }
}

/** 解析源码并固化音乐时间，不执行布局；播放或时间分析可直接使用 lowering */
export function lowerScore(
    source: string,
    { functions = defaultFunctions, variables }: LowerScoreOptions = {},
): LowerScoreResult {
    const { maskedSource, lineStarts } = preprocessSource(source);
    const parser = new ParserContext({ source: maskedSource, variables });
    parser.registerFunctions(functions);
    const ast = new ASTBraceNode(
        { start: 0, end: source.length },
        parser.parse(),
    );

    return {
        lineStarts,
        maskedSource,
        diagnostics: parser.diagnostics,
        ast,
        lowering: withinStack(source, () => new LoweringContext().lowerDocument(ast, parser.diagnostics)),
    };
}

/** 完成从源码到布局的流水线，同时保留可供编辑器和播放器复用的中间结果 */
export function compileScore(
    source: string,
    { functions = defaultFunctions, variables, textMeasurer, ...layoutOptions }: CompileScoreOptions = {},
): CompileScoreResult {
    const result = lowerScore(source, { functions, variables });
    const context = createLayoutPrepareContext(functions, { textMeasurer });
    return {
        ...result,
        layout: withinStack(source, () => layoutDocument(result.lowering, context, layoutOptions)),
    };
}

/**
 * 只分析编辑器所需的源码结构，不构造 AST
 *
 * 输入期间（防抖时）源码经常缺少右括号或完整参数；
 * 该入口会把这些问题记录到 diagnostics，并尽量返回已经识别的 call/token，供高亮和补全继续工作
 */
export function analyzeScoreSyntax(
    source: string,
    functions: BuiltinFunction[] = defaultFunctions,
) {
    const { maskedSource, commentSpans } = preprocessSource(source);
    const parser = new ParserContext({ source: maskedSource });
    parser.registerFunctions(functions);
    return {
        syntax: collectSyntax(parser, commentSpans),
        diagnostics: parser.diagnostics,
    };
}
