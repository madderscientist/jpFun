/**
 * 元编程的求值：表达式、名字、调用都在这里
 * 解析器的入口只有两个：参数不是字面量时 evalArg，乐谱中调用的不是节点函数时 callInScore
 */
import { Diagnostic } from "../diagnostic.js";
import type { CallInfo } from "./grammarType.js";
import type { SourceSpan } from "./types.js";
import type { ParserContext } from "./parserContext.js";
import { argValues, ASTBraceNode, ASTFunctionNode, resolveSetting, type ASTNodeBase, type ContentPart, type ContentValue, type FunctionValue, type paramType, type paramValue, type Value } from "../functions/ASTtypes.js";
import { readBrace } from "./parse-utils/brace-utils.js";
import { checkCall, readCall } from "./parse-utils/call-utils.js";
import { parseLength } from "./parse-utils/length-utils.js";
import { findClosingQuote, parseString } from "./parse-utils/string-utils.js";

/** 单段标识符（自定义变量名、形参名）；__proto__ 是 JS 对象的原型访问器，写入变量表会静默失效 */
export const IDENT_RE = /^(?!__proto__$)[A-Za-z_]\w*$/;

/** 值的类型：内容值（片段数组）为 content，长度为 length，用户函数为 function，其余同 typeof */
export function typeOf(value: any): string {
    return Array.isArray(value) ? "content" : value?.unit ? "length" : value?.body ? "function" : typeof value;
}

// 二元运算符，优先级从低到高；同级中较长的写在前面
const LEVELS = [["||"], ["&&"], ["==", "!="], ["<=", ">=", "<", ">"], ["+", "-"], ["*", "/"]];
/** 词：名字、数字、长度、true/false 都是一段连续的字母、数字、_ 和 . */
const WORD_RE = /[\w.]/;
const SPACE_RE = /\s/;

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

    /** 从 at 开始的词的结束位置；at 处不是词时返回 at */
    const wordEnd = (at: number) => {
        while (at < end && WORD_RE.test(source[at])) at++;
        return at;
    };
    /** 跳过空白（含换行） */
    const space = () => { while (pos < end && SPACE_RE.test(source[pos])) pos++; };
    /** 报告 at 处的词，不是词时报告单个字符 */
    const unexpected = (at = pos) => {
        const to = Math.max(wordEnd(at), at + 1);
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
            return ch === "!" ? !value : ch === "+" ? value : type === "number" ? -value : { value: -value.value, unit: value.unit };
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
            const text = parseString(source.slice(start, pos));
            if (typeof text === "string") return text;
            // 非法 \u 只警告，保留原文继续求值，与 string 参数一致
            text.span.start += start;
            text.span.end += start;
            ctx.diagnostics.push(text);
            return source.slice(start + 1, close);
        }
        if (ch === "{") {
            const close = readBrace(source, pos, end);
            if (close < 0) throw Diagnostic.error.ExprIncomplete({ start, end: start + 1 });
            pos = close + 1;
            return quote(ctx, start + 1, close);
        }
        if (ch === "@") {
            // 名字紧跟 ( 是调用；符号别名（如 @-）只能是调用
            const nameEnd = wordEnd(pos + 1);
            if (nameEnd === pos + 1 || nameEnd < end && source[nameEnd] === "(") {
                const call = readCall(source, pos, end);
                if (!call) throw unexpected();
                checkCall(call);
                pos = call.span.end;
                return skip ? undefined : invoke(ctx, call, false);
            }
            pos = nameEnd;
            if (skip) return undefined;
            const name = source.slice(start + 1, pos);
            const value = getVariable(ctx, name);
            if (value === undefined) throw Diagnostic.error.UndefinedName(name, { start, end: pos });
            return value;
        }
        // 剩下的只能是词；其他字符（如 #、=）为空词，报语法错误
        pos = wordEnd(pos);
        const word = source.slice(start, pos);
        if (word === "true" || word === "false") return word === "true";
        if (!/^\.?\d/.test(word)) throw unexpected(start);
        // 与 M0 的推断一致：先按数字，再按长度
        const value = Number(word);
        if (Number.isFinite(value)) return value;
        if (!Number.isNaN(value)) throw Diagnostic.error.InvalidResult({ start, end: pos });
        const length = parseLength(word);
        if (!length) throw Diagnostic.error.InvalidLength(word, { start, end: pos });
        return length;
    };

    // 必须消费整个区间，如 `1 2` 剩下的 2 报错
    const value = binary(0);
    space();
    if (pos < end) throw unexpected();
    return value;
}

/** 二元运算，每行一条类型规则；长度同单位时保留单位，否则换算成 px */
function operate(op: string, a: any, b: any, span: SourceSpan, ctx: ParserContext): any {
    const ta = typeOf(a), tb = typeOf(b), f = OPS[op];
    const logic = op === "&&" || op === "||", equal = op === "==" || op === "!=";
    // 数值结果须是有限数（排除除以零、溢出），布尔结果原样返回
    const finite = (x: any) => {
        if (typeof x === "number" && !Number.isFinite(x)) throw Diagnostic.error.InvalidResult(span);
        return x;
    };
    if (ta === "boolean" && tb === "boolean" && (logic || equal)) return f(a, b);
    if (ta === "string" && tb === "string" && equal) return f(a, b);
    if (ta === "number" && tb === "number" && !logic) return finite(f(a, b));
    if (ta === "length" && tb === "length" && !logic && op !== "*") {
        const same = a.unit === b.unit;
        const x = same ? a.value : ctx.length2px(a), y = same ? b.value : ctx.length2px(b);
        return op === "+" || op === "-" ? { value: finite(f(x, y)), unit: same ? a.unit : "px" } : finite(f(x, y));
    }
    if (ta === "length" && tb === "number" && (op === "*" || op === "/")) return { value: finite(f(a.value, b)), unit: a.unit };
    if (ta === "number" && tb === "length" && op === "*") return { value: finite(a * b.value), unit: b.unit };
    if (ta === "content" && tb === "content" && op === "+") {
        ctx.spend(span, a.length + b.length);
        return a.concat(b);
    }
    if (op === "+" && (ta === "string" || tb === "string") && TEXT_TYPES.includes(ta) && TEXT_TYPES.includes(tb)) return toText(a) + toText(b);
    throw Diagnostic.error.OperandType(op, `${ta}, ${tb}`, span);
}

/** + 拼接时转为文字：长度写成数值加单位，如 2em */
function toText(value: any): string {
    return value.unit ? value.value + value.unit : String(value);
}

/** `@名字` 读到的值：自定义变量、系统选项，或 `函数.参数` 当前的默认值；读不到为 undefined */
export function getVariable(ctx: ParserContext, name: string): any {
    name = name.toLowerCase();
    const setting = resolveSetting(ctx.functions, name);
    if (setting) name = setting[0];
    const value = Object.hasOwn(ctx.variables, name) ? ctx.variables[name] : setting?.[1].default;
    // 字号以 px 数字存储，读出时还原成声明的长度类型
    return name === "fontsize" && typeof value === "number" ? { value, unit: "px" } : value ?? undefined;
}

/**
 * 参数不是该类型的字面量时（parseArgWithType 的回落）：按表达式求值，结果类型须与参数一致（规范 §6）
 * any 不查类型，内容值保持未展开；内容参数得到内容值时就地展开
 */
export function evalArg(ctx: ParserContext, span: SourceSpan, type: paramType, required: boolean): paramValue | null {
    let value: any;
    try {
        value = evalExpr(ctx, span);
    } catch (e) {
        return ctx.skipArg(e, required);
    }
    if (type === "any") return value;
    const t = typeOf(value);
    if (t !== type) return ctx.skipArg(Diagnostic.error.ValueType(ctx.source.slice(span.start, span.end), t, type, span), required);
    return t === "content" ? expand(ctx, value, span, required) : value;
}

/** 乐谱中不构造节点的调用：放置调用的值，内容值就地展开，其他值警告后忽略 */
export function callInScore(ctx: ParserContext, call: CallInfo): ASTNodeBase {
    const value = invoke(ctx, call, true);
    if (Array.isArray(value)) return expand(ctx, value, call.span, true)!;
    if (value !== undefined) ctx.diagnostics.push(Diagnostic.warning.UnusedValue(typeOf(value), call.span));
    return new ASTFunctionNode(call.span, null);    // 保留位置，对标签透明
}

/**
 * 调用的值：值函数、用户函数求值，内容变量是它的内容；节点函数产生乐谱，值是这次调用的原文，放置时才解析
 * 不能调用的名字在表达式中报错，在乐谱中警告（严格模式报错）后跳过，返回 undefined
 */
function invoke(ctx: ParserContext, call: CallInfo, inScore: boolean): any {
    const name = call.name.toLowerCase(), fn = ctx.functions.get(name);
    if (fn) return "evaluate" in fn ? fn.evaluate(ctx, call) : quote(ctx, call.span.start, call.span.end);
    const value = getVariable(ctx, name);
    if (value?.body) return evalExpr(bind(ctx, value, call), value.body);
    if (Array.isArray(value)) {
        ctx.resolveArgs({ args: [] }, call);  // 内容变量没有参数，传参只得到警告
        return value;
    }
    const kind = value === undefined ? "UnknownFunction" : "NotAFunction";
    if (!inScore || ctx.variables.strict) throw Diagnostic.error[kind](call.name, call.span);
    ctx.diagnostics.push(Diagnostic.warning[kind](call.name, call.span));
}

/** 调用用户函数：实参在调用处求值，作为形参进入新的子上下文，函数体在其中求值；其他名字与设置按调用处查找 */
function bind(ctx: ParserContext, fn: FunctionValue, call: CallInfo): ParserContext {
    const values = argValues(fn, ctx.resolveArgs(fn, call), ctx, call.name, call.span);
    // 形参都是 any 类型，实参不展开
    const params = Object.fromEntries(fn.args.map((arg, i) => [arg.name!, values[i] as Value]));
    return withParams(ctx.enter(call.span), params);
}

/** 写入形参：其值对子上下文可见，并由其中创建的内容值记下 */
function withParams(sub: ParserContext, params: Record<string, Value>): ParserContext {
    const names = Object.keys(params);
    if (!names.length) return sub;
    Object.assign(sub.variables, params);
    sub.params = (sub.params ?? []).concat(names);
    return sub;
}

/** 一段乐谱原文作为内容值，记下当前形参的值 */
function quote(ctx: ParserContext, start: number, end: number): ContentValue {
    const part: ContentPart = { start, end };
    if (ctx.params) part.params = Object.fromEntries(ctx.params.map(name => [name, ctx.variables[name]]));
    return [part];
}

/**
 * 展开内容值：在新的子上下文中依次解析各片段，作用域相通，如同原文拼接；片段记下的形参只在本片段内有效
 * 结果包成位于展开处的大括号；失败时按 skipArg 处理
 */
function expand(ctx: ParserContext, value: ContentValue, at: SourceSpan, required: boolean): ASTNodeBase | null {
    const from = ctx.labelableNodes.length;
    try {
        const sub = ctx.enter(at, value.length);
        for (const { start, end, params } of value) {
            if (!params) {
                sub.parse(start, end);
                continue;
            }
            const names = sub.params, outer = { ...sub.variables };
            withParams(sub, params).parse(start, end);
            for (const name in params) sub.variables[name] = outer[name];
            sub.params = names;
        }
        return new ASTBraceNode({ start: at.start, end: at.end }, sub.nodes, null);
    } catch (e) {
        return ctx.skipArg(e, required, from);
    }
}
