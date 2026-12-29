import { ASTBraceNode, type BuiltinFunction } from "./functions/ASTtypes.js";
import { defaultFunctions } from "./functions/default.js";
import { createLayoutResources } from "./layout/default.js";
import {
    layoutDocument,
    type DocumentLayoutOptions,
    type DocumentLayoutResult,
} from "./layout/engine.js";
import { LoweringContext } from "./lowering/loweringContext.js";
import type { LoweringResult } from "./lowering/types.js";
import { CompilationError, type Diagnostic } from "./diagnostic.js";
import { ParserContext } from "./parser/parserContext.js";
import { GrammarParser } from "./parser/grammar.js";
import type { Grammar, ScoreSource } from "./parser/grammarType.js";
import { collectSyntax } from "./parser/syntax.js";
import type { TextMeasurer } from "./render/types.js";

export interface LowerScoreOptions {
    functions?: readonly BuiltinFunction[];    // 替换默认函数注册表
    variables?: Record<string, any>;
}

export interface CompileScoreOptions extends LowerScoreOptions, DocumentLayoutOptions {
    textMeasurer?: TextMeasurer;       // 替换默认文本测量来源
}

export interface LowerScoreResult extends ScoreSource {
    diagnostics: Diagnostic[];  // 解析与时间固化的诊断；排版不写入，排版结果另持副本
    ast: ASTBraceNode;          // 完整 AST 根节点
    lowering: LoweringResult;   // 时间流与关系对象
}

export interface CompileScoreResult extends LowerScoreResult {
    layout: DocumentLayoutResult; // 最终几何结果
}

/** 静态函数声明与源码共同确定语法，结果可供编辑器和多次编译共用 */
export function parseGrammar(source: string, { functions = defaultFunctions }: Pick<LowerScoreOptions, "functions"> = {}): Grammar {
    return new GrammarParser(source, functions).parse();
}

/** 按当前变量求值并固化音乐时间，例如先解析一次 grammar，再用不同的字号排版 */
export function lowerScore(input: string | Grammar, options: LowerScoreOptions = {}): LowerScoreResult {
    const diagnostics: Diagnostic[] = [];
    const span = { start: 0, end: typeof input === "string" ? input.length : input.source.rawSource.length };
    return CompilationError.capture(diagnostics, () => {
        const grammar = typeof input === "string" ? parseGrammar(input, options) : input;
        const ctx = new ParserContext(grammar, options.variables, diagnostics);
        const ast = new ASTBraceNode(span, ctx.makeNodes(grammar.nodes));
        return {
            ...grammar.source,
            diagnostics,
            ast,
            lowering: new LoweringContext().lowerDocument(ast, diagnostics),
        };
    }, span);
}

/** 完成从源码到布局的流水线，同时保留可供编辑器和播放器复用的中间结果 */
export function compileScore(
    input: string | Grammar,
    { functions = defaultFunctions, variables, textMeasurer, ...layoutOptions }: CompileScoreOptions = {},
): CompileScoreResult {
    const result = lowerScore(input, { functions, variables });
    const layout = CompilationError.capture(result.diagnostics, () => {
        const context = createLayoutResources(typeof input === "string" ? functions : input.functions.values(), { textMeasurer });
        return layoutDocument(result.lowering, context, layoutOptions);
    }, result.ast.sourceSpan);
    return { ...result, layout };
}

/** 收集所有分支的源码结构与高亮，保留输入途中的不完整调用 */
export function analyzeScoreSyntax(input: string | Grammar, options: Pick<LowerScoreOptions, "functions"> = {}) {
    const grammar = typeof input === "string" ? parseGrammar(input, options) : input;
    const diagnostics: Diagnostic[] = [];
    return { syntax: collectSyntax(grammar, diagnostics), diagnostics };
}
