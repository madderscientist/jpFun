import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { analyzeScoreSyntax, compileScore } from "../src/pipeline.js";
import { assert, compileValid, expectCompileError, expectDiagnostics, parse, sameAs } from "./helpers.js";

test("@if 只对命中的一支求值：乐谱中展开内容值，参数中原样取值", () => {
    sameAs("@set(c=true, m={1 2}) @if(@c, @m, {3}) @if(!@c, {4}, {5})", "{1 2} {5}");
    sameAs('@text(@if(1 < 2, "是", "否"))', '@text("是")');
    // 未命中的分支不求值：未定义的名字、语法错误和无限递归都不触发
    sameAs("@set(loop=@fun(@loop())) @if(true, {1}, @nope +) @if(false, @loop(), {})", "{1}");
    expectDiagnostics("@if(true, 1, 2)", "W_UNUSED_VALUE");
    expectDiagnostics("@if(true, {1}, {2}, {3}, x={4})", "W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG");
    expectCompileError("@if(1, {1}, {2})", "E_VALUE_TYPE");
    // 三个参数都必填，没有“无值”；空参数也算缺少，与条件无关
    for (const args of ["", "false, , {2}", "true, {1}"]) {
        expectCompileError(`@if(${args})`, "E_MISSING_REQUIRED_ARG");
    }
    expectDiagnostics("@div(1, @if(true, 2))", "E_MISSING_REQUIRED_ARG");
});

test("@fun 与 @if 支持数值递归、互递归与乐谱递归", () => {
    sameAs('@set(fact = @fun(@if(@k < 2, 1, @k * @fact(@k - 1)), k)) @text("" + @fact(10))', '@text("3628800")');
    sameAs('@set(even = @fun(@k == 0 || @odd(@k - 1), k), odd = @fun(@k != 0 && @even(@k - 1), k)) @text("" + @even(10) + @odd(7))', '@text("truetrue")');
    sameAs('@set(rise = @fun({ @note("" + @i) @if(@i < @to, { @rise(@i + 1, @to) }, {}) }, i, to=3)) @rise(1) @rise(5, 6)', "{1 {{2 {{3}}}}} {5 {{6}}}");
});

test("调用用户函数：实参在调用处求值，名字与设置按调用处查找", () => {
    sameAs('@set(1a=@fun(@0, 0)) @text(@1a(0="A"))', '@text("A")');
    // 默认值在定义时求值；命名传参
    sameAs('@set(d=1) @set(f=@fun(@x + @y, x, y=@d)) @set(d=100) @text(@f(1) + "," + @f(1, 2) + "," + @f(1, y=5))', '@text("2,3,6")');
    sameAs('@set(f=@fun(@x + @y, x)) @set(y=10) @text("" + @f(1))', '@text("11")');
    sameAs('@set(f=@fun("" + @a + @b + @c, a, b=true, c="x")) @text(@f(0, false, ""))', '@text("0false")');
    sameAs("@set(f=@fun({ 1 @set(note.color=red) @x() }, x)) { @set(note.octave=5) @f({2}) } 3", "{ @set(note.octave=5) {1 @set(note.color=red) {2}} } 3");
    // 函数值可以传参；{} 体在参数中得到内容值
    sameAs('@set(twice = @fun({ @f(@x) @f(@x) }, f, x), red = @fun({ @note(@k, color=red) }, k)) @twice(@red, "3")', "{{@note(3, color=red)} {@note(3, color=red)}}");
    // 展开的内容可以打标签
    sameAs("@set(f=@fun({1})) @f()@m @if(true, {2}, {})@n @gliss(m, n)", "{1}@m {2}@n @gliss(m, n)");
    const set = "@set(f=@fun(@x, x, y={1}))";
    strictEqual(parse(set).children[0].toString(set), set);
});

test("调用都有值：产生乐谱的调用固定节点类，放置时才解析实参", () => {
    sameAs('@set(a=@note(@k)) @set(k="2") @a() @if(true, @note(1), @rest())', "{@note(2)} {@note(1)}");
    sameAs('@set(f=@fun(@note(@k, color=red), k)) @f("3")', "{@note(3, color=red)}");
    // 内容参数中 @m 是标签，@m() 才展开内容
    sameAs("@set(a={1 2}, b={@a() @note(3)}) @a() @b() @voice({@a() @note(3)})", "{1 2} {{1 2} @note(3)} @voice({{1 2} 3})");
    sameAs("@box(@note(2) 3)", "@box({2 3})");
    sameAs("@set(m={1 2}) @box(@m())", "@box({1 2})");
    expectDiagnostics("@set(m={1 2}) @box(@m)", "W_LABEL_WITHOUT_TARGET");
    sameAs('@set(f=@fun({@note(@k)}, k)) @set(a=@f("1"), b=@f("2")) @b() @a()', "{2} {1}");
    expectDiagnostics("@set(m={1}) @set(x=@m(2))", "W_TOO_MANY_POS_ARGS");
    compileValid("@set(a=@note(1, zz=2))");
    expectDiagnostics("@set(a=@zz(), b=@fontsize())", "E_UNKNOWN_FUNCTION", "E_NOT_A_FUNCTION");
});

test("内置函数可以作为一等值传递与调用", () => {
    // 动态调用的参数始终是表达式，转发时保留原值的类型
    sameAs('@set(f=@note) @f("1", color="red")', "@note(1, color=red)");
    expectCompileError("@set(f=@note) @f(1)", "E_VALUE_TYPE");
    sameAs('@set(g=@fun({@f(@x)},f,x)) @g(@note,"1") @g(@box,{1})', "{1} {@box(1)}");
    sameAs("@set(g=@if) @g(true, {1}, @nope +)", "{1}");
    // 经变量调用内置节点函数时锁定当时的目标类：后续重绑定变量不影响已保存的调用
    sameAs('@set(f=@text, m=@f(@f)) @set(f="ok") @m()', '{@text("ok")}');
    sameAs("@set($f=@-) 1 @$f()", "1 -");
    expectCompileError("@text(@.)", "E_VALUE_TYPE");
    // 插件返回的函数值可以自带 target 字段
    const ext = { evaluate: () => ({ target: "meta", evaluate: () => 1 }) };
    const { diagnostics } = compileScore("@ext()", { variables: { ext } });
    deepStrictEqual(diagnostics.map(d => d.code), ["W_UNUSED_VALUE"]);
    // @set 序列化内置函数与内容值；含捕获形参时保留原赋值式
    const s1 = "@set(f=@n, g=@if, m=@f(1))";
    strictEqual(parse(s1).children[0].toString(s1), "@set(f=@note, g=@if, m=@f(1))");
    const s2 = '@set(apply=@fun(@f(@x), f, x)) @set(m=@apply(@note, "2")) @m()';
    sameAs(s2, "{@note(2)}");
    strictEqual(parse(s2).children[1].toString(s2), '@set(m=@apply(@note, "2"))');
    // 同一调用展开多次，扩展一个节点的区间不能影响另一个
    const dupCall = "@set(a=@note(1)) @a() @a()";
    const [, firstCall, secondCall] = parse(dupCall).children;
    const first = firstCall.children![0], second = secondCall.children![0];
    first.growSpan(firstCall.sourceSpan);
    strictEqual(first.sourceSpan.end, firstCall.sourceSpan.end);
    strictEqual(dupCall.slice(second.sourceSpan.start, second.sourceSpan.end), "@note(1)");
});

test("重复参数按最后一次赋值的顺序展开，可选参数失败时回退到声明默认值", () => {
    const grace = "@grace(1@ghost, 2, host=3) 4@x @tie(ghost, x)";
    const { layout } = expectDiagnostics(grace, "W_UNKNOWN_LABEL");
    strictEqual(layout.attachments.filter(a => a.kind === "tie").length, 0);
    expectCompileError(`@set(strict=true) ${grace}`, "E_UNKNOWN_LABEL");
    compileValid("4@dup 5@x @grace(1, {@tie(dup, x) 2}, host=3@dup)");
    const fallbackDiv = expectDiagnostics("@div(1, 2, n=bad)", "E_EXPR_SYNTAX");
    assert(fallbackDiv.lowering.duration.equals(1, 2), "invalid winning named arg should fall back to declared default");
});

test("用户函数的诊断", () => {
    expectDiagnostics("@set(f=@fun({1}, a)) @f(1, 2, b=3)", "W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG");
    for (const params of ["N", "1", "fontsize", "a, A=1", "a b", "__proto__"]) {
        expectDiagnostics(`@set(f=@fun({1}, ${params}))`, "E_FUN_PARAM");
    }
    expectDiagnostics("@set(f=@fun(, a))", "E_MISSING_REQUIRED_ARG");
    expectDiagnostics("@set(f=@fun({1}, a=))", "E_EXPR_INCOMPLETE");
    expectDiagnostics("@set(f=@fun(1)) @f() @fun({1})", "W_UNUSED_VALUE", "W_UNUSED_VALUE");
    expectDiagnostics("@set(f=@fun(1)) @div(1, @f)", "E_VALUE_TYPE");
    expectCompileError("@set(f=@fun({1}, a)) @f()", "E_MISSING_REQUIRED_ARG");
});

test("执行预算：递归过深或调用过多时终止编译，可选参数中也一样", () => {
    expectCompileError("@set(f=@fun({ @f() })) @f()", "E_EXPANSION_TOO_DEEP");
    expectCompileError("@set(f=@fun(@f())) @div(1, @f())", "E_EXPANSION_TOO_DEEP");
    let source = "@set(a0={1})";
    for (let i = 1; i <= 17; i++) source += ` @set(a${i}={@a${i - 1}() @a${i - 1}()})`;
    expectCompileError(`${source} @a17()`, "E_BUDGET_EXCEEDED");
    expectCompileError("@set(f=@fun(@if(@k > 0, @f(@k - 1) + @f(@k - 1), 0), k)) @div(1, @f(17))", "E_BUDGET_EXCEEDED");
});

test("嵌套只受调用栈限制：普通乐谱不计预算，栈耗尽时报 E_EXPANSION_TOO_DEEP 而不崩溃", () => {
    const deep = (open: string, close: string, n: number) => open.repeat(n) + "1" + close.repeat(n);
    compileValid(deep("@box(", ")", 130));
    const box = deep("@box(", ")", 10000);
    expectCompileError(box, "E_EXPANSION_TOO_DEEP");
    deepStrictEqual(analyzeScoreSyntax(box).diagnostics.map(d => d.code), ["E_EXPANSION_TOO_DEEP"]);
    expectCompileError(`@set(x=${deep("(", ")", 10000)})`, "E_EXPANSION_TOO_DEEP");
});
