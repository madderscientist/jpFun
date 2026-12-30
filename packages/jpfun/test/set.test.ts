import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { ASTFunctionNode, type ASTNodeBase, type ParserContext, type FunctionArgs, type FunctionDef, type paramValue, type SourceSpan } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { sizeOf } from "../src/functions/temporal.js";
import {
    assert, assertNear, astNodes, commandsOfKind, compileValid, expectCompileError, expectDiagnostic,
    expectDiagnostics, layoutOf, parse, parsedContext, recordCommands, sameAs,
} from "./helpers.js";

test("自定义变量允许与原型属性同名，并保留假值", () => {
    const parser = parsedContext('@set(constructor="Custom", tostring=false)');
    deepStrictEqual([parser.variables.constructor, parser.variables.tostring, parser.diagnostics], ["Custom", false, []]);
    for (const name of ["custom", "constructor", "toString"]) {
        for (const value of [false, 0, "", undefined]) {
            parser.setVariable(name, value);
            deepStrictEqual(parser.variables[name], value);
        }
    }
});

test("整参数 @名字 读取变量，类型须与参数一致", () => {
    sameAs('@set(o=5, c="#f00") @set(note.octave=@o, note.color=@c) 1', "@set(note.octave=5, note.color=#f00) 1");
    expectDiagnostics("@set(m={1 2}) @voice(@m(), @nope)", "E_UNDEFINED_NAME");
    sameAs("@set(o=5) { @set(o=6) } @set(a=@o, o=7) @set(note.octave=@a) 1", "@set(note.octave=5) 1");
    sameAs('@set(/t="1", |g=1px) @text(@/t) @br(@|g)', '@text("1") @br(1px)');
    for (const source of ['@set(o="5") @set(note.octave=@o)', "@set(a=1) @set(fontsize=@a)", "@set(a=1) @set(font=@a)"]) {
        expectDiagnostics(source, "E_VALUE_TYPE");
        expectCompileError(`@set(strict=true) ${source}`, "E_VALUE_TYPE");
    }
    // 必填参数类型不符直接抛出，不被缺参错误掩盖
    for (const source of ["@set(a=1) @text(@a)", "@set(m={1}) @text(@m)"]) {
        expectCompileError(source, "E_VALUE_TYPE");
    }
});

test("@名字 也读系统选项和函数参数的当前值，@set 复制的是当时的值", () => {
    sameAs("1 @br(@fontsize) 2", "1 @br(18px) 2");
    sameAs("@set(a=@fontsize) @set(fontsize=30px) 1 @br(@a) 2 @br(@fontsize) 3", "@set(fontsize=30px) 1 @br(18px) 2 @br(30px) 3");
    sameAs("@set(o=@note.octave, c=@N.color) @set(note.octave=@o, note.color=@c) C", "@set(note.octave=4, note.color=\"#000\") C");
    sameAs("@set(n.octave=5) @set(note.octave=@note.octave) @set(o=@n.octave) @set(note.octave=@o) C", "@set(note.octave=5) C");
    expectDiagnostics("@set(note.color=@note.octave)", "E_VALUE_TYPE");
    // 内容与标签参数不是设置，与 @set 一致，读不到
    expectCompileError('@text("" + @head.left)', "E_UNDEFINED_NAME");
});

test("自定义变量的值是表达式，结果决定类型，文字须加引号", () => {
    const valid = '@set(a=1, b=-1.5, c=2em, d=true, e="x, y", f={1 2}, g=@c, empty="", blank={}, fontsize=20px)';
    strictEqual(compileValid(valid).ast.children[0].toString(valid), valid.replace("@c", "2em"));
    for (const value of ["C", "{1} 2", '"a" "b"']) {
        expectDiagnostics(`@set(x=${value})`, "E_EXPR_SYNTAX");
    }
    expectDiagnostics("@set(x=@x)", "E_UNDEFINED_NAME");
    expectCompileError('@set(x="abc)', "E_UNTERMINATED_CALL");
    for (const name of ["my-var", "--x", "__proto__"]) {
        expectDiagnostics(`@set(${name}=1)`, "W_SET_INVALID_NAME");
    }
});

test("参数不是该类型的字面量时按表达式求值", () => {
    sameAs("@set(-x=3) @div(1, @-x-1)", "@div(1, 2)");
    sameAs("@set(note.octave=@note.octave + 1) C", "@set(note.octave=5) C");
    sameAs('@set(cnt=2) @text("第" + @cnt + "段")', '@text("第2段")');
    sameAs("1 @br(1em + 2px) 2", "1 @br(20px) 2");
    sameAs("@set(fontsize=10px) @set(size=1em+12px) @set(fontsize=12px) @bar(1, length=@size)", "@set(fontsize=12px) @bar(1, length=24px)");
    const mixed = "@set(a=1em + 12px, b=2em - 3px)";
    deepStrictEqual(parse(mixed).children[0].toString(mixed), mixed);
    const parser = parsedContext("@set(x=1/2, b=1 == 1, strict=false) @nosuchfn()");
    deepStrictEqual([parser.variables.x, parser.variables.b, parser.variables.strict], [0.5, true, false]);
    deepStrictEqual(parser.diagnostics.map(d => d.code), ["W_UNKNOWN_FUNCTION"]);
    sameAs("1 @br(80) 2", "1 @br(80px) 2");   // 长度参数的纯数字仍是像素字面量
    expectDiagnostics("@set(a=80) @br(@a)", "E_VALUE_TYPE");
    const [longDiag] = expectDiagnostics('@div(1, "aaaaaaaaaa"\n+ "bbbbbbbbbb"\n+ "cccccccccc")', "E_VALUE_TYPE").diagnostics;
    const { ref } = longDiag.params!;
    assert(!ref.includes("\n") && ref.endsWith("…"), longDiag.message);
});

test("文字参数以 @名字 开头时求值，语法糖歌词和非标识符 @ 保留原文", () => {
    sameAs("@text(a+b)", '@text("a+b")');
    expectCompileError("@text(@1 abc)", "E_EXPR_SYNTAX");
    strictEqual(compileValid('@page(barNumbering="(1)") 1').layout.pages[0].config.barNumbering, "(1)");
    for (const lyrics of ["@hold 二", '@hold + "x"', "@1 abc"]) {
        const source = `N: 1 2\nL: ${lyrics}`;
        sameAs(`@set(hold="x")\n${source}`, source);
    }
    sameAs('@voice({1 2}, "主唱", "1"+"3")', '@voice({1 2}, "主唱", "13")');
    sameAs(String.raw`@voice({1 2}, "主唱", "1\"+\"3")`, String.raw`N(主唱): 1 2` + "\n" + String.raw`L: "1\"+\"3"`);
    sameAs('@set(hold="x") @voice({1 2}, , @hold, 副歌="1"+"3")', '@voice({1 2}, , "x", 副歌="13")');
    for (const text of ["@ 你好", "@@hold"]) {
        sameAs(`@set(hold="x") @voice({1 2}, , ${text})`, `@voice({1 2}, , "${text}")`);
    }
    expectCompileError('@text("abc)', "E_UNTERMINATED_CALL");
    expectCompileError("@text(@foo)", "E_UNDEFINED_NAME");
    expectCompileError('@text(@foo + "x")', "E_UNDEFINED_NAME");
});

test("表达式中的调用和求值失败", () => {
    for (const [source, code] of [
        ["@div(1, @note())", "E_VALUE_TYPE"],
        ["@set(m={1}) @div(1, @m())", "E_VALUE_TYPE"],
        ["@set(cnt=2) @div(1, @cnt())", "E_NOT_A_FUNCTION"],
        ["@div(1, @zz())", "E_UNKNOWN_FUNCTION"],
        ["@div(1, @nope + 1)", "E_UNDEFINED_NAME"],
    ]) {
        const { lowering } = expectDiagnostics(source, code);
        assert(lowering.duration.equals(1, 2), source);
        expectCompileError(`@set(strict=true) ${source}`, code);
    }
});

test("@名字() 在调用处重新解析，设置与名字都按调用处查找", () => {
    sameAs("@set(123={1 2}) @123() 3 @123()", "{1 2} 3 {1 2}");
    sameAs("@set(m={1 @x()}) @set(x={2}) { @set(note.octave=5) @m() }", "{ @set(note.octave=5) {1 {2}} }");
    sameAs("@set(m={2@b @tie(a, b)}) 1@a @m()", "1@a {2@b @tie(a, b)}");
    const source = "@set(m={1 2}) @m() @m()";
    const [, first, second] = parse(source).children;
    assert(first !== second && first.sourceSpan !== second.sourceSpan && first.toString(source) === second.toString(source), "each expansion must build fresh nodes and spans");
    expectDiagnostics("@set(m={1}) @m(2, x=3)", "W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG");
    expectCompileError("@set(a={1 @a()}) @a()", "E_EXPANSION_TOO_DEEP");
    expectCompileError("@set(a={@div(@a())}) @div(@a())", "E_EXPANSION_TOO_DEEP");
});

test("自定义变量不能与内置函数同名（含别名，不分大小写）", () => {
    for (const [source, plain] of [["@set(note=1) 2", "2"], ["@set(set=1) @set(x=2)", "@set(x=2)"], ['@set(N={1}) @text("a")', '@text("a")']]) {
        const { layout } = expectDiagnostics(source, "W_SET_FUNCTION_NAME");
        deepStrictEqual(recordCommands(layout), recordCommands(compileValid(plain).layout), source);
    }
});

test("只有 {…} 内容能调用，数据变量与系统选项报不是函数", () => {
    for (const source of ["@set(gap=2em) @gap()", '@set(m="{1 2}") @m()', "@fontsize()"]) {
        expectDiagnostics(source, "W_NOT_A_FUNCTION");
        expectCompileError(`@set(strict=true) ${source}`, "E_NOT_A_FUNCTION");
    }
});

test("通用参数解析保留 0、false 和空字符串", () => {
    class ValueFunction extends ASTFunctionNode {
        static override def: FunctionDef = {
            name: "value", description: "", details: "",
            args: [
                { name: "count", type: "number", default: 1 },
                { name: "enabled", type: "boolean", default: true },
                { name: "label", type: "string", default: "Default" },
            ],
        };
    }
    const context = parsedContext("");
    const node = new ValueFunction({ start: 0, end: 0 });
    context.variables = { "value.count": 2, "value.enabled": true, "value.label": "Preset" };
    const expected = [0, false, ""];
    const positional: FunctionArgs = new Map(expected.entries());
    deepStrictEqual(node.getArgValue(positional, context), expected);
    const named = new Map<string | number, paramValue>([
        ["count", 0], ["enabled", false], ["label", ""], [0, 2], [1, true], [2, "Position"],
    ]);
    deepStrictEqual(node.getArgValue(named, context), expected);
    context.variables = { "value.count": 0, "value.enabled": false, "value.label": "" };
    deepStrictEqual(node.getArgValue(new Map(), context), expected);
});

test("仅命名选项不占用位置参数，必需的位置参数仍会校验", () => {
    class OptionsFunction extends ASTFunctionNode {
        static override def: FunctionDef = {
            name: "options", description: "", details: "", extraArgs: "content",
            args: [
                { name: "style", type: "string", default: "[-]", namedOnly: true },
                { name: "count", type: "number", default: null },
            ],
        };
    }
    const node = new OptionsFunction({ start: 0, end: 0 });
    const context = parsedContext("");
    context.variables["options.style"] = "";
    const args = new Map<string | number, paramValue>([[0, 7], [1, "extra"]]);
    deepStrictEqual(node.getArgValue(args, context), ["", 7]);
    args.set("style", "{-}");
    deepStrictEqual(node.getArgValue(args, context), ["{-}", 7]);
    expectDiagnostic(() => node.getArgValue(new Map([["style", "[-]"]]), context), "E_MISSING_REQUIRED_ARG");
});

test("别名写法归一到主名，长度默认值与 em 字号按声明类型和当前字号解析", () => {
    strictEqual(commandsOfKind("@set(n.color=#f00) 1", "text")[0].style.fill, "#f00");
    for (const source of ["@set(text.size=2em) @text(A)", "@set(fontsize=2em) @text(A, size=1em)"]) {
        assertNear(sizeOf(layoutOf(source).hosts[0].node), 36, source);
    }
});

test("目标参数不存在时报警而不是静默无效", () => {
    for (const target of [
        "text.sizee", "head.left", "dyn.from",
        "note.weight", "n.weight", "meter.weight", "rest.weight",
        ...["note", "n", "key", "meter", "tuplet", "head", "symbol", "volta", "voice", "v", "voices", "vs"].map(name => `${name}.font`),
    ]) {
        const source = `@set(${target}="Unused")`;
        const parser = parsedContext(source);
        deepStrictEqual(parser.diagnostics.map(item => [item.code, source.slice(item.span.start, item.span.end)]),
            [["W_SET_UNKNOWN_TARGET", target]]);
        assert(!Object.hasOwn(parser.variables, target), "unknown target must not be stored");
    }
});

test("voice connection defaults preserve empty strings, scopes and final block arity", () => {
    const source = [
        '@set(vs.connect="[-2]{3-}")',
        "N: 1", "N: 2", "N: 3", "N: 4", "",
        "{", '@set(voices.connect="")', "N: 5", "N: 6", "}", "",
        "N: 1", "N: 2", "N: 3", "",
        'V|:', "N: 1", "N: 2",
    ].join("\n");
    const values = astNodes(compileValid(source).ast)
        .filter(node => node instanceof ASTFunctionNode && node.callName === "voices")
        .map(node => [...node.toString(source).matchAll(/connect="([^"]*)"/g)].at(-1)![1]);
    deepStrictEqual(values, ["[-2]{3-}", "", "[-2]{3-}", ""]);
});

test("空右值恢复内置默认值：@set 支持系统选项与函数参数，普通调用仅具名空值跳过 @set", () => {
    sameAs(
        "@set(fontsize=24px, note.color=#f00) 1 { @set(fontsize=, note.color=) 2 } 3",
        "@set(fontsize=24px, note.color=#f00) 1 { @set(fontsize=18px, note.color=#000) 2 } 3",
    );
    sameAs("@set(note.octave=5) @set(note.octave=) @set(o=@note.octave) @note(C, octave=@o)", "@note(C, octave=4)");
    const resetParser = parsedContext("@set(note.octave=5) @set(note.octave=)");
    assert(!Object.hasOwn(resetParser.variables, "note.octave"), "reset must delete local setting override");
    const reset = "@set(fontsize=, note.color=)";
    strictEqual(parse(reset).children[0].toString(reset), reset);
    expectDiagnostics("@set(x=1) @set(x=) @note(1, octave=@x)", "W_SET_INVALID_VALUE");
    compileValid("@head() 1", { variables: { "head.left": "A" } });

    sameAs("@set(note.color=#f00, note.acc=#) @note(1, color=) @note(1, color=#0f0, color=) @note(2, , 1) @note(2, acc=, octave=1)",
        '@note(1, #, 0, #000) @note(1, #, 0, #000) @note(2, #, 1, #f00) @note(2, "", 1, #f00)');
    sameAs("@set(note.octave=5) @note(1, octave=) @note(C, octave=) @note(C5, octave=)", '@note(1, "", 0) @note(C, "", 4) @note(C5)');
    expectCompileError("@set(note.name=1) @set(note.name=) @note()", "E_MISSING_REQUIRED_ARG");
    expectCompileError("@set(note.name=1) @note(name=)", "E_MISSING_REQUIRED_ARG");
    sameAs("@head(left={@text(A)}, left=) 1", "@head() 1");
    sameAs('@set(f=@fun({ @note(1, color=@c) }, c="#f00")) @f(c="#0f0", c=)', "@note(1, color=#f00)");

    const seen: (number | undefined)[] = [];
    class DynFunction extends ASTFunctionNode {
        static override def: FunctionDef = { name: "dynopt", description: "", details: "", args: [{ name: "opt", type: "number" }] };
        constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
            super(span, parent);
            seen.push(this.getArgValue(args, ctx)[0] as number | undefined);
        }
    }
    compileValid("@dynopt() @set(dynopt.opt=5) @dynopt() @dynopt(opt=) { @set(dynopt.opt=) @dynopt() } @dynopt()", {
        functions: [...defaultFunctions, DynFunction],
    });
    deepStrictEqual(seen, [undefined, 5, undefined, undefined, 5]);
});
