/** 表达式只读一次，变量和函数在实际使用时按当前作用域求值 */
import { Diagnostic, ErrorDiagnostic, isStackOverflow } from "../diagnostic.js";
import type { CallInfo, GrammarBraceNode, GrammarCallNode, GrammarCallNodeRaw, GrammarItem, GrammarNodeBase } from "./grammarType.js";
import type { LengthValue, SourceSpan } from "./types.js";
import type { ParserContext } from "./parserContext.js";
import { ASTFunctionNode, resolveSetting, type ASTNodeBase, type paramType } from "../functions/ASTtypes.js";
import type { GrammarParser } from "./grammar.js";
import { formatLength, parseLength } from "./parse-utils/length-utils.js";
import { decodeString, findClosingQuote } from "./parse-utils/string-utils.js";

/** 可调用值：内置函数（BuiltinFunction）与 `@fun` 定义的用户函数共用同一求值协议 */
export interface Callable {
    evaluate(ctx: ParserContext, call: GrammarCallNodeRaw): Value;
    /** `@fun(...)` 的原文区间，供 `@set` 序列化 */
    span?: SourceSpan;
}

/** 内容值（惰性乐谱）：语法记录与创建处的形参快照 */
export interface ContentValue extends SourceSpan {
    kind: "content";
    readonly nodes: readonly GrammarItem[];
    params?: Record<string, Value>;
}

export function isContentValue(value: any): value is ContentValue {
    return value?.kind === "content";
}

/** 表达式与变量的值类型表 */
export interface ValueMap {
    string: string;
    number: number;
    boolean: boolean;
    length: LengthValue;
    content: ContentValue;       // 惰性乐谱
    function: Callable;          // 用户函数（@fun）或内置函数
}
export type ValueType = keyof ValueMap;
/** 值：表达式的结果，变量、形参与参数默认值都存它 */
export type Value = ValueMap[ValueType];

/** 单段标识符（自定义变量名、形参名）；__proto__ 是 JS 对象的原型访问器，写入变量表会静默失效 */
export const IDENT_RE = /^(?!__proto__$)[\w$\/\|\-]\w*$/;

/** 值的类型：函数为 function，内容值为 content，长度为 length，其余同 typeof */
export function typeOf(value: any): ValueType {
    return (typeof value?.evaluate === "function" ? "function"
        : isContentValue(value) ? "content"
        : typeof value?.px === "number" ? "length"
        : typeof value) as ValueType;
}

/** 一元运算和二元运算共用运算符与右操作数，连续的左结合运算在同一层存放 */
type Term = { readonly op: string; readonly at: number; readonly right: Expr };

/** 表达式中的嵌套调用和乐谱块直接复用相应的语法节点，诊断随所属表达式延迟到取值时提交 */
export type Expr = GrammarNodeBase & Readonly<
    | GrammarCallNodeRaw
    | GrammarBraceNode
    | { kind: "literal"; value: string | number | boolean | LengthValue; syntaxKind?: "label" | "property"; offsets?: readonly number[] }
    | { kind: "variable"; name: string }
    | { kind: "operator" } & Term
    | { kind: "binary"; left: Expr; terms: readonly Term[] }
    | { kind: "group"; inner: Expr; closed: boolean }
    | { kind: "invalid"; items: readonly Expr[] }
>;

/**
 * 解码已定界的文字，非法转义时保留原文并记下警告
 * 文字跨行拼接后，用 offsets 把警告区间换算回原文位置
 */
export function stringLiteral(text: string, span: SourceSpan, quoted = false, offsets?: readonly number[]): Expr & { kind: "literal"; value: string } {
    const raw = quoted ? text.slice(1, -1) : text;
    const value = decodeString(raw, offsets ?? span.start + (quoted ? 1 : 0));
    if (typeof value === "string") return { kind: "literal", value, span, offsets };
    return { kind: "literal", value: raw, span, offsets, diagnostics: [value] };
}

// 优先级越高越先结合，同级从左到右
const OPS: Record<string, { priority: number; run: (x: any, y: any) => any }> = {
    "||": { priority: 1, run: (x, y) => x || y },
    "&&": { priority: 2, run: (x, y) => x && y },
    "==": { priority: 3, run: (x, y) => x === y },
    "!=": { priority: 3, run: (x, y) => x !== y },
    "<": { priority: 4, run: (x, y) => x < y },
    ">": { priority: 4, run: (x, y) => x > y },
    "<=": { priority: 4, run: (x, y) => x <= y },
    ">=": { priority: 4, run: (x, y) => x >= y },
    "+": { priority: 5, run: (x, y) => x + y },
    "-": { priority: 5, run: (x, y) => x - y },
    "*": { priority: 6, run: (x, y) => x * y },
    "/": { priority: 6, run: (x, y) => x / y },
};

const WORD = /[\w.]+/y;
export const NAME = /[\w./$|-][\w.]*/y;
/** 读取连续的词，例如 1.5em。名字首位可以有符号，@-x-1 读作 @-x 减 1 */
export function wordEnd(source: string, at: number, end: number, pattern = WORD) {
    pattern.lastIndex = at;
    return pattern.test(source) ? Math.min(end, pattern.lastIndex) : at;
}

function negate(value: number | LengthValue) {
    return typeof value === "number" ? -value : { px: -value.px || 0, em: -value.em || 0 };
}

/**
 * 读取一个实参内的表达式，停在同层逗号、右括号或所属乐谱块的右花括号之前
 * expr.span 止于最后一个记号，stop 已跳过尾部空白和注释
 * 输入不完整时仍保留后续可识别的结构，例如 1 @f() 中缺运算符，编辑器仍能定位 @f()
 */
export function readExpr(parser: GrammarParser, start: number, end = parser.limit): { expr: Expr; stop: number } {
    end = Math.min(end, parser.limit);
    const { source, inBrace } = parser;
    const diagnostics: Diagnostic[] = [];
    let last = start, pos = parser.skipWhitespace(start, end, true);
    const boundary = (grouped = false) => pos >= end || source[pos] === ")"
        || inBrace && source[pos] === "}" || !grouped && source[pos] === ",";
    const advance = (to: number) => {
        last = to;
        pos = parser.skipWhitespace(to, end, true);
    };
    // 读取操作数时收集语法诊断，即使求值时发生短路
    const take = (expr: Expr) => {
        if (expr.diagnostics) diagnostics.push(...expr.diagnostics);
        advance(expr.span.end);
        return expr;
    };
    const unexpected = (span: SourceSpan) => {
        // 同一表达式从首个语法错误恢复时，后续无效字符不重复报错
        if (!(diagnostics.at(-1) instanceof ErrorDiagnostic))
            diagnostics.push(Diagnostic.error.ExprSyntax(source.slice(span.start, span.end), span));
    };

    const primary = (): Expr => {
        if (boundary()) {
            diagnostics.push(Diagnostic.error.ExprIncomplete(pos >= end ? { start, end: last } : { start: pos, end: pos + 1 }));
            return { kind: "invalid", items: [], span: { start: last, end: last } };
        }
        const at = pos, ch = source[at];
        if (ch === "(") {
            advance(at + 1);
            const inner = sequence(true);
            const closed = pos < end && source[pos] === ")";
            if (closed) advance(pos + 1);
            // 只输入左括号时，缺少操作数的诊断已经覆盖了它
            else if (last > at + 1) diagnostics.push(Diagnostic.error.ExprIncomplete({ start: at, end: at + 1 }));
            return { kind: "group", inner, closed, span: { start: at, end: last } };
        }
        const sign = ch === "+" || ch === "-";
        const signed = sign && at + 1 < end && /[\d.]/.test(source[at + 1]);
        if (ch === "!" || sign && !signed) {
            advance(at + 1);
            const right = primary();
            return { kind: "operator", op: ch, at, right, span: { start: at, end: last } };
        }
        if (ch === "{") return take(parser.readBrace(at, end, true));
        if (ch === "@") {
            const to = wordEnd(source, at + 1, end, NAME);
            if (to > at + 1) return take(parser.readCall(at, end, to)
                ?? { kind: "variable", name: source.slice(at + 1, to), span: { start: at, end: to } });
        }
        if (ch === '"') {
            const close = findClosingQuote(source, at, end);
            const span = { start: at, end: close < 0 ? end : close + 1 };
            if (close >= 0) return take(stringLiteral(source.slice(at, span.end), span, true));
            // 未闭合时字符串延伸到读取上限，诊断只标开引号
            diagnostics.push(Diagnostic.error.ExprIncomplete({ start: at, end: at + 1 }));
            return take({ kind: "literal", value: source.slice(at + 1, end), span });
        }
        const wordStart = signed ? at + 1 : at;
        let to = wordEnd(source, wordStart, end);
        // 数字和长度字面量里的指数符号属于同一个词，例如 1e-3px
        if (to + 1 < end && /[+-]/.test(source[to]) && /\d/.test(source[to + 1]) && /^[\d.]+e$/i.test(source.slice(wordStart, to)))
            to = wordEnd(source, to + 1, end);
        const span = { start: at, end: Math.max(at + 1, to) };
        const word = source.slice(wordStart, span.end);
        if (word === "true" || word === "false") return take({ kind: "literal", value: word === "true", span });
        if (/^\.?\d/.test(word)) {
            const num = Number(word);
            const value = Number.isNaN(num) ? parseLength(word) : num;
            if (value === null) diagnostics.push(Diagnostic.error.InvalidLength(word, span));
            else if (value === Infinity) diagnostics.push(Diagnostic.error.InvalidResult(span));
            else return take({ kind: "literal", value: ch === "-" ? negate(value) : value, span });
        } else unexpected(span);
        return take({ kind: "invalid", items: [], span });
    };

    const binary = (minimum: number): Expr => {
        const left = primary();
        let terms: Term[] | undefined;
        while (!boundary()) {
            const pair = pos + 1 < end ? source.slice(pos, pos + 2) : "";
            const op = OPS[pair] ? pair : source[pos];
            const rule = OPS[op];
            if (!rule || rule.priority < minimum) break;
            const at = pos;
            advance(at + op.length);
            const right = binary(rule.priority + 1);
            (terms ??= []).push({ op, at, right });
        }
        return terms ? { kind: "binary", left, terms, span: { start: left.span.start, end: last } } : left;
    };

    const sequence = (grouped: boolean): Expr => {
        const first = binary(1);
        if (boundary(grouped)) return first;
        unexpected({ start: pos, end: Math.max(pos + 1, wordEnd(source, pos, end)) });
        const items = [first];
        while (!boundary(grouped)) {
            if (source[pos] === ",") advance(pos + 1);
            else items.push(binary(1));
        }
        return { kind: "invalid", items, span: { start: first.span.start, end: last } };
    };

    const expr = sequence(false);
    return { expr: diagnostics.length ? { ...expr, diagnostics } : expr, stop: pos };
}

/** 检查本表达式的结构和字面量，只有真正进入实参时才提交它的诊断 */
export function evalExpr(ctx: ParserContext, expr: Expr): Value {
    if (expr.diagnostics) ctx.report(expr.diagnostics);
    return evaluate(ctx, expr);
}

/** 在当前作用域求值，短路分支不查名字、不调用函数、不做类型检查 */
function evaluate(ctx: ParserContext, expr: Expr): Value {
    const { span } = expr;
    switch (expr.kind) {
        case "literal": return expr.value;
        case "group": return evaluate(ctx, expr.inner);
        case "brace": return ctx.quote({ start: span.start + 1, end: span.end - 1 }, expr.children);
        case "call": return invoke(ctx, expr, false);
        case "variable": {
            const value = getVariable(ctx, expr.name) ?? ctx.functions.get(expr.name.toLowerCase());
            if (value === undefined) throw Diagnostic.error.UndefinedName(expr.name, span);
            return value;
        }
        case "operator": {
            const op = expr.op, value = evaluate(ctx, expr.right);
            if (op === "!") {
                if (typeof value === "boolean") return !value;
            } else if (typeof value === "number" || typeof value === "object" && "px" in value)
                return op === "+" ? value : negate(value);
            throw Diagnostic.error.OperandType(op, typeOf(value), span);
        }
        case "binary": {
            let value = evaluate(ctx, expr.left);
            for (const { op, right } of expr.terms) {
                const range = right.span.end === span.end ? span : { start: span.start, end: right.span.end };
                if (op === "&&" || op === "||") {
                    if (typeof value !== "boolean") throw Diagnostic.error.OperandType(op, typeOf(value), range);
                    if (value === (op === "||")) continue;
                }
                value = operate(op, value, evaluate(ctx, right), range, ctx);
            }
            return value;
        }
        case "invalid": throw Diagnostic.error.ExprIncomplete(span);
    }
}

const TEXT_TYPES = ["string", "number", "boolean", "length"];

/** 二元运算，每行一条类型规则；长度加减与数乘按 px/em 分量独立运算，比较与相除按当前字号换算 */
function operate(op: string, a: any, b: any, span: SourceSpan, ctx: ParserContext): any {
    const ta = typeOf(a), tb = typeOf(b), f = OPS[op].run;
    const logic = op === "&&" || op === "||", equal = op === "==" || op === "!=";
    // 数值结果须是有限数（排除除以零、溢出），布尔结果原样返回
    const finite = (x: any) => {
        if (typeof x === "number" && !Number.isFinite(x)) throw Diagnostic.error.InvalidResult(span);
        return x;
    };
    const norm = (x: number) => finite(x) || 0;
    if (ta === "boolean" && tb === "boolean" && (logic || equal)) return f(a, b);
    if (ta === "string" && tb === "string" && equal) return f(a, b);
    if (ta === "number" && tb === "number" && !logic) return finite(f(a, b));
    if (ta === "length" && tb === "length" && !logic && op !== "*") {
        return op === "+" || op === "-"
            ? { px: norm(f(a.px, b.px)), em: norm(f(a.em, b.em)) }
            : finite(f(ctx.length2px(a), ctx.length2px(b)));
    }
    if (ta === "length" && tb === "number" && (op === "*" || op === "/")) return { px: norm(f(a.px, b)), em: norm(f(a.em, b)) };
    if (ta === "number" && tb === "length" && op === "*") return { px: norm(a * b.px), em: norm(a * b.em) };
    if (op === "+" && (ta === "string" || tb === "string") && TEXT_TYPES.includes(ta) && TEXT_TYPES.includes(tb)) return toText(a) + toText(b);
    throw Diagnostic.error.OperandType(op, `${ta}, ${tb}`, span);
}

/** + 拼接时转为文字：长度格式化为 px/em 形式 */
function toText(value: any): string {
    return typeof value?.px === "number" ? formatLength(value) : String(value);
}

/** `@名字` 读到的值：自定义变量、系统选项，或 `函数.参数` 当前的默认值；读不到为 undefined */
function getVariable(ctx: ParserContext, name: string): any {
    name = name.toLowerCase();
    const setting = resolveSetting(ctx.functions, name);
    if (setting) name = setting[0];
    const value = Object.hasOwn(ctx.variables, name) ? ctx.variables[name] : setting?.[1].default;
    // 字号以 px 数字存储，读出时还原成声明的长度类型
    return name === "fontsize" && typeof value === "number" ? { px: value, em: 0 } : value ?? undefined;
}

/** 对实参求值并检查目标类型，any 接受所有表达式值 */
export function evalArg(ctx: ParserContext, expr: Expr, type: paramType, required: boolean): Value | null {
    const { span } = expr;
    let value: Value;
    try {
        value = evalExpr(ctx, expr);
    } catch (e) {
        // 表达式嵌套（括号、用户函数递归）只受调用栈限制，栈耗尽时在仍有余量的最内层参数处转为诊断
        return ctx.skipArg(isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep(span) : e, required);
    }
    if (type === "any") return value;
    const t = typeOf(value);
    if (t !== type) return ctx.skipArg(Diagnostic.error.ValueType(ctx.source.slice(span.start, span.end), t, type, span), required);
    return value;
}

/** 未声明的命名参数逐个警告，多余的位置参数合并警告，返回最后一个已处理的下标 */
export function warnExtraArg(ctx: ParserContext, { name, args }: CallInfo, index: number) {
    const { nameSpan, span } = args[index];
    if (nameSpan) {
        const written = ctx.source.slice(nameSpan.start, nameSpan.end);
        ctx.diagnostics.push(Diagnostic.warning.UnknownArg(name, written, span));
        return index;
    }
    // 位置参数都在命名参数之前，第一个多余的位置就是可接收的个数
    let last = index;
    while (last + 1 < args.length && !args[last + 1].name) last++;
    ctx.diagnostics.push(Diagnostic.warning.TooManyPosArgs(name, index, last + 1, { start: span.start, end: args[last].span.end }));
    return last;
}

/**
 * 统一调用分派：inScore 为 true 时在乐谱语境返回 AST 节点（命中节点函数直构造，其余求值后展开内容或忽略）；
 * 为 false 时在表达式语境返回 Value
 */
export function invoke(ctx: ParserContext, call: GrammarCallNode, inScore: true): ASTNodeBase;
export function invoke(ctx: ParserContext, call: GrammarCallNodeRaw, inScore: false): Value;
export function invoke(ctx: ParserContext, node: GrammarCallNode, inScore: boolean): any {
    // 语法糖已按节点函数的约定组好参数，缺少对应的 parse 属于注册错误
    if (node.typed) {
        const name = node.name.toLowerCase();
        const registered = ctx.functions.get(name);
        if (typeof registered?.parse !== "function")
            throw new TypeError(`Syntax sugar requires a registered node function: @${name}`);
        return registered.parse(ctx, node);
    }
    const call = node.info;
    const target = node.target ?? getVariable(ctx, call.name);
    if (inScore && target?.def && target.parse) return target.parse(ctx, node);
    let value: Value | undefined;
    if (typeof target?.evaluate === "function") value = target.evaluate(ctx, node);
    else if (isContentValue(target)) {
        // 内容变量没有参数，直接报告多余实参
        for (let i = 0; i < call.args.length; i++) i = warnExtraArg(ctx, call, i);
        value = target;
    } else {
        const kind = target === undefined ? "UnknownFunction" : "NotAFunction";
        if (!inScore || ctx.variables.strict) throw Diagnostic.error[kind](call.name, call.span);
        ctx.diagnostics.push(Diagnostic.warning[kind](call.name, call.span));
    }
    if (!inScore) return value;
    if (isContentValue(value)) return ctx.expandContent(value, call.span)!;
    if (value !== undefined) ctx.diagnostics.push(Diagnostic.warning.UnusedValue(typeOf(value), call.span));
    return new ASTFunctionNode(call.span, null);    // 保留位置，对标签透明
}
