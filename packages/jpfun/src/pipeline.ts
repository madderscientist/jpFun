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
import { Diagnostic } from "./diagnostic.js";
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
    diagnostics: Diagnostic[];  // 解析与时间固化的诊断；排版不写入，排版结果另持副本
    ast: ASTBraceNode;          // 完整 AST 根节点
    lowering: LoweringResult;   // 时间流与关系对象
}

export interface CompileScoreResult extends LowerScoreResult {
    layout: DocumentLayoutResult; // 最终几何结果
}

/** 解析源码并固化音乐时间，不执行布局；播放或时间分析可直接使用 lowering */
export function lowerScore(
    source: string,
    { functions = defaultFunctions, variables }: LowerScoreOptions = {},
): LowerScoreResult {
    const { maskedSource, lineStarts } = preprocessSource(source);
    const parser = new ParserContext({ source: maskedSource, variables });
    parser.registerFunctions(functions);
    const span = { start: 0, end: source.length };
    return Diagnostic.capture(parser.diagnostics, () => {
        const ast = new ASTBraceNode(span, parser.parse());
        return {
            lineStarts,
            maskedSource,
            diagnostics: parser.diagnostics,
            ast,
            lowering: new LoweringContext().lowerDocument(ast, parser.diagnostics),
        };
    }, span);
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
        layout: Diagnostic.capture(result.diagnostics,
            () => layoutDocument(result.lowering, context, layoutOptions), result.ast.sourceSpan),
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
    { functions = defaultFunctions }: Pick<LowerScoreOptions, "functions"> = {},
) {
    const { maskedSource, commentSpans } = preprocessSource(source);
    const parser = new ParserContext({ source: maskedSource });
    parser.registerFunctions(functions);
    return {
        syntax: collectSyntax(parser, commentSpans),
        diagnostics: parser.diagnostics,
    };
}
