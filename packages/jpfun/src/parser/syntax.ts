import { primaryName, resolveArgType, resolveSetting, type paramType } from "../functions/ASTtypes.js";
import type { CallInfo, GrammarNode, SyntaxAnalysis, SyntaxToken, SyntaxTokenKind } from "./grammarType.js";
import { readBrace } from "./parse-utils/brace-utils.js";
import { callArgName, checkCall, readCall } from "./parse-utils/call-utils.js";
import { parseLength } from "./parse-utils/length-utils.js";
import { findClosingQuote } from "./parse-utils/string-utils.js";
import { BOOL_RE, ParserContext, VAR_REF_PREFIX_RE } from "./parserContext.js";
import type { SourceSpan } from "./types.js";

const EXPR_OP_RE = /\|\||&&|==|!=|<=|>=|[<>+\-*/!]/y;
const WORD_RE = /[\w.]/;
const SPACE_RE = /\s/;

/**
 * 编辑器语法视图：以词法层模式观察 parseGrammar，收集着色 token 与调用结构，不构造 AST
 * 节点按源码顺序发出、子区间就地递归，所以 tokens 有序且互不重叠，calls 按起点严格递增，无需排序；
 * 注释在预处理阶段已被掩码，最后从 commentSpans 归并回来
 */
export function collectSyntax(parser: ParserContext, commentSpans: SourceSpan[]): SyntaxAnalysis {
    const { source, functions } = parser;
    const tokens: SyntaxToken[] = [];
    const calls: CallInfo[] = [];

    // 词法层不构造 AST，识别阶段的 span 没有其他读写者，可直接引用
    const add = (kind: SyntaxTokenKind, span: SourceSpan | undefined) => {
        if (span && span.start < span.end) tokens.push({ kind, span });
    };
    const wordEnd = (at: number, end: number) => {
        while (at < end && WORD_RE.test(source[at])) at++;
        return at;
    };

    const scan = (start: number, end: number, ctx: ParserContext) =>
        ctx.parseGrammar(start, end, (node, innerCtx) => record(node, innerCtx, end));

    /** 着色一段 `{…}` 乐谱块（hasClose 显式区分真实闭括号与未闭合截断，避免重复发出父层 `}`） */
    const collectBrace = (open: number, close: number, hasClose: boolean, ctx: ParserContext) => {
        add("punctuation", { start: open, end: open + 1 });
        scan(open + 1, close, new ParserContext(ctx));
        if (hasClose) add("punctuation", { start: close, end: close + 1 });
    };

    /** 容错扫描表达式区间：为字面量、运算符、@变量、嵌套调用与 `{…}` 乐谱块着色，并将嵌套调用收入 calls */
    const collectExpr = (p: number, end: number, ctx: ParserContext) => {
        while (p < end) {
            const ch = source[p];
            if (SPACE_RE.test(ch)) { p++; continue; }
            if (ch === "(" || ch === ")") { add("punctuation", { start: p, end: p + 1 }); p++; continue; }
            if (ch === '"') {
                const close = findClosingQuote(source, p, end);
                const to = close < 0 ? end : close + 1;
                add("string", { start: p, end: to });
                p = to;
                continue;
            }
            if (ch === "{") {
                const close = readBrace(source, p, end);
                collectBrace(p, close < 0 ? end : close, close >= 0, ctx);
                p = close < 0 ? end : close + 1;
                continue;
            }
            if (ch === "@") {
                // 与 evalExpr 对齐：先按表达式词切名字，紧跟 ( 或无词（符号别名如 @-）才是调用，避免 @gap-(@d) 误判为 @gap-
                const to = wordEnd(p + 1, end);
                const call = (to === p + 1 || to < end && source[to] === "(") ? readCall(source, p, end) : null;
                if (call) {
                    record(Object.assign(call, { kind: "call", typed: false } as const), ctx, end);
                    checkCall(call, ctx.diagnostics);
                    p = call.span.end;
                    continue;
                }
                if (to > p + 1) add("variable", { start: p, end: to });
                p = Math.max(to, p + 1);
                continue;
            }
            EXPR_OP_RE.lastIndex = p;
            const op = EXPR_OP_RE.exec(source)?.[0];
            if (op && p + op.length <= end) { add("operator", { start: p, end: p + op.length }); p += op.length; continue; }
            const to = wordEnd(p, end);
            if (to > p) {
                const word = source.slice(p, to);
                if (BOOL_RE.test(word)) add("boolean", { start: p, end: to });
                else if (/^\.?\d/.test(word)) {
                    if (Number.isFinite(Number(word))) add("number", { start: p, end: to });
                    else if (parseLength(word)) add("length", { start: p, end: to });
                }
                p = to;
                continue;
            }
            p++;
        }
    };

    /** 按参数类型对实参值着色：命中该类型字面量直接标色，否则按表达式递归扫描 */
    const collectArgValue = (type: paramType | undefined, span: SourceSpan, ctx: ParserContext) => {
        if (span.start >= span.end) return;
        if (type === "content") { scan(span.start, span.end, new ParserContext(ctx)); return; }
        if (type === "label") { add("label", span); return; }
        const text = source.slice(span.start, span.end);
        if (type === "number" && Number.isFinite(Number(text))) { add("number", span); return; }
        if (type === "length" && parseLength(text)) { add("length", span); return; }
        if (type === "string") {
            const q = text[0] === '"' ? findClosingQuote(source, span.start, span.end) : -1;
            if (text[0] === '"' ? q < 0 || q === span.end - 1 : !VAR_REF_PREFIX_RE.test(text)) { add("string", span); return; }
        }
        collectExpr(span.start, span.end, ctx);
    };

    /**
     * 把已识别的 GrammarNode 映射为源码 token；content/brace 在子上下文中继续递归，作用域深度随之加一
     * 总是返回 true 接管节点：输入途中的语法错误只记诊断，继续扫描以保留已识别的结构
     */
    const record = (node: GrammarNode, ctx: ParserContext, limit: number): boolean => {
        if (node.kind === "brace") {
            const close = node.span.end - 1;
            // parseGrammar 未闭合时把 braceEnd 设为 limit；只有严格小于 limit 才说明存在真实闭括号
            collectBrace(node.span.start, Math.min(limit, close), close < limit, ctx);
            return true;
        }
        if (node.kind === "label") { add("label", node.span); return true; }
        if (node.kind === "sugar" || node.typed) {
            if (Array.isArray(node.syntaxKind)) for (const token of node.syntaxKind) add(token.kind, token.span);
            else add(node.syntaxKind ?? "operator", node.span);
            return true;
        }

        // calls 只暴露源码结构，不带 grammar 阶段的字段
        const { kind, typed, syntaxKind, ...call } = node;
        calls.push(call);
        add("function", call.nameSpan);
        add("punctuation", call.openParenSpan);
        const def = functions.get(call.name.toLowerCase())?.def;
        const primary = def && primaryName(def);
        for (let index = 0; index < call.args.length; index++) {
            const arg = call.args[index];
            add("property", arg.nameSpan);
            add("punctuation", arg.equalsSpan);
            const argName = callArgName(source, arg);
            let type = def && resolveArgType(def, argName, index);
            if (type === "raw" && primary === "fun" && !arg.nameSpan) {
                add("property", arg.valueSpan);
            } else {
                if (type === "raw" && primary === "set" && argName) {
                    type = Object.hasOwn(ParserContext.systemVariables, argName)
                        ? ParserContext.systemVariables[argName].type
                        : resolveSetting(functions, argName)?.[1].type ?? "any";
                } else if (type === "raw" && primary === "voice") type = "string";
                collectArgValue(type, arg.valueSpan, ctx);
            }
            add("punctuation", arg.commaSpan);
        }
        add("punctuation", call.closeParenSpan);
        return true;
    };

    scan(0, source.length, parser);
    return { tokens: interleaveComments(tokens, commentSpans), calls };
}

/** 线性归并注释；未裁剪的值（如歌词行）会跨过注释，在注释处切开，保证输出有序且互不重叠 */
function interleaveComments(tokens: SyntaxToken[], comments: SourceSpan[]): SyntaxToken[] {
    if (comments.length === 0) return tokens;
    const out: SyntaxToken[] = [];
    let c = 0;
    for (const token of tokens) {
        const { kind, span } = token;
        let start = span.start;
        for (; c < comments.length && comments[c].start < span.end; c++) {
            const comment = comments[c];
            if (start < comment.start) out.push({ kind, span: { start, end: comment.start } });
            out.push({ kind: "comment", span: comment });
            start = Math.max(start, comment.end);
        }
        if (start < span.end) out.push(start === span.start ? token : { kind, span: { start, end: span.end } });
    }
    for (; c < comments.length; c++) out.push({ kind: "comment", span: comments[c] });
    return out;
}
