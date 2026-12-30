import { test } from "node:test";
import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";

import { parseGrammar } from "../src/pipeline.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { evalExpr, readExpr } from "../src/parser/evalExpr.js";
import { GrammarParser } from "../src/parser/grammar.js";
import type { BuiltinFunction } from "../src/functions/ASTtypes.js";
import { expectDiagnostic } from "./helpers.js";

const variables = { n: 2, s: "x", w: { px: 0, em: 2 } };
const count: BuiltinFunction = {
    def: { name: ["f", "-", "-f"], description: "", details: "", extraArgs: "raw", args: [] },
    evaluate: (_, call) => call.args.length,
};
const grammar = parseGrammar("", { functions: [count] });

function read(source: string, start = 0, end = source.length) {
    return readExpr(new GrammarParser(source, [count]), start, end);
}

function ev(source: string, ctx = new ParserContext(grammar, variables)) {
    return evalExpr(ctx, read(source).expr);
}

function expectValues(cases: [string, unknown][]) {
    for (const [source, value] of cases) deepStrictEqual(ev(source), value, source);
}

function fails(source: string, code: string, at = source) {
    const { span } = expectDiagnostic(() => ev(source), code);
    strictEqual(source.slice(span.start, span.end), at, source);
}

test("变量、符号别名和动态调用", () => {
    expectValues([["@N", 2], ["@n/2", 1], ["@n-(1)", 1], ["@-f", count], ["@-f(1, 2)-@-(1)", 1]]);
    fails("@--1", "E_OPERAND_TYPE"); // @- 是函数，不能减 1
    throws(() => new GrammarParser("", [{ ...count, def: { ...count.def!, name: ["f", "--"] } }]), /Invalid function name/);
    // 同一棵语法树求值两次，目标随变量变化
    const ctx = new ParserContext(grammar, { g: count });
    const { expr } = read("@g(1)");
    strictEqual(evalExpr(ctx, expr), 1);
    ctx.variables.g = { evaluate: () => 2 };
    strictEqual(evalExpr(ctx, expr), 2);
});

test("字面量与指数符号的边界", () => {
    expectValues([
        ["+1", 1], [".5", 0.5], ["1.", 1], ["0b11", 3], ["0o7", 7],
        ["1e+2", 100], ["1e-3px", { px: 0.001, em: 0 }], ["0x1E-2", 28],
        ["1.5em", { px: 0, em: 1.5 }], ["-3PX", { px: -3, em: 0 }],
        ['"a\\"b"', 'a"b'], [" {1 2} ", { kind: "content", start: 2, end: 5, nodes: [2, 4] }],
    ]);
});

test("字符串中非法的 \\u 记警告并保留原文", () => {
    const source = '"a\\u12" + 1';
    const ctx = new ParserContext(grammar);
    strictEqual(ev(source, ctx), "a\\u121");
    deepStrictEqual(ctx.diagnostics.map(d => [d.code, source.slice(d.span.start, d.span.end)]), [["W_STRING_INVALID_UNICODE_ESCAPE", "\\u12"]]);
});

test("优先级与结合", () => {
    expectValues([
        ["1 + 2 * 3", 7], ["(1 + 2) * 3", 9], ["10 - 2 - 3", 5], ["--1", 1], ["!!true", true],
        ["1 < 2 == true", true], ["true || false && false", true], ["\n1\n+\t2 ", 3],
    ]);
    strictEqual(ev("1+".repeat(10000) + "1"), 10001);
});

test("短路分支仅检查语法", () => {
    expectValues([
        ["false && @nope", false], ["false && @missing() || true", true], ['true || @n + 1 > "x"', true],
    ]);
    fails("1 && @missing()", "E_OPERAND_TYPE");
    fails("true && 1", "E_OPERAND_TYPE");
    fails("false && (1 +)", "E_EXPR_INCOMPLETE", ")");
    fails("false && @f(1", "E_UNTERMINATED_CALL", "@f(1");
    fails("false && @f(a=1, 2)", "E_POSARG_AFTER_KWARG", "2");
});

test("长度：加减与数乘独立保留 px/em 分量，比较与相除按当前字号换算", () => {
    expectValues([
        ["@w - 1px", { px: -1, em: 2 }], ["(1em + 2px) * 2", { px: 4, em: 2 }],
        ["3 * 2px", { px: 6, em: 0 }], ["3em / 2", { px: 0, em: 1.5 }], ["-@w", { px: 0, em: -2 }],
        ["36px / @w", 1], ["1em + 2px == 20px", true], ["1em < 19px", true],
    ]);
});

test("+ 的任一侧是文字时拼接", () => {
    expectValues([
        ['"w=" + (1em - 2px)', "w=1em - 2px"],
        ['1 + 2 + "x"', "3x"], ['"x" + 1 + 2', "x12"], ["@s + true", "xtrue"],
        ['@s != "x"', false],
    ]);
});

test("只读指定区间，停在实参末尾", () => {
    const ctx = new ParserContext(grammar, variables);
    strictEqual(evalExpr(ctx, read("x@n(1)", 1, 3).expr), 2);
    expectDiagnostic(() => evalExpr(ctx, read("x@n(1)", 1, 5).expr), "E_UNTERMINATED_CALL");
    const partial = read("1==2", 0, 2).expr;
    const error = expectDiagnostic(() => evalExpr(ctx, partial), "E_EXPR_SYNTAX");
    strictEqual(error.span.start, 1);
    const source = "1 + @f(2,3) % note\n, 4";
    const { expr: arg, stop } = read(source);
    strictEqual(source.slice(stop), ", 4");
    strictEqual(source.slice(arg.span.start, arg.span.end), "1 + @f(2,3)");
    strictEqual(evalExpr(ctx, arg), 3);
});

test("错误：诊断代码与区间", () => {
    for (const [source, at] of [[""], ["1 +"], ["()", ")"], ["(1 + 2", "("], ["{1 2", "{"], ['"ab', '"']]) {
        fails(source, "E_EXPR_INCOMPLETE", at);
    }
    for (const [source, at] of [
        ["1 2", "2"], ["1 = 2", "="], ["true & false", "&"], ["True"], ["#f00", "#"], ["@"],
    ]) {
        fails(source, "E_EXPR_SYNTAX", at);
    }
    fails("1 + @nope", "E_UNDEFINED_NAME", "@nope");
    fails("1 + 2 * true", "E_OPERAND_TYPE", "2 * true");
    fails("1 + true - 2", "E_OPERAND_TYPE", "1 + true");
    for (const source of [
        '@n - "x"', "2em * 1em", '"a" < "b"', "1 == true", "-true", "!1",
        "{1} + {2}", '"a" + {1}', "{1} == {1}",
    ]) {
        fails(source, "E_OPERAND_TYPE");
    }
    for (const source of ["1 / 0", "1em / 0px", "1e308 * 10", "1e999"]) {
        fails(source, "E_INVALID_RESULT");
    }
    fails("2 + 1pt", "E_INVALID_LENGTH", "1pt");
});
