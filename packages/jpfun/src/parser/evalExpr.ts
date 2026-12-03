import { Diagnostic } from "../diagnostic.js";
import type { CallInfo } from "./grammarType.js";
import type { LengthValue, SourceSpan } from "./types.js";
import { readBrace } from "./parse-utils/brace-utils.js";
import { readCall } from "./parse-utils/call-utils.js";
import { parseLength } from "./parse-utils/length-utils.js";
import { findClosingQuote, parseString } from "./parse-utils/string-utils.js";

/** 表达式的求值环境，成员与 ParserContext 同名，可直接传入 */
export interface ExprEnv {
    /** 只记录、不中断求值的警告 */
    diagnostics: Diagnostic[];
    /** 读不到为 undefined */
    getVariable(name: string): any;
    length2px(length: LengthValue): number;
    call(info: CallInfo): any;
}

/** 值的类型：长度为 length，内容（原文区间）为 content，其余同 typeof */
export function typeOf(value: any): string {
    return value?.unit ? "length" : value?.end ? "content" : typeof value;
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

/** 求 source 在 span 内的表达式，出错时抛出诊断 */
export function evalExpr(source: string, span: SourceSpan, env: ExprEnv): any {
    const end = span.end;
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
            if (!lazy && !skip) left = operate(op, left, right, { start, end: pos }, env);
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
            env.diagnostics.push(text);
            return source.slice(start + 1, close);
        }
        if (ch === "{") {
            const close = readBrace(source, pos, end);
            if (close < 0) throw Diagnostic.error.ExprIncomplete({ start, end: start + 1 });
            pos = close + 1;
            // 内容值是含花括号的原文区间，与 M0 存法一致
            return { start, end: pos };
        }
        if (ch === "@") {
            // 名字紧跟 ( 是调用；符号别名（如 @-）只能是调用
            const nameEnd = wordEnd(pos + 1);
            if (nameEnd === pos + 1 || nameEnd < end && source[nameEnd] === "(") {
                const call = readCall(source, pos, end);
                if (!call) throw unexpected();
                let named = false;
                for (const arg of call.args) {
                    if (arg.nameSpan) named = true;
                    else if (named) throw Diagnostic.error.PosAfterNamedArg(call.name, arg.span);
                }
                if (!call.closeParenSpan) throw Diagnostic.error.UnterminatedCall(call.name, call.span);
                pos = call.span.end;
                return skip ? undefined : env.call(call);
            }
            pos = nameEnd;
            if (skip) return undefined;
            const name = source.slice(start + 1, pos);
            const value = env.getVariable(name);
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
function operate(op: string, a: any, b: any, span: SourceSpan, env: ExprEnv): any {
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
        const x = same ? a.value : env.length2px(a), y = same ? b.value : env.length2px(b);
        return op === "+" || op === "-" ? { value: finite(f(x, y)), unit: same ? a.unit : "px" } : finite(f(x, y));
    }
    if (ta === "length" && tb === "number" && (op === "*" || op === "/")) return { value: finite(f(a.value, b)), unit: a.unit };
    if (ta === "number" && tb === "length" && op === "*") return { value: finite(a * b.value), unit: b.unit };
    if (op === "+" && (ta === "string" || tb === "string") && TEXT_TYPES.includes(ta) && TEXT_TYPES.includes(tb)) return toText(a) + toText(b);
    throw Diagnostic.error.OperandType(op, `${ta}, ${tb}`, span);
}

/** + 拼接时转为文字：长度写成数值加单位，如 2em */
function toText(value: any): string {
    return value.unit ? value.value + value.unit : String(value);
}
