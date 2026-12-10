import { test } from "node:test";
import { deepStrictEqual } from "node:assert";

import { analyzeScoreSyntax, compileScore } from "../src/pipeline.js";
import { assert, expectCompileError, parse, sameAs } from "./helpers.js";

const codes = (source: string) => compileScore(source).diagnostics.map(d => d.code);

test("@if 只对命中的一支求值：乐谱中展开内容值，参数中原样取值", () => {
    sameAs("@set(c=true, m={1 2}) @if(@c, @m, {3}) @if(!@c, {4}, {5}) @if(false, {6}, {})", "{1 2} {5}");
    sameAs('@text(@if(1 < 2, "是", "否"))', '@text("是")');
    // 未命中的分支不求值：未定义的名字、语法错误和无限递归都不触发
    sameAs("@set(loop=@fun(@loop())) @if(true, {1}, @nope +) @if(false, @loop(), {})", "{1}");
    deepStrictEqual(codes("@if(true, 1, 2)"), ["W_UNUSED_VALUE"]);
    deepStrictEqual(codes("@if(true, {1}, {2}, {3}, x={4})"), ["W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG"]);
    expectCompileError("@if(1, {1}, {2})", "E_VALUE_TYPE");
    // 三个参数都必填，没有“无值”；空参数也算缺少，与条件无关
    for (const source of ["@if()", "@if(true)", "@if(false, {1})", "@if(true, , {2})", "@if(false, , {2})"]) expectCompileError(source, "E_MISSING_REQUIRED_ARG");
    deepStrictEqual(codes("@div(1, @if(true, 2))"), ["E_MISSING_REQUIRED_ARG"]);
});

test("@fun 加 @if 可以递归：阶乘、斐波那契、互递归与乐谱递归", () => {
    sameAs('@set(fact = @fun(@if(@k < 2, 1, @k * @fact(@k - 1)), k)) @text("" + @fact(10))', '@text("3628800")');
    sameAs('@set(fib = @fun(@if(@k < 2, @k, @fib(@k - 1) + @fib(@k - 2)), k)) @text("" + @fib(15))', '@text("610")');
    sameAs('@set(even = @fun(@k == 0 || @odd(@k - 1), k), odd = @fun(@k != 0 && @even(@k - 1), k)) @text("" + @even(10) + @odd(7))', '@text("truetrue")');
    sameAs('@set(rise = @fun({ @note("" + @i) @if(@i < @to, { @rise(@i + 1, @to) }, {}) }, i, to=3)) @rise(1) @rise(5, 6)', "{1 {{2 {{3}}}}} {5 {{6}}}");
});

test("调用用户函数：实参在调用处求值，名字与设置按调用处查找", () => {
    // 默认值在定义时求值；命名传参
    sameAs('@set(d=1) @set(f=@fun(@x + @y, x, y=@d)) @set(d=100) @text(@f(1) + "," + @f(1, 2) + "," + @f(1, y=5))', '@text("2,3,6")');
    sameAs('@set(f=@fun(@x + @y, x)) @set(y=10) @text("" + @f(1))', '@text("11")');
    sameAs('@set(f=@fun("" + @a + @b + @c, a, b=true, c="x")) @text(@f(0, false, ""))', '@text("0false")');
    sameAs("@set(f=@fun({ 1 @set(note.color=red) @x() }, x)) { @set(note.octave=5) @f({2}) } 3", "{ @set(note.octave=5) {1 @set(note.color=red) {2}} } 3");
    // 函数值可以传参；{} 体在参数中得到内容值
    sameAs('@set(twice = @fun({ @f(@x) @f(@x) }, f, x), red = @fun({ @note(@k, color=red) }, k)) @twice(@red, "3")', "{{@note(3, color=red)} {@note(3, color=red)}}");
    sameAs("@set(m=@fun({1 2})) @set(x=@m()) @x()", "{1 2}");
    // 展开的内容可以打标签
    sameAs("@set(f=@fun({1})) @f()@m @if(true, {2}, {})@n @gliss(m, n)", "{1}@m {2}@n @gliss(m, n)");
    const source = "@set(f=@fun({1 2})) @f() @f()";
    const [, first, second] = parse(source).children;
    assert(first !== second && first.toString(source) === second.toString(source), "each call must build fresh nodes");
    const set = "@set(f=@fun(@x, x, y={1}))";
    deepStrictEqual(parse(set).children[0].toString(set), set);
});

test("调用都有值：产生乐谱的调用固定节点类，放置时才解析实参", () => {
    sameAs('@set(a=@note(@k)) @set(k="2") @a() @if(true, @note(1), @rest())', "{@note(2)} {@note(1)}");
    sameAs('@set(f=@fun(@note(@k, color=red), k)) @f("3")', "{@note(3, color=red)}");
    // 组合乐谱统一写 {@a() @b()}；内容参数零特例，裸 @m 是标签而不是展开
    sameAs("@set(m={1}) @set(x={@m() 2}) @x()", "{{1} 2}");
    sameAs("@set(a={1 2}, b={@a() @note(3)}) @a() @b() @voice({@a() @note(3)})", "{1 2} {{1 2} @note(3)} @voice({{1 2} 3})");
    sameAs("@box(@note(2) 3)", "@box({2 3})");
    sameAs("@set(m={1 2}) @box(@m())", "@box({1 2})");
    deepStrictEqual(codes("@set(m={1 2}) @box(@m)"), ["W_LABEL_WITHOUT_TARGET"]);
    deepStrictEqual(codes("@box(@nope)"), ["W_LABEL_WITHOUT_TARGET"]);
    sameAs('@set(seq=@fun(@if(@k > 0, { @seq(@k - 1) @note("" + @k) }, {}), k)) @seq(3)', "{1 2 3}");
    sameAs('@set(f=@fun({@note(@k)}, k)) @set(a=@f("1"), b=@f("2")) @b() @a()', "{2} {1}");
    deepStrictEqual(codes("@set(m={1}) @set(x=@m(2))"), ["W_TOO_MANY_POS_ARGS"]);
    deepStrictEqual(codes("@set(a=@note(1, zz=2))"), []);
    deepStrictEqual(codes("@set(a=@zz(), b=@fontsize())"), ["E_UNKNOWN_FUNCTION", "E_NOT_A_FUNCTION"]);
});

test("内置函数可以作为一等值传递与调用", () => {
    // 经变量调用内置节点函数与值函数（含短路与简写参数）
    sameAs("@set(f=@note) @f(1, color=red)", "@note(1, color=red)");
    sameAs("@set(g=@if) @g(true, {1}, @nope +)", "{1}");
    sameAs('@set(twice=@fun({ @f(@x) @f(@x) }, f, x)) @twice(@note, "3")', "{@note(3) @note(3)}");
    // 经变量调用内置节点函数时锁定当时的目标类：后续重绑定变量不影响已保存的调用
    sameAs("@set(a=@note) @set(m=@a(1)) @set(a=@box) @m()", "{@note(1)}");
    sameAs('@set(apply=@fun(@f(@x), f, x)) @set(m=@apply(@note, "2")) @m()', "{@note(2)}");
    // 文字参数里的裸内置函数名保留原文，不触发求值
    sameAs("@text(@note)", '@text("@note")');
    // @set 序列化内置函数与内容值；含捕获形参时保留原赋值式
    const s1 = "@set(f=@n, g=@if, m=@f(1))";
    deepStrictEqual(parse(s1).children[0].toString(s1), "@set(f=@note, g=@if, m=@f(1))");
    const s2 = '@set(apply=@fun(@f(@x), f, x)) @set(m=@apply(@note, "2")) @m()';
    deepStrictEqual(parse(s2).children[1].toString(s2), '@set(m=@apply(@note, "2"))');
    // 同一惰性节点调用多次展开须有独立 sourceSpan
    const dupCall = "@set(a=@note(1)) @a() @a()";
    const [, firstCall, secondCall] = parse(dupCall).children;
    assert(firstCall.children![0].sourceSpan !== secondCall.children![0].sourceSpan, "bound call expansions must not share sourceSpan");
    // 重复槽位：不展开被覆盖的位置实参，按胜出实参的源码顺序展开；胜出的可选命名实参失败时退回默认值，不复活被覆盖的位置实参
    const overriddenGrace = compileScore("@grace(1@ghost, 2, host=3) 4@x @tie(ghost, x)");
    deepStrictEqual(overriddenGrace.diagnostics.map(d => d.code), ["W_UNKNOWN_LABEL"]);
    deepStrictEqual(overriddenGrace.layout.attachments.filter(a => a.kind === "tie").length, 0);
    expectCompileError("@set(strict=true) @grace(1@ghost, 2, host=3) 4@x @tie(ghost, x)", "E_UNKNOWN_LABEL");
    deepStrictEqual(codes("4@dup 5@x @grace(1, {@tie(dup, x) 2}, host=3@dup)"), []);
    const fallbackDiv = compileScore("@div(1, 2, n=bad)");
    deepStrictEqual(fallbackDiv.diagnostics.map(d => d.code), ["E_EXPR_SYNTAX"]);
    assert(fallbackDiv.lowering.duration.equals(1, 2), "invalid winning named arg should fall back to declared default");
    // 带 target 字段的自定义 BuiltinFunction 不被误判为 ContentValue
    const taggedFn = Object.assign({
        def: { name: "ext", description: "", details: "", args: [] },
        evaluate: () => taggedFn,
    }, { target: "meta" });
    deepStrictEqual(compileScore("@ext()", { functions: [taggedFn] }).diagnostics.map(d => d.code), ["W_UNUSED_VALUE"]);
});

test("用户函数的诊断", () => {
    deepStrictEqual(codes("@set(f=@fun({1}, a)) @f(1, 2, b=3)"), ["W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG"]);
    for (const params of ["note", "N", "fontsize", "a, a", "a, A=1", "1a", "a b", "__proto__"]) {
        deepStrictEqual(codes(`@set(f=@fun({1}, ${params}))`), ["E_FUN_PARAM"], params);
    }
    deepStrictEqual(codes("@set(f=@fun(, a))"), ["E_MISSING_REQUIRED_ARG"]);
    deepStrictEqual(codes("@set(f=@fun({1}, a=))"), ["E_EXPR_INCOMPLETE"]);
    deepStrictEqual(codes("@set(f=@fun(1)) @f() @fun({1})"), ["W_UNUSED_VALUE", "W_UNUSED_VALUE"]);
    deepStrictEqual(codes("@set(f=@fun(1)) @div(1, @f)"), ["E_VALUE_TYPE"]);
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
    deepStrictEqual(codes(deep("@box(", ")", 130)), []);
    const box = deep("@box(", ")", 10000);
    expectCompileError(box, "E_EXPANSION_TOO_DEEP");
    deepStrictEqual(analyzeScoreSyntax(box).diagnostics.map(d => d.code), ["E_EXPANSION_TOO_DEEP"]);
    expectCompileError(`@set(x=${deep("(", ")", 10000)})`, "E_EXPANSION_TOO_DEEP");
});
