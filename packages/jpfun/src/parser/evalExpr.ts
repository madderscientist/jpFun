/**
 * 元编程的求值：值域、表达式、名字、调用都在这里
 * 解析器的入口只有两个：参数不是字面量时 evalArg，乐谱中调用时 invoke(..., true)
 */
import { Diagnostic, isStackOverflow } from "../diagnostic.js";
import type { CallInfo, GrammarCallNode } from "./grammarType.js";
import type { LengthValue, SourceSpan } from "./types.js";
import type { ParserContext } from "./parserContext.js";
import { ASTFunctionNode, resolveSetting, type ASTNodeBase, type paramType } from "../functions/ASTtypes.js";
import { readBrace } from "./parse-utils/brace-utils.js";
import { checkCall, readCall } from "./parse-utils/call-utils.js";
import { formatLength, parseLength } from "./parse-utils/length-utils.js";
import { findClosingQuote } from "./parse-utils/string-utils.js";

/** 可调用值：内置函数（BuiltinFunction）与 `@fun` 定义的用户函数共用同一求值协议 */
export interface Callable {
    evaluate(ctx: ParserContext, call: CallInfo): Value;
    /** `@fun(...)` 的原文区间，供 `@set` 序列化 */
    span?: SourceSpan;
}

/** 内容值（惰性乐谱）：原文区间加上创建处所在函数调用的形参快照 */
export interface ContentValue extends SourceSpan {
    kind: "content";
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
    content: ContentValue;       // 惰性乐谱（原文区间）
    function: Callable;          // 用户函数（@fun）或内置函数
}
export type ValueType = keyof ValueMap;
/** 值：表达式的结果，变量、形参与参数默认值都存它 */
export type Value = ValueMap[ValueType];

/** 单段标识符（自定义变量名、形参名）；__proto__ 是 JS 对象的原型访问器，写入变量表会静默失效 */
export const IDENT_RE = /^(?!__proto__$)[A-Za-z_]\w*$/;

/** 值的类型：函数为 function，内容值为 content，长度为 length，其余同 typeof */
export function typeOf(value: any): ValueType {
    return (typeof value?.evaluate === "function" ? "function"
        : isContentValue(value) ? "content"
        : typeof value?.px === "number" ? "length"
        : typeof value) as ValueType;
}

// 二元运算符，优先级从低到高；同级中较长的写在前面
const LEVELS = [["||"], ["&&"], ["==", "!="], ["<=", ">=", "<", ">"], ["+", "-"], ["*", "/"]];
/** 全部运算符（二元与一元 !），双字符的都在前，按顺序找到的就是最长匹配；编辑器着色共用 */
export const OPERATORS = [...LEVELS.flat(), "!"];
/** 词：名字、数字、长度、true/false 都是一段连续的字母、数字、_ 和 . */
const WORD_RE = /[\w.]/;
const SPACE_RE = /\s/;

/** 从 at 开始的词的结束位置；at 处不是词时返回 at */
export function wordEnd(source: string, at: number, end: number): number {
    while (at < end && WORD_RE.test(source[at])) at++;
    return at;
}

/**
 * 表达式中 at 处的 `@`：名字紧跟 `(`，或没有名字（符号别名如 `@-`）时是调用，返回 readCall 的结果（读不出为 null）；
 * 否则是名字引用，返回名字的结束位置。按词切名字，所以 `@gap-(@d)` 是 `@gap` 减去括号
 */
export function readAt(source: string, at: number, end: number): CallInfo | null | number {
    const nameEnd = wordEnd(source, at + 1, end);
    return nameEnd === at + 1 || nameEnd < end && source[nameEnd] === "(" ? readCall(source, at, end) : nameEnd;
}

/** 词字面量：true/false、数字（先按数字，与 M0 的推断一致）、长度；不以数字开头的为 undefined，以数字开头却不是数字或长度的为 null */
export function parseWord(word: string): boolean | number | LengthValue | null | undefined {
    if (word === "true" || word === "false") return word === "true";
    if (!/^\.?\d/.test(word)) return undefined;
    const value = Number(word);
    return Number.isNaN(value) ? parseLength(word) : value;
}

const OPS: Record<string, (x: any, y: any) => any> = {
    "||": (x, y) => x || y, "&&": (x, y) => x && y,
    "==": (x, y) => x === y, "!=": (x, y) => x !== y,
    "<": (x, y) => x < y, "<=": (x, y) => x <= y, ">": (x, y) => x > y, ">=": (x, y) => x >= y,
    "+": (x, y) => x + y, "-": (x, y) => x - y, "*": (x, y) => x * y, "/": (x, y) => x / y,
};
const TEXT_TYPES = ["string", "number", "boolean", "length"];

/** 求 span 内的表达式，出错时抛出诊断 */
export function evalExpr(ctx: ParserContext, span: SourceSpan): any {
    const source = ctx.source, end = span.end;
    let pos = span.start;
    /** 大于 0 时处于被短路的一侧：照常检查语法和字面量，但不读名字、不调用、不检查类型 */
    let skip = 0;

    /** 跳过空白（含换行） */
    const space = () => { while (pos < end && SPACE_RE.test(source[pos])) pos++; };
    /** 报告 at 处的词，不是词时报告单个字符 */
    const unexpected = (at = pos) => {
        const to = Math.max(wordEnd(source, at, end), at + 1);
        return Diagnostic.error.ExprSyntax(source.slice(at, to), { start: at, end: to });
    };

    /**
     * 第 level 级的二元运算：操作数交给更高一级，同级运算符从左到右结合
     * start 是本级最左操作数的起点，出错时区间覆盖到当前位置
     */
    const binary = (level: number): any => {
        if (level === LEVELS.length) return unary();
        space();
        const start = pos;
        let left = binary(level + 1);
        for (;;) {
            space();
            const op = LEVELS[level].find(op => pos + op.length <= end && source.startsWith(op, pos));
            if (!op) return left;
            pos += op.length;
            // || 遇 true、&& 遇 false 时结果已定，跳过右侧；左侧不是布尔时也跳过右侧，再报错
            const lazy = !skip && (op === "||" || op === "&&") && left !== (op === "&&");
            if (lazy) skip++;
            const right = binary(level + 1);
            if (lazy) skip--;
            if (lazy && typeof left !== "boolean") throw Diagnostic.error.OperandType(op, typeOf(left), { start, end: pos });
            if (!lazy && !skip) left = operate(op, left, right, { start, end: pos }, ctx);
        }
    };

    /** 一元 ! - +，可以连写（--1、!!true） */
    const unary = (): any => {
        space();
        const start = pos, ch = source[pos];
        if (pos >= end || ch !== "!" && ch !== "-" && ch !== "+") return primary();
        pos++;
        const value = unary();
        if (skip) return value;
        const type = typeOf(value);
        if (ch === "!" ? type === "boolean" : type === "number" || type === "length")
            return ch === "!" ? !value : ch === "+" ? value : type === "number" ? -value : { px: -value.px || 0, em: -value.em || 0 };
        throw Diagnostic.error.OperandType(ch, type, { start, end: pos });
    };

    /** 操作数：分组、字符串、内容、@名字 或调用、词（数字、长度、true/false）；按首字符分派 */
    const primary = (): any => {
        const start = pos, ch = source[pos];
        // 该有操作数的地方到了结尾或遇到 )，如 `1 +`、`()`
        if (pos >= end || ch === ")") throw Diagnostic.error.ExprIncomplete(pos >= end ? span : { start, end: start + 1 });
        if (ch === "(") {
            pos++;
            const value = binary(0);
            space();
            if (pos >= end) throw Diagnostic.error.ExprIncomplete({ start, end: start + 1 });
            if (source[pos] !== ")") throw unexpected();
            pos++;
            return value;
        }
        if (ch === '"') {
            const close = findClosingQuote(source, pos, end);
            if (close < 0) throw Diagnostic.error.ExprIncomplete({ start, end: start + 1 });
            pos = close + 1;
            return ctx.parseText({ start, end: pos })!;
        }
        if (ch === "{") {
            const close = readBrace(source, pos, end);
            if (close < 0) throw Diagnostic.error.ExprIncomplete({ start, end: start + 1 });
            pos = close + 1;
            return ctx.quote({ start: start + 1, end: close });
        }
        if (ch === "@") {
            const read = readAt(source, pos, end);
            if (read === null) throw unexpected();
            if (typeof read !== "number") {
                checkCall(read);
                pos = read.span.end;
                return skip ? undefined : invoke(ctx, read, false);
            }
            pos = read;
            if (skip) return undefined;
            const name = source.slice(start + 1, pos);
            const value = getVariable(ctx, name) ?? ctx.functions.get(name.toLowerCase());
            if (value === undefined) throw Diagnostic.error.UndefinedName(name, { start, end: pos });
            return value;
        }
        // 剩下的只能是词；其他字符（如 #、=）为空词，报语法错误
        pos = wordEnd(source, pos, end);
        const word = source.slice(start, pos), value = parseWord(word);
        if (value === undefined) throw unexpected(start);
        if (value === null) throw Diagnostic.error.InvalidLength(word, { start, end: pos });
        if (value === Infinity) throw Diagnostic.error.InvalidResult({ start, end: pos });
        return value;
    };

    // 必须消费整个区间，如 `1 2` 剩下的 2 报错
    const value = binary(0);
    space();
    if (pos < end) throw unexpected();
    return value;
}

/** 二元运算，每行一条类型规则；长度加减与数乘按 px/em 分量独立运算，比较与相除按当前字号换算 */
function operate(op: string, a: any, b: any, span: SourceSpan, ctx: ParserContext): any {
    const ta = typeOf(a), tb = typeOf(b), f = OPS[op];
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
export function getVariable(ctx: ParserContext, name: string): any {
    name = name.toLowerCase();
    const setting = resolveSetting(ctx.functions, name);
    if (setting) name = setting[0];
    const value = Object.hasOwn(ctx.variables, name) ? ctx.variables[name] : setting?.[1].default;
    // 字号以 px 数字存储，读出时还原成声明的长度类型
    return name === "fontsize" && typeof value === "number" ? { px: value, em: 0 } : value ?? undefined;
}

/**
 * 参数不是该类型的字面量时（parseArgWithType 的回落）：按表达式求值，结果类型须与参数一致
 * any 不查类型，直接返回表达式结果
 */
export function evalArg(ctx: ParserContext, span: SourceSpan, type: paramType, required: boolean): Value | null {
    let value: any;
    try {
        value = evalExpr(ctx, span);
    } catch (e) {
        // 表达式嵌套（括号、用户函数递归）只受调用栈限制，栈耗尽时在仍有余量的最内层参数处转为诊断
        return ctx.skipArg(isStackOverflow(e) ? Diagnostic.error.ExpansionTooDeep(span) : e, required);
    }
    if (type === "any") return value;
    const t = typeOf(value);
    if (t !== type) return ctx.skipArg(Diagnostic.error.ValueType(ctx.source.slice(span.start, span.end), t, type, span), required);
    return value;
}

/**
 * 统一调用分派：inScore 为 true 时在乐谱语境返回 AST 节点（命中节点函数直构造，其余求值后展开内容或忽略）；
 * 为 false 时在表达式语境返回 Value
 */
export function invoke(ctx: ParserContext, call: GrammarCallNode, inScore: true): ASTNodeBase;
export function invoke(ctx: ParserContext, call: CallInfo, inScore: false): Value;
export function invoke(ctx: ParserContext, call: GrammarCallNode | (CallInfo & { typed?: never }), inScore: boolean): any {
    const name = call.name.toLowerCase();
    const registered = ctx.functions.get(name);
    // 语法糖已按节点函数的约定组好参数，缺少对应的 parse 属于注册错误
    if (call.typed) {
        if (typeof registered?.parse !== "function")
            throw new TypeError(`Syntax sugar requires a registered node function: @${name}`);
        return registered.parse(ctx, call);
    }
    const target = registered ?? getVariable(ctx, name);
    if (inScore && target?.def && target.parse) return target.parse(ctx, call);
    let value: Value | undefined;
    if (typeof target?.evaluate === "function") value = target.evaluate(ctx, call);
    else if (isContentValue(target)) {
        ctx.resolveArgs({ args: [] }, call);  // 内容变量没有参数，传参只得到警告
        value = target;
    } else {
        const kind = target === undefined ? "UnknownFunction" : "NotAFunction";
        if (!inScore || ctx.variables.strict) throw Diagnostic.error[kind](call.name, call.span);
        ctx.diagnostics.push(Diagnostic.warning[kind](call.name, call.span));
    }
    if (!inScore) return value;
    if (isContentValue(value)) return ctx.expandContent(value, call.span, true, false)!;
    if (value !== undefined) ctx.diagnostics.push(Diagnostic.warning.UnusedValue(typeOf(value), call.span));
    return new ASTFunctionNode(call.span, null);    // 保留位置，对标签透明
}
