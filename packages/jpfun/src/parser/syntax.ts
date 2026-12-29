import { Diagnostic, isStackOverflow } from "../diagnostic.js";
import type { Grammar, GrammarItem, SyntaxAnalysis, SyntaxToken, SyntaxTokenKind } from "./grammarType.js";
import { type Expr, typeOf } from "./evalExpr.js";
import type { SourceSpan } from "./types.js";

/** 按源码顺序投影已有语法，包含未执行的分支和输入途中的不完整调用 */
export function collectSyntax(grammar: Grammar, diagnostics: Diagnostic[]): SyntaxAnalysis {
    const { source } = grammar;
    const comments = source.commentSpans;
    const tokens: SyntaxToken[] = [];
    let cursor = 0;
    // 按源码顺序插入注释。跨过注释的文字（如续行歌词）在注释处切开
    const add = (kind: SyntaxTokenKind, span?: SourceSpan) => {
        if (!span || span.start >= span.end) return;
        while (cursor < comments.length && comments[cursor].start < span.end) {
            const comment = comments[cursor++];
            if (span.start < comment.start) tokens.push({ kind, span: { start: span.start, end: comment.start } });
            tokens.push({ kind: "comment", span: comment });
            if (comment.end >= span.end) return;
            if (comment.end > span.start) span = { start: comment.end, end: span.end };
        }
        tokens.push({ kind, span });
    };

    function score(nodes: readonly GrammarItem[]) {
        for (const node of nodes) {
            if (typeof node === "number") continue;
            if (node.kind === "error") {
                diagnostics.push(node.diagnostic);
                continue;
            }
            if (node.kind === "sugar" || node.kind === "call" && node.typed) {
                const kind = node.syntaxKind ?? "operator";
                if (typeof kind === "string") add(kind, node.span);
                else for (const token of kind) add(token.kind, token.span);
            } else if (node.kind === "label") add("label", node.span);
            else expression(node);
            if (node.diagnostics) diagnostics.push(...node.diagnostics);
        }
    }

    /** 乐谱与表达式里的调用、乐谱块共用同一套着色规则 */
    function expression(expr: Expr) {
        const { span } = expr;
        switch (expr.kind) {
            case "literal": add(expr.syntaxKind ?? typeOf(expr.value) as SyntaxTokenKind, span); break;
            case "variable": add("variable", span); break;
            case "call": {
                const call = expr.info;
                add("function", call.nameSpan);
                add("punctuation", call.openParenSpan);
                for (const { info, content, expr: value } of expr.args) {
                    add("property", info.nameSpan);
                    add("punctuation", info.equalsSpan);
                    if (content) score(content);
                    if (value) {
                        if (value.diagnostics) for (const error of value.diagnostics) {
                            // 例如 @page(width=1, he 中的 he 仍可能是参数名
                            if (!call.closeParenSpan && !info.commaSpan && !info.nameSpan && error.code === "E_EXPR_SYNTAX") continue;
                            diagnostics.push(error);
                        }
                        expression(value);
                    }
                    add("punctuation", info.commaSpan);
                }
                add("punctuation", call.closeParenSpan);
                break;
            }
            case "operator":
                add("operator", { start: expr.at, end: expr.at + expr.op.length });
                expression(expr.right);
                break;
            case "binary":
                expression(expr.left);
                for (const term of expr.terms) {
                    add("operator", { start: term.at, end: term.at + term.op.length });
                    expression(term.right);
                }
                break;
            case "brace":
            case "group":
                add("punctuation", { start: span.start, end: span.start + 1 });
                if (expr.kind === "group") expression(expr.inner);
                else score(expr.children);
                if (expr.closed) add("punctuation", { start: span.end - 1, end: span.end });
                break;
            case "invalid":
                for (const item of expr.items) expression(item);
                break;
        }
    }

    try {
        score(grammar.nodes);
    } catch (e) {
        if (!isStackOverflow(e)) throw e;
        diagnostics.push(Diagnostic.error.ExpansionTooDeep({ start: 0, end: source.rawSource.length }));
    }
    while (cursor < comments.length) tokens.push({ kind: "comment", span: comments[cursor++] });
    return { ...source, tokens, calls: [...source.callsByStart.values()] };
}
