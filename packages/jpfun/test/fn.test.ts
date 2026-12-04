import { test } from "node:test";
import { deepStrictEqual } from "node:assert";

import { compileScore } from "../src/pipeline.js";
import { assert, expectCompileError, parse, sameAs } from "./helpers.js";

const codes = (source: string) => compileScore(source).diagnostics.map(d => d.code);

test("@if 只对命中的一支求值：乐谱中展开内容值，参数中原样取值", () => {
    sameAs("@set(c=true, m={1 2}) @if(@c, @m, {3}) @if(!@c, {4}, {5}) @if(false, {6}, {})", "{1 2} {5}");
    sameAs('@text(@if(1 < 2, "是", "否"))', '@text("是")');
    // 未命中的分支不求值：未定义的名字、语法错误和无限递归都不触发
    sameAs("@set(loop=@fn(@loop())) @if(true, {1}, @nope +) @if(false, @loop(), {})", "{1}");
    deepStrictEqual(codes("@if(true, 1, 2)"), ["W_UNUSED_VALUE"]);
    deepStrictEqual(codes("@if(true, {1}, {2}, {3}, x={4})"), ["W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG"]);
    expectCompileError("@if(1, {1}, {2})", "E_VALUE_TYPE");
    // 三个参数都必填，没有“无值”；空参数也算缺少，与条件无关
    for (const source of ["@if()", "@if(true)", "@if(false, {1})", "@if(true, , {2})", "@if(false, , {2})"]) expectCompileError(source, "E_MISSING_REQUIRED_ARG");
    deepStrictEqual(codes("@div(1, @if(true, 2))"), ["E_MISSING_REQUIRED_ARG"]);
});

test("@fn 加 @if 可以递归：阶乘、斐波那契、互递归与乐谱递归", () => {
    sameAs('@set(fact = @fn(@if(@k < 2, 1, @k * @fact(@k - 1)), k)) @text("" + @fact(10))', '@text("3628800")');
    sameAs('@set(fib = @fn(@if(@k < 2, @k, @fib(@k - 1) + @fib(@k - 2)), k)) @text("" + @fib(15))', '@text("610")');
    sameAs('@set(even = @fn(@k == 0 || @odd(@k - 1), k), odd = @fn(@k != 0 && @even(@k - 1), k)) @text("" + @even(10) + @odd(7))', '@text("truetrue")');
    sameAs('@set(rise = @fn({ @note("" + @i) @if(@i < @to, { @rise(@i + 1, @to) }, {}) }, i, to=3)) @rise(1) @rise(5, 6)', "{1 {{2 {{3}}}}} {5 {{6}}}");
});

test("调用用户函数：实参在调用处求值，名字与设置按调用处查找", () => {
    // 默认值在定义时求值；命名传参
    sameAs('@set(d=1) @set(f=@fn(@x + @y, x, y=@d)) @set(d=100) @text(@f(1) + "," + @f(1, 2) + "," + @f(1, y=5))', '@text("2,3,6")');
    sameAs('@set(f=@fn(@x + @y, x)) @set(y=10) @text("" + @f(1))', '@text("11")');
    sameAs('@set(f=@fn("" + @a + @b + @c, a, b=true, c="x")) @text(@f(0, false, ""))', '@text("0false")');
    sameAs("@set(f=@fn({ 1 @set(note.color=red) @x() }, x)) { @set(note.octave=5) @f({2}) } 3", "{ @set(note.octave=5) {1 @set(note.color=red) {2}} } 3");
    // 函数值可以传参；{} 体在参数中得到内容值
    sameAs('@set(twice = @fn({ @f(@x) @f(@x) }, f, x), red = @fn({ @note(@k, color=red) }, k)) @twice(@red, "3")', "{{@note(3, color=red)} {@note(3, color=red)}}");
    sameAs("@set(m=@fn({1 2})) @set(x=@m()) @x()", "{1 2}");
    // 展开的内容可以打标签
    sameAs("@set(f=@fn({1})) @f()@m @if(true, {2}, {})@n @gliss(m, n)", "{1}@m {2}@n @gliss(m, n)");
    const source = "@set(f=@fn({1 2})) @f() @f()";
    const [, first, second] = parse(source).children;
    assert(first !== second && first.toString(source) === second.toString(source), "each call must build fresh nodes");
    const set = "@set(f=@fn(@x, x, y={1}))";
    deepStrictEqual(parse(set).children[0].toString(set), set);
});

test("调用都有值：产生乐谱的调用得到其原文，放置时才解析", () => {
    sameAs('@set(a=@note(@k)) @set(k="2") @a() @if(true, @note(1), @rest())', "{@note(2)} {@note(1)}");
    sameAs('@set(f=@fn(@note(@k, color=red), k)) @f("3")', "{@note(3, color=red)}");
    // 调用内容变量得到它此刻的内容，与 @m 相同，所以能在原值上追加
    sameAs("@set(m={1}) @set(m=@m() + {2}, x=@m) @set(m={3}) @x()", "{1 2}");
    deepStrictEqual(codes("@set(m={1}) @set(x=@m(2))"), ["W_TOO_MANY_POS_ARGS"]);
    deepStrictEqual(codes("@set(a=@note(1, zz=2))"), []);
    deepStrictEqual(codes("@set(a=@zz(), b=@fontsize())"), ["E_UNKNOWN_FUNCTION", "E_NOT_A_FUNCTION"]);
});

test("内容值用 + 拼接，片段共享作用域；片段记下创建时的形参", () => {
    sameAs("@set(a={1} + {2}) @set(b=@a + @note(3)) @a() @b() @voice(@a + @note(3))", "{1 2} {1 2 @note(3)} @voice({1 2 3})");
    // 内容参数以 @名字 开头才求值：调用和单独未定义的 @名字 仍是乐谱
    sameAs("@box(@note(2) 3)", "@box({2 3})");
    deepStrictEqual(codes("@box(@nope)"), ["W_LABEL_WITHOUT_TARGET"]);
    expectCompileError("@set(x=1) @box(@x * 2)", "E_VALUE_TYPE");
    expectCompileError("@box(@nope + {1})", "E_UNDEFINED_NAME");
    sameAs("@set(a={@set(note.color=red) 1} + {2}) @a() 3", "{@set(note.color=red) 1 2} 3");
    sameAs('@set(seq=@fn(@if(@k > 0, @seq(@k - 1) + {@note("" + @k)}, {}), k)) @seq(3)', "{1 2 3}");
    sameAs('@set(f=@fn({@note(@k)}, k)) @set(a=@f("1"), b=@f("2")) @b() @a()', "{2} {1}");
    // 形参只属于记下它的片段，不漏到拼接的后一段：后一段与直接写在顶层相同
    expectCompileError('@set(f=@fn({@note(@k)}, k)) @set(a=@f("1") + {@note(@k)}) @a()', "E_WRONG_NOTE_NAME");
    sameAs('@set(f=@fn({@note(@k)}, k)) @set(k="3") @set(a=@f("1") + {@note(@k)}) @a()', "{1 3}");
    const set = "@set(a={1} + @note(2) + {})";
    deepStrictEqual(parse(set).children[0].toString(set), "@set(a={1} + {@note(2)} + {})");
});

test("用户函数的诊断", () => {
    deepStrictEqual(codes("@set(f=@fn({1}, a)) @f(1, 2, b=3)"), ["W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG"]);
    for (const params of ["note", "N", "fontsize", "a, a", "a, A=1", "1a", "a b", "__proto__"]) {
        deepStrictEqual(codes(`@set(f=@fn({1}, ${params}))`), ["E_FN_PARAM"], params);
    }
    deepStrictEqual(codes("@set(f=@fn(, a))"), ["E_MISSING_REQUIRED_ARG"]);
    deepStrictEqual(codes("@set(f=@fn({1}, a=))"), ["E_EXPR_INCOMPLETE"]);
    deepStrictEqual(codes("@set(f=@fn(1)) @f() @fn({1})"), ["W_UNUSED_VALUE", "W_UNUSED_VALUE"]);
    deepStrictEqual(codes("@set(f=@fn(1)) @div(1, @f)"), ["E_VALUE_TYPE"]);
    expectCompileError("@set(f=@fn({1}, a)) @f()", "E_MISSING_REQUIRED_ARG");
});

test("执行预算：递归过深或调用过多时终止编译，可选参数中也一样", () => {
    expectCompileError("@set(f=@fn({ @f() })) @f()", "E_EXPANSION_TOO_DEEP");
    expectCompileError("@set(f=@fn(@f())) @div(1, @f())", "E_EXPANSION_TOO_DEEP");
    let source = "@set(a0={1})";
    for (let i = 1; i <= 17; i++) source += ` @set(a${i}={@a${i - 1}() @a${i - 1}()})`;
    expectCompileError(`${source} @a17()`, "E_BUDGET_EXCEEDED");
    expectCompileError("@set(f=@fn(@if(@k > 0, @f(@k - 1) + @f(@k - 1), 0), k)) @div(1, @f(17))", "E_BUDGET_EXCEEDED");
    // 拼接能让片段数逐次翻倍：拼接与展开都按片段计入预算，不调用函数也一样
    const doubled = (n: number) => "@set(a={1})" + " @set(a=@a + @a)".repeat(n);
    expectCompileError(doubled(17), "E_BUDGET_EXCEEDED");
    expectCompileError(`${doubled(15)} @a() @a()`, "E_BUDGET_EXCEEDED");
});
