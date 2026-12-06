import { test } from "node:test";
import { deepStrictEqual, throws } from "node:assert";

import { ErrorDiagnostic, type Diagnostic } from "../src/diagnostic.js";
import { evalExpr } from "../src/parser/evalExpr.js";
import { ParserContext } from "../src/parser/parserContext.js";
import type { BuiltinFunction } from "../src/functions/ASTtypes.js";
import type { CallInfo } from "../src/parser/grammarType.js";

const VARIABLES: Record<string, any> = { n: 2, s: "x", b: true, w: { px: 0, em: 2 }, m: { kind: "content", start: 0, end: 3 }, "note.octave": 4 };

/** fontsize 为默认的 18；@f 与 @- 是返回实参个数的值函数，调用记在 calls 里 */
function contextOf(source: string, calls: CallInfo[] = []) {
    const stub: BuiltinFunction = {
        def: { name: ["f", "-"], description: "", details: "", extraArgs: "raw", args: [] },
        evaluate: (_, info) => (calls.push(info), info.args.length),
    };
    return new ParserContext({ source, variables: VARIABLES, functions: new Map([["f", stub], ["-", stub]]) });
}

function ev(source: string, calls?: CallInfo[]) {
    return evalExpr(contextOf(source, calls), { start: 0, end: source.length });
}

function equal(cases: [string, unknown][]) {
    for (const [source, value] of cases) deepStrictEqual(ev(source), value, source);
}

/** 求值失败：核对均为 ErrorDiagnostic、诊断代码与出错区间的原文 */
function fails(source: string, code: string, at: string) {
    throws(() => ev(source), (e: Diagnostic) => {
        deepStrictEqual([e instanceof ErrorDiagnostic, e.code, source.slice(e.span.start, e.span.end)], [true, code, at], source);
        return true;
    });
}

test("字面量与 M0 的写法一致", () => {
    equal([
        ["+1", 1], [".5", 0.5], ["1.", 1], ["1e3", 1000], ["0x10", 16], ["0b11", 3], ["0o7", 7],
        ["2em", { px: 0, em: 2 }], ["1.5em", { px: 0, em: 1.5 }], ["3PX", { px: 3, em: 0 }], ["-1px", { px: -1, em: 0 }],
        ['"a\\"b"', 'a"b'], ["true", true], ["false", false], [" {1 2} ", { kind: "content", start: 2, end: 5 }],
    ]);
});

test("字符串中非法的 \\u 记警告并保留原文", () => {
    const source = '"a\\u12" + 1';
    const ctx = contextOf(source);
    deepStrictEqual(evalExpr(ctx, { start: 0, end: source.length }), "a\\u121");
    deepStrictEqual(ctx.diagnostics.map(d => [d.code, source.slice(d.span.start, d.span.end)]), [["W_STRING_INVALID_UNICODE_ESCAPE", "\\u12"]]);
});

test("优先级与结合", () => {
    equal([
        ["1 + 2 * 3", 7], ["(1 + 2) * 3", 9], ["10 - 2 - 3", 5], ["12 / 2 / 3", 2], ["-2 * 3", -6], ["--1", 1], ["!!true", true],
        ["!true == false", true], ["1 < 2 == true", true], ["1 + 1 == 2 && 2 < 3", true], ["false || true && false", false], ["\n1\n+\t2 ", 3],
    ]);
});

test("短路：被跳过的一侧照常检查语法，但不读名字、不调用、不检查类型", () => {
    const calls: CallInfo[] = [];
    for (const [source, value] of [["false && @nope", false], ["true || @f()", true], ["(false && @nope) || true", true], ['true || @n + 1 > "x"', true]] as const)
        deepStrictEqual(ev(source, calls), value, source);
    deepStrictEqual(calls, []);
    fails("1 || true", "E_OPERAND_TYPE", "1 || true");
    fails("1 && @nope", "E_OPERAND_TYPE", "1 && @nope");
    throws(() => ev("1 || @f()", calls), (e: Diagnostic) => e instanceof ErrorDiagnostic && e.code === "E_OPERAND_TYPE");
    deepStrictEqual(calls, []);
    fails("true && 1", "E_OPERAND_TYPE", "true && 1");
    fails("false && (1 +)", "E_EXPR_INCOMPLETE", ")");
    fails("false && @f(1", "E_UNTERMINATED_CALL", "@f(1");
    fails("false && @f(a=1, 2)", "E_POSARG_AFTER_KWARG", "2");
});

test("长度：加减与数乘独立保留 px/em 分量，比较与相除按当前字号换算", () => {
    equal([
        ["1em + 2em", { px: 0, em: 3 }], ["1em + 2px", { px: 2, em: 1 }], ["@w - 1px", { px: -1, em: 2 }],
        ["(1em + 12px) - 12px", { px: 0, em: 1 }], ["(1em + 2px) * 2", { px: 4, em: 2 }],
        ["2em * 3", { px: 0, em: 6 }], ["3 * 2px", { px: 6, em: 0 }], ["3em / 2", { px: 0, em: 1.5 }], ["-@w", { px: 0, em: -2 }],
        ["@w / 1em", 2], ["36px / @w", 1], ["1em == 18px", true], ["1em + 2px == 20px", true], ["1em < 19px", true], ["2em >= 2em", true],
    ]);
});

test("+ 的任一侧是文字时拼接", () => {
    equal([
        ['"第" + @n + "段"', "第2段"], ['"w=" + 2em', "w=2em"], ['"w=" + (1em + 2px)', "w=1em + 2px"], ['"w=" + (1em - 2px)', "w=1em - 2px"],
        ['1 + 2 + "x"', "3x"], ['"x" + 1 + 2', "x12"], ["@s + true", "xtrue"],
        ['"a" == "a"', true], ['@s != "x"', false],
    ]);
});

test("内容值不支持任何中缀运算", () => {
    fails("{1} + {2}", "E_OPERAND_TYPE", "{1} + {2}");
    fails("{1} - {2}", "E_OPERAND_TYPE", "{1} - {2}");
    fails("{1} + 1", "E_OPERAND_TYPE", "{1} + 1");
    fails("{1} == {1}", "E_OPERAND_TYPE", "{1} == {1}");
});

test("@名字 取值，@名字(...) 调用", () => {
    equal([["@n", 2], ["@N", 2], ["@note.octave", 4], ["@n-1", 1], ["@n/2", 1], ["@n-(1)", 1], ["@m", { kind: "content", start: 0, end: 3 }], ["@f() + 1", 1]]);
    const calls: CallInfo[] = [];
    deepStrictEqual(ev("@f(1, 2) + @-(1)", calls), 3);
    deepStrictEqual(calls.map(c => c.name), ["f", "-"]);
});

test("只读 span 内的文本", () => {
    deepStrictEqual(evalExpr(contextOf("x@n(1)"), { start: 1, end: 3 }), 2);
    throws(() => evalExpr(contextOf("1==2"), { start: 0, end: 2 }), (e: Diagnostic) => e.code === "E_EXPR_SYNTAX" && e.span.start === 1);
});

test("错误：诊断代码与区间", () => {
    fails("", "E_EXPR_INCOMPLETE", "");
    fails("1 +", "E_EXPR_INCOMPLETE", "1 +");
    fails("()", "E_EXPR_INCOMPLETE", ")");
    fails("(1 + 2", "E_EXPR_INCOMPLETE", "(");
    fails("{1 2", "E_EXPR_INCOMPLETE", "{");
    fails('"ab', "E_EXPR_INCOMPLETE", '"');
    fails("1 2", "E_EXPR_SYNTAX", "2");
    fails("(1) 2)", "E_EXPR_SYNTAX", "2");
    fails("1 = 2", "E_EXPR_SYNTAX", "=");
    fails("true & false", "E_EXPR_SYNTAX", "&");
    fails("true | false", "E_EXPR_SYNTAX", "|");
    fails("red", "E_EXPR_SYNTAX", "red");
    fails("True", "E_EXPR_SYNTAX", "True");
    fails("#f00", "E_EXPR_SYNTAX", "#");
    fails("@", "E_EXPR_SYNTAX", "@");
    fails("@f(1", "E_UNTERMINATED_CALL", "@f(1");
    fails("@f(a=1, 2)", "E_POSARG_AFTER_KWARG", "2");
    fails("1 + @nope", "E_UNDEFINED_NAME", "@nope");
    fails('@n - "x"', "E_OPERAND_TYPE", '@n - "x"');
    fails("1 + 2 * true", "E_OPERAND_TYPE", "2 * true");
    fails('"a" + {1 2}', "E_OPERAND_TYPE", '"a" + {1 2}');
    fails("2em * 1em", "E_OPERAND_TYPE", "2em * 1em");
    fails('"a" < "b"', "E_OPERAND_TYPE", '"a" < "b"');
    fails("1 == true", "E_OPERAND_TYPE", "1 == true");
    fails("-true", "E_OPERAND_TYPE", "-true");
    fails("!1", "E_OPERAND_TYPE", "!1");
    fails("1 / 0", "E_INVALID_RESULT", "1 / 0");
    fails("1em / 0px", "E_INVALID_RESULT", "1em / 0px");
    fails("1e308 * 10", "E_INVALID_RESULT", "1e308 * 10");
    fails("1e999", "E_INVALID_RESULT", "1e999");
    fails("1e3px", "E_INVALID_LENGTH", "1e3px");
    fails("2 + 1pt", "E_INVALID_LENGTH", "1pt");
});
