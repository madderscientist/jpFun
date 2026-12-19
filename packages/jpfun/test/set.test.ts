import { test } from "node:test";
import { deepStrictEqual } from "node:assert";

import { ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type FunctionDef, type paramValue, type SourceSpan } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { compileScore } from "../src/pipeline.js";
import { assert, commandsOfKind, compileValid, createParser, expectCompileError, expectDiagnostic, layoutOf, nearly, parse, recordCommands, sameAs } from "./helpers.js";
import { sizeOf } from "../src/functions/temporal.js";

test("自定义变量允许与原型属性同名，并保留假值", () => {
    const source = '@set(constructor="Custom", tostring=false)';
    const parser = createParser(source);
    parser.parse();
    deepStrictEqual([parser.variables.constructor, parser.variables.tostring, parser.diagnostics], ["Custom", false, []]);
    for (const name of ["custom", "constructor", "toString"]) {
        for (const value of [false, 0, "", undefined]) {
            parser.setVariable(name, value);
            deepStrictEqual(parser.variables[name], value);
        }
    }
});

test("整参数 @名字 读取变量，类型须与参数一致，未定义的保持原样", () => {
    sameAs('@set(o=5, c="#f00") @set(note.octave=@o, note.color=@c) 1', "@set(note.octave=5, note.color=#f00) 1");
    sameAs("@set(m={1 2}) @voice(@m(), @nope)", "@voice({1 2}, @nope)");
    sameAs("@set(o=5) { @set(o=6) } @set(a=@o, o=7) @set(note.octave=@a) 1", "@set(note.octave=5) 1");
    sameAs('@set(t="1", g=1px) @text(@t) @br(@g)', '@text("1") @br(1px)');
    for (const source of ['@set(o="5") @set(note.octave=@o)', "@set(a=1) @set(fontsize=@a)", "@set(a=1) @set(font=@a)"]) {
        deepStrictEqual(compileScore(source).diagnostics.map(d => d.code), ["E_VALUE_TYPE"], source);
        expectDiagnostic(() => compileScore(`@set(strict=true) ${source}`), "E_VALUE_TYPE");
    }
    // 必填参数类型不符直接抛出，不被缺参错误掩盖
    for (const source of ["@set(a=1) @text(@a)", "@set(m={1}) @text(@m)"]) {
        expectDiagnostic(() => compileScore(source), "E_VALUE_TYPE");
    }
});

test("@名字 也读系统选项和函数参数的当前值，@set 复制的是当时的值", () => {
    sameAs("1 @br(@fontsize) 2", "1 @br(18px) 2");
    sameAs("@set(a=@fontsize) @set(fontsize=30px) 1 @br(@a) 2 @br(@fontsize) 3", "@set(fontsize=30px) 1 @br(18px) 2 @br(30px) 3");
    sameAs("@set(o=@note.octave, c=@N.color) @set(note.octave=@o, note.color=@c) C", "@set(note.octave=4, note.color=\"#000\") C");
    sameAs("@set(n.octave=5) @set(note.octave=@note.octave) @set(o=@n.octave) @set(note.octave=@o) C", "@set(note.octave=5) C");
    deepStrictEqual(compileScore("@set(note.color=@note.octave)").diagnostics.map(d => d.code), ["E_VALUE_TYPE"]);
    // 内容与标签参数不是设置，与 @set 一致，读不到
    expectDiagnostic(() => compileScore('@text("" + @head.left)'), "E_UNDEFINED_NAME");
});

test("自定义变量的值是表达式，结果决定类型，文字须加引号", () => {
    const valid = '@set(a=1, b=-1.5, c=2em, d=true, e="x, y", f={1 2}, g=@c, empty="", blank={}, fontsize=20px)';
    compileValid(valid);
    deepStrictEqual(parse(valid).children[0].toString(valid), valid.replace("@c", "2em"));
    for (const [value, code] of [["#f00", "E_EXPR_SYNTAX"], ["C", "E_EXPR_SYNTAX"], ["1 2", "E_EXPR_SYNTAX"], ["@nope", "E_UNDEFINED_NAME"],
        ["@x", "E_UNDEFINED_NAME"], ["{1} 2", "E_EXPR_SYNTAX"], ['"a" "b"', "E_EXPR_SYNTAX"], ['"abc', "E_EXPR_INCOMPLETE"], ["", "W_SET_INVALID_VALUE"]]) {
        deepStrictEqual(compileScore(`@set(x=${value})`).diagnostics.map(d => d.code), [code], value);
    }
    for (const name of ["my-var", "__proto__"]) deepStrictEqual(compileScore(`@set(${name}=1)`).diagnostics.map(d => d.code), ["W_SET_INVALID_NAME"], name);
});

test("参数不是该类型的字面量时按表达式求值", () => {
    sameAs("@set(cnt=2) @div(1, @cnt)", "@div(1, 2)");
    sameAs("@set(note.octave=@note.octave + 1) C", "@set(note.octave=5) C");
    sameAs('@set(cnt=2) @text("第" + @cnt + "段")', '@text("第2段")');
    sameAs("1 @br(1em + 2px) 2", "1 @br(20px) 2");
    sameAs("@set(fontsize=10px) @set(size=1em+12px) @set(fontsize=12px) @bar(1, length=@size)", "@set(fontsize=12px) @bar(1, length=24px)");
    const mixed = "@set(a=1em + 12px, b=2em - 3px)";
    deepStrictEqual(parse(mixed).children[0].toString(mixed), mixed);
    const parser = createParser("@set(x=1/2, b=1 == 1)");
    parser.parse();
    deepStrictEqual([parser.variables.x, parser.variables.b, parser.diagnostics], [0.5, true, []]);
    sameAs("1 @br(80) 2", "1 @br(80px) 2");   // 长度参数的纯数字仍是像素字面量
    deepStrictEqual(compileScore("@set(a=80) @br(@a)").diagnostics.map(d => d.code), ["E_VALUE_TYPE"]);
    const longDiag = compileScore('@div(1, "aaaaaaaaaa"\n+ "bbbbbbbbbb"\n+ "cccccccccc")').diagnostics[0];
    assert(longDiag.code === "E_VALUE_TYPE" && !longDiag.params!.ref.includes("\n") && longDiag.params!.ref.endsWith("…"), longDiag.message);
});

test("文字参数只在像表达式时求值，语法糖歌词、非标识符 @ 和单独未定义 @名字 保留原文", () => {
    sameAs("@text(a+b)", '@text("a+b")');
    sameAs('@text("abc)', String.raw`@text("\"abc")`);
    sameAs('@text(")', String.raw`@text("\"")`);
    deepStrictEqual(compileValid("@page(barNumbering=(1)) 1").layout.pages[0].config.barNumbering, "(1)");
    sameAs("@text(@foo)", '@text("@foo")');
    sameAs("@text(@1 abc)", '@text("@1 abc")');
    sameAs('@set(hold="x")\nN: 1 2\nL: @hold 二', "N: 1 2\nL: @hold 二");
    sameAs('@set(hold="x")\nN: 1 2\nL: @hold + "x"', 'N: 1 2\nL: @hold + "x"');
    sameAs('@voice({1 2}, "主唱", "1"+"3")', '@voice({1 2}, "主唱", "13")');
    sameAs(String.raw`@voice({1 2}, "主唱", "1\"+\"3")`, String.raw`N(主唱): 1 2` + "\n" + String.raw`L: "1\"+\"3"`);
    sameAs('@set(hold="x") @voice({1 2}, , @hold, 副歌="1"+"3")', '@voice({1 2}, , "x", 副歌="13")');
    sameAs('@set(hold="x") @voice({1 2}, , @ 你好)', '@voice({1 2}, , "@ 你好")');
    sameAs('@set(hold="x") @voice({1 2}, , @@hold)', '@voice({1 2}, , "@@hold")');
    expectDiagnostic(() => compileScore('@text(@foo + "x")'), "E_UNDEFINED_NAME");  // 必选参数求值失败直接抛出
});

test("表达式中的调用和求值失败", () => {
    for (const [source, code] of [["@div(1, @note())", "E_VALUE_TYPE"], ["@set(m={1}) @div(1, @m())", "E_VALUE_TYPE"],
        ["@set(cnt=2) @div(1, @cnt())", "E_NOT_A_FUNCTION"], ["@div(1, @zz())", "E_UNKNOWN_FUNCTION"], ["@div(1, @nope + 1)", "E_UNDEFINED_NAME"]]) {
        const result = compileScore(source);
        deepStrictEqual(result.diagnostics.map(d => d.code), [code], source);
        assert(result.lowering.duration.equals(1, 2), "a failed optional argument falls back to its default");
        expectDiagnostic(() => compileScore(`@set(strict=true) ${source}`), code);
    }
});

test("@名字() 在调用处重新解析，设置与名字都按调用处查找", () => {
    sameAs("@set(m={1 2}) @m() 3 @m()", "{1 2} 3 {1 2}");
    sameAs("@set(m={1 @x()}) @set(x={2}) { @set(note.octave=5) @m() }", "{ @set(note.octave=5) {1 {2}} }");
    sameAs("@set(m={2@b @tie(a, b)}) 1@a @m()", "1@a {2@b @tie(a, b)}");
    const source = "@set(m={1 2}) @m() @m()";
    const [, first, second] = parse(source).children;
    assert(first !== second && first.sourceSpan !== second.sourceSpan && first.toString(source) === second.toString(source), "each expansion must build fresh nodes and spans");
    deepStrictEqual(compileScore("@set(m={1}) @m(2, x=3)").diagnostics.map(d => d.code), ["W_TOO_MANY_POS_ARGS", "W_UNKNOWN_ARG"]);
    expectCompileError("@set(a={1 @a()}) @a()", "E_EXPANSION_TOO_DEEP");
    expectCompileError("@set(a={@div(@a())}) @div(@a())", "E_EXPANSION_TOO_DEEP");
});

test("自定义变量不能与内置函数同名（含别名，不分大小写）", () => {
    for (const [source, plain] of [["@set(note=1) 2", "2"], ["@set(set=1) @set(x=2)", "@set(x=2)"], ['@set(N={1}) @text("a")', '@text("a")']]) {
        deepStrictEqual(compileScore(source).diagnostics.map(d => d.code), ["W_SET_FUNCTION_NAME"], source);
        deepStrictEqual(recordCommands(compileScore(source).layout), recordCommands(compileValid(plain).layout), source);
    }
});

test("只有 {…} 内容能调用，数据变量与系统选项报不是函数", () => {
    for (const source of ["@set(gap=2em) @gap()", '@set(m="{1 2}") @m()', "@fontsize()"]) {
        deepStrictEqual(compileScore(source).diagnostics.map(d => d.code), ["W_NOT_A_FUNCTION"], source);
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
    const context = new ParserContext({ source: "" });
    const node = new ValueFunction({ start: 0, end: 0 });
    context.variables = { "value.count": 2, "value.enabled": true, "value.label": "Preset" };
    const positional: FunctionArgs = new Map<string | number, paramValue>([[0, 0], [1, false], [2, ""]]);
    deepStrictEqual(node.getArgValue(positional, context), [0, false, ""]);
    const named: FunctionArgs = new Map<string | number, paramValue>([
        ["count", 0], ["enabled", false], ["label", ""], [0, 2], [1, true], [2, "Position"],
    ]);
    deepStrictEqual(node.getArgValue(named, context), [0, false, ""]);
    context.variables = { "value.count": 0, "value.enabled": false, "value.label": "" };
    deepStrictEqual(node.getArgValue(new Map(), context), [0, false, ""]);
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
    const context = new ParserContext({ source: "" });
    context.variables["options.style"] = "";
    const args: FunctionArgs = new Map<string | number, paramValue>([[0, 7], [1, "extra"]]);
    deepStrictEqual(node.getArgValue(args, context), ["", 7]);
    args.set("style", "{-}");
    deepStrictEqual(node.getArgValue(args, context), ["{-}", 7]);
    expectDiagnostic(() => node.getArgValue(new Map([["style", "[-]"]]), context), "E_MISSING_REQUIRED_ARG");
});

test("别名写法归一到主名，长度默认值与 em 字号按声明类型和当前字号解析", () => {
    deepStrictEqual(commandsOfKind(`@set(n.color=#f00) 1`, "text")[0].style.fill, "#f00");
    for (const source of ["@set(text.size=2em) @text(A)", "@set(fontsize=2em) @text(A, size=1em)"]) {
        assert(nearly(sizeOf(layoutOf(source).hosts[0].node), 36), source);
    }
});

test("bool 默认值不会被当成非空字符串", () => {
    // 旧实现存字符串 "false"，恒为真，反而打开了 strict
    deepStrictEqual(compileScore(`@set(strict=false) @nosuchfn()`).diagnostics.map(item => item.code), ["W_UNKNOWN_FUNCTION"]);
});

test("目标参数不存在时报警而不是静默无效", () => {
    for (const target of [
        "text.sizee", "head.left", "dyn.from",
        "note.weight", "n.weight", "meter.weight", "rest.weight",
        ...["note", "n", "key", "meter", "tuplet", "head", "symbol", "volta", "voice", "v", "voices", "vs"].map(name => `${name}.font`),
    ]) {
        const source = `@set(${target}="Unused")`;
        const parser = createParser(source);
        parser.parse();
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
    const result = compileValid(source);
    const values: string[] = [];
    const visit = (node: ASTNodeBase) => {
        if (node instanceof ASTFunctionNode && node.callName === "voices") {
            values.push([...node.toString(source).matchAll(/connect="([^"]*)"/g)].at(-1)![1]);
        }
        for (const child of node.children ?? []) visit(child);
    };
    visit(result.ast);
    deepStrictEqual(values, ["[-2]{3-}", "", "[-2]{3-}", ""]);
});

test("空右值恢复内置默认值：@set 支持系统选项与函数参数，普通调用仅具名空值跳过 @set", () => {
    // 系统选项与函数参数支持 @set(k=) 复位并按作用域隔离，自定义变量留空仍报警
    sameAs(
        "@set(fontsize=24px, note.color=#f00) 1 { @set(fontsize=, note.color=) 2 } 3",
        "@set(fontsize=24px, note.color=#f00) 1 { @set(fontsize=18px, note.color=#000) 2 } 3",
    );
    sameAs("@set(note.octave=5) @set(note.octave=) @set(o=@note.octave) @note(C, octave=@o)", "@note(C, octave=4)");
    // 函数参数复位直接删除局部覆盖键，不残留 undefined 自有属性
    const resetParser = createParser("@set(note.octave=5) @set(note.octave=)");
    resetParser.parse();
    assert(!Object.hasOwn(resetParser.variables, "note.octave"), "function setting reset must delete the local override key");
    deepStrictEqual(parse("@set(fontsize=, note.color=)").children[0].toString("@set(fontsize=, note.color=)"),
        "@set(fontsize=, note.color=)");
    const badCustom = compileScore("@set(x=1) @set(x=) @note(1, octave=@x)");
    deepStrictEqual(badCustom.diagnostics.map(item => item.code), ["W_SET_INVALID_VALUE"]);

    // 不可由 @set 写入的 content/label 参数不得误读外部注入的同名变量
    compileValid("@head() 1", { variables: { "head.left": "A" } });

    // 具名空值跳过外层 @set 回到内置默认；位置空位仍继承 @set
    sameAs("@set(note.color=#f00) @note(1, color=) @note(2)", "@note(1, color=#000) @note(2, color=#f00)");
    sameAs("@set(note.color=#f00) @note(1, color=#0f0, color=)", "@note(1, color=#000)");
    sameAs("@set(note.acc=#) @note(1, , 1) @note(1, acc=, octave=1)", "@note(1, #, 1) @note(1, \"\", 1)");
    sameAs("@set(note.octave=5) @note(1, octave=) @note(C, octave=) @note(C5, octave=)", "@note(1, \"\", 0) @note(C, \"\", 4) @note(C5)");

    // 必填参数恢复默认后重新触发缺参校验；可选 content 具名空值恢复缺省；@fun 同样生效
    expectCompileError("@set(note.name=1) @set(note.name=) @note()", "E_MISSING_REQUIRED_ARG");
    expectCompileError("@set(note.name=1) @note(name=)", "E_MISSING_REQUIRED_ARG");
    sameAs("@head(left={@text(A)}, left=) 1", "@head() 1");
    sameAs('@set(f=@fun({ @note(1, color=@c) }, c="#f00")) @f(c="#0f0", c=)', "@note(1, color=#f00)");

    // 选填动态默认（default: undefined）的值类型参数在 @set(k=) 与 @fn(arg=) 下均能回到 undefined
    const seen: (number | undefined)[] = [];
    class DynFunction extends ASTFunctionNode {
        static override def: FunctionDef = {
            name: "dynopt", description: "", details: "",
            args: [{ name: "opt", type: "number" }],
        };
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
