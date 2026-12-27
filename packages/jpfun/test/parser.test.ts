import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { Diagnostic, ErrorDiagnostic } from "../src/diagnostic.js";
import { ASTLabelNode, type ASTNodeBase, ASTTextNode, type FunctionDef } from "../src/functions/ASTtypes.js";
import { DashNode } from "../src/functions/dash/index.js";
import { defaultFunctions } from "../src/functions/default.js";
import { TempoNode } from "../src/functions/tempo/index.js";
import { UpNode } from "../src/functions/up/index.js";
import type { SyntaxTokenKind } from "../src/parser/grammarType.js";
import { readCall } from "../src/parser/parse-utils/call-utils.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { preprocessSource } from "../src/parser/preprocess.js";
import { analyzeScoreSyntax, compileScore } from "../src/pipeline.js";
import {
    assert, astNodes, compileValid, createParser, expectCompileError,
    expectDiagnostic, expectDiagnostics, parse, parsedContext,
} from "./helpers.js";

test("numeric arguments reject infinities and overflowing lengths", () => {
    for (const [value, code] of [["Infinity", "E_EXPR_SYNTAX"], ["-Infinity", "E_EXPR_SYNTAX"], ["1e309", "E_INVALID_RESULT"]]) {
        const result = expectDiagnostics(`@div(1, ${value})`, code);
        assert(result.lowering.duration.equals(1, 2), "invalid count must fall back to one division");
    }
    const result = expectDiagnostics(`@set(fontsize=${"9".repeat(309)}px) 1`, "E_INVALID_LENGTH");
    assert(result.layout.hosts.every(host => Number.isFinite(host.box.w) && Number.isFinite(host.box.x)), "fallback geometry must be finite");
    for (const source of ["@div(1, 1024)", "@dot(1, 1024)", "@dot(@dot(1, 800), 800)"]) {
        throws(() => compileScore(source), RangeError, "finite counts must not hang when fraction arithmetic overflows");
    }
});

test("续行、注释与 CRLF 掩码保持源码长度和行首偏移", () => {
    for (const [source, expected, comments] of [
        ["1\\\n2", "1  2", 0],
        ["1\\ % comment\n2", `1${" ".repeat(12)}2`, 1],
        ["1\\\n% 注释\n2", `1${" ".repeat(7)}2`, 1],
        ["1\r\n  % a\r\n% b\r\n2", `1 \n${" ".repeat(12)}2`, 2],
        ["1 % 注释\\\n2", `1${" ".repeat(6)}\n2`, 1],
        ["1\\\\\n2", "1 \\\n2", 0],
        ['"100%"\n% comment\n2', `"100%"\n${" ".repeat(10)}2`, 1],
        ["1\r\n2", "1 \n2", 0],
        ["1\r\n\r\n2", "1 \n \n2", 0],
        ['"a\r\n% b"\r\n2', '"a\r\n% b" \n2', 0],
        ["1\\\r\n2", "1   2", 0],
        ["1\\\\\r\n2", "1 \\ \n2", 0],
        ["1\r2", "1\r2", 0],
    ] as const) {
        const result = preprocessSource(source);
        deepStrictEqual(result.maskedSource, expected);
        deepStrictEqual(result.maskedSource.length, source.length);
        deepStrictEqual(result.lineStarts, [
            0, ...[...source.matchAll(/\r\n|\r|\n/g)].map(match => match.index + match[0].length),
        ]);
        deepStrictEqual(result.commentSpans.length, comments, source);
    }
});

test("CRLF 行尾注释不吞掉 CR 之后的源码跨度", () => {
    const source = '1 % comment\r\n@div(1, nope)';
    const result = preprocessSource(source);
    deepStrictEqual(result.commentSpans, [{ start: source.indexOf("%"), end: source.indexOf("\r") }]);
    deepStrictEqual(result.maskedSource, `1${" ".repeat(source.indexOf("\n") - 1)}\n@div(1, nope)`);
    const { syntax } = analyzeScoreSyntax(source);
    deepStrictEqual(syntax.calls[0].span.start, source.indexOf("@div"));
    const [diagnostic] = expectDiagnostics(source, "E_EXPR_SYNTAX").diagnostics;
    deepStrictEqual(diagnostic.span, { start: source.indexOf("nope"), end: source.indexOf("nope") + 4 });
});

test("引号必须配对才算字符串", () => {
    for (const [source, comments] of [
        [`"100% in string" % comment`, 1],
        [`5" 英寸\n% comment`, 1],
        [`"a\\" % b" 1`, 0],
    ] as const) {
        deepStrictEqual(preprocessSource(source).commentSpans.length, comments, source);
    }
});

function expectTokens(source: string, expected: Partial<Record<SyntaxTokenKind, string[]>> = {}) {
    const { syntax, diagnostics } = analyzeScoreSyntax(source);
    const tokens = syntax.tokens.map(({ kind, span }) => [kind, source.slice(span.start, span.end)] as const);
    for (const [kind, texts] of Object.entries(expected)) {
        for (const text of texts) {
            assert(tokens.some(([k, value]) => k === kind && value === text), `${source} 缺少 ${kind} 标记 ${text}`);
        }
    }
    return { tokens, calls: syntax.calls, diagnostics };
}

test("head 行语法糖只标记前缀并递归显式内容", () => {
    const source = `H.title: jpFun 简谱示例
H.title: @box(@text(测试))`;
    const { tokens } = expectTokens(source, {
        operator: ["H.title:"], string: ["jpFun 简谱示例"], function: ["@box", "@text"],
    });
    assert(!tokens.some(([kind, text]) => text === "H.title: jpFun 简谱示例" || (kind === "atom" && text === "F")),
        "bare head text must neither join the operator token nor be scanned as note sugar");
});

test("readCall locates first top-level equals, resets at commas and preserves empty args", () => {
    const source = 'x@f(, a=b=c, "k=v", @g(k=v), {k=v,(}, =x=y, key = "a=b"';
    const call = readCall(source, 1, 55)!;
    const slice = (span?: { start: number; end: number }) => span ? source.slice(span.start, span.end) : null;
    deepStrictEqual(
        call.args.map(arg => [slice(arg.nameSpan), slice(arg.valueSpan)]),
        [[null, ""], ["a", "b=c"], [null, '"k=v"'], [null, "@g(k=v)"], [null, "{k=v,(}"], [null, "=x=y"], ["key", '"a=b"']],
    );
    deepStrictEqual(call.closeParenSpan, undefined);
    // 比较运算符中的 = 不分隔参数名，且不越过 end
    const compare = "@f(a==1, b!=2, c<=3, d>=4, k=1==1)";
    deepStrictEqual(readCall(compare, 0, compare.length)!.args.map(arg => arg.nameSpan && compare.slice(arg.nameSpan.start, arg.nameSpan.end)), [undefined, undefined, undefined, undefined, "k"]);
    deepStrictEqual(readCall("@f(a==1)", 0, 5)!.args[0].nameSpan, { start: 3, end: 4 });
    for (const empty of ["@f()", "@f( )", "@f(", "@f( "]) {
        deepStrictEqual(readCall(empty, 0, empty.length)?.args, [], empty);
    }
});

test("未闭合的调用（含嵌套）仍向编辑器暴露语法信息并报错", () => {
    const incomplete = `@page(width=800px, height= % comment`;
    const { calls, diagnostics } = expectTokens(incomplete, {
        function: ["@page"], property: ["width"], length: ["800px"], comment: ["% comment"],
    });
    strictEqual(calls.length, 1);
    strictEqual(calls[0].closeParenSpan, undefined);
    deepStrictEqual(diagnostics.map(item => item.code), ["E_UNTERMINATED_CALL"]);

    const nested = analyzeScoreSyntax(`{@page(width=1}`);
    assert(nested.syntax.calls.some(call => call.name === "page"), "an incomplete nested call must remain visible");
    assert(nested.diagnostics.some(item => item.code === "E_UNTERMINATED_CALL"), "an incomplete nested call must report its error");

    expectCompileError(`@page(width=795px, he`, "E_UNTERMINATED_CALL");
    deepStrictEqual(analyzeScoreSyntax(`@page(width=795px, he`).diagnostics.map(item => item.code), ["E_UNTERMINATED_CALL"]);
    deepStrictEqual(analyzeScoreSyntax(`@page(width=795px, 1, he`).diagnostics.map(item => item.code), ["E_UNTERMINATED_CALL", "E_POSARG_AFTER_KWARG"]);
});

test("voice connection declarations are complete operator tokens, not notes or bars", () => {
    for (const marker of ["V{}:", "V[]:", "V|:", "V{钢琴}:", "V[合唱]:", 'V{"Piano [I]"}:']) {
        for (const source of [`  ${marker} % group\nN: 1\nN: 2`, `1 ${marker}N:1 N:2`, `{${marker} N:1 N:2}`]) {
            const { syntax, diagnostics } = analyzeScoreSyntax(source);
            deepStrictEqual(diagnostics, []);
            const start = source.indexOf(marker);
            const end = start + marker.length;
            deepStrictEqual(syntax.tokens.filter(token => token.span.start >= start && token.span.start < end),
                [{ kind: "operator", span: { start, end } }], `${marker} must be a single complete operator`);
        }
    }
    for (const incomplete of ["V", "V{", "V{}", "V{钢琴", "V{钢琴}", "V[", "V[]", "V[合唱", "V[合唱]", 'V{"unclosed}:', "V|"]) {
        analyzeScoreSyntax(incomplete);
    }
    for (const source of ['"V{}: V[]: V|:"', "N:1\nL: V{}: V[]: V|:", "% V{}: V[]: V|:"]) {
        const { tokens } = expectTokens(source);
        assert(!tokens.some(([kind, text]) => kind === "operator" && text.startsWith("V")),
            "strings, lyrics and comments must not start connection groups");
    }
});

test("语法 token 在跨越被掩码注释时保持有序、不重叠且不越界，calls 严格递增", () => {
    const samples = [
        `1 @gliss(a, b)\n\n% 滑音连接非常自由\n1@a 2 3@b`,
        `N: 1 2\nL: 啦 啦 % 行尾注释\nN: 3 4`,
        `N: 1 2\r\nL: 啦 啦 % CRLF 注释\r\nN: 3 4`,
        `@text(第一行 % 参数内注释\n第二行)`,
        `1 \\ % 续行注释\n2`,
        `H.title: 标题 % 注释\nH.title: @box(@text(甲 % 乙\n丙))`,
        `{1 % a\n 2 {3 % b\n 4} % c\n 5} % 文件末尾注释`,
        `@voices(@voice({1/ 2} % x\n, A))`,
        `@page(width=800px, height= % 未闭合`,
        `@set(oct = @fun({ @set(note.octave = @note.octave + @d) @body() }, body, d=1)) @text("第" + @n + "段") @if(@c, {1 2}, {3 4})`,
        `@set(m = {1 2 % 未闭合`,
        `@fun({@"{"})`,
    ];
    for (const source of samples) {
        const { tokens, calls } = analyzeScoreSyntax(source).syntax;
        let offset = 0;
        for (const { span: { start, end } } of tokens) {
            assert(offset <= start && start < end && end <= source.length, `${source} [${start}, ${end}) after ${offset}`);
            offset = end;
        }
        deepStrictEqual(tokens.filter(token => token.kind === "comment").map(token => token.span),
            preprocessSource(source).commentSpans, `every comment must be emitted intact: ${source}`);
        for (let i = 1; i < calls.length; i++) {
            assert(calls[i - 1].span.start < calls[i].span.start, `calls must be strictly increasing: ${source}`);
        }
    }
});

test("表达式语法着色区分变量、运算符、嵌套调用与乐谱块，且不与标签混淆", () => {
    const source = `@set(
    motif = {1/ 2},
    note.color = #f00,
    f = @fun({ @note(@k) }, k, d=1em + 2px)
)
@text("第" + @n + "段") @if(@c, {5 6}, {})`;
    const { tokens, calls } = expectTokens(source, {
        atom: ["1", "5"], operator: ["/", "+"], string: ["#f00", '"第"', '"段"'],
        variable: ["@k", "@n", "@c"], property: ["k", "d"], length: ["1em", "2px"],
    });
    assert(!tokens.some(([kind]) => kind === "label"), "expression @variables must never be emitted as label tokens");
    deepStrictEqual(calls.map(c => c.name), ["set", "fun", "note", "text", "if"]);
    // 表达式中 @gap-(@d) 不得把 @gap- 误判为函数调用
    const minus = expectTokens("@set(gap=2em, d=1em) @br(@gap-(@d))", { variable: ["@gap"], operator: ["-"] });
    deepStrictEqual(minus.calls.map(c => c.name), ["set", "br"]);
});

test("变长内容、命名参数与标签保留各自的词法类型", () => {
    const source = "@set(fontsize=30, count=2) 1@a 2@b @tie(a,b,height=0.5em) @up(1,2) @voices(@voice({3/ 4}, A))";
    const { tokens } = expectTokens(source, { length: ["30", "0.5em"], number: ["2"], label: ["a", "b"], operator: ["/"] });
    deepStrictEqual(tokens.filter(([kind]) => kind === "atom").map(([, text]) => text), ["1", "2", "1", "2", "3", "4"]);
});

test("歌词行前缀着色为运算符，歌词正文着色为字符串", () => {
    deepStrictEqual(expectTokens(`N(主): 1\nL(男): {for-@@}ev-er @`).tokens, [
        ["operator", "N(主):"],
        ["atom", "1"],
        ["operator", "L(男):"],
        ["string", "{for-@@}ev-er @"],
    ]);
});

test("词法层模式不改变被识别的语法节点", () => {
    const dual = `@set(fontsize=24)\n1 2/ 3. 5^1 @up(2,4) @div({1 2}) 6@x`;
    const grammarShape = (syntaxOnly: boolean) => createParser(dual)
        .parseGrammar(0, dual.length, syntaxOnly ? () => true : undefined)
        .map(node => typeof node === "number" ? node : [node.kind, node.span.start, node.span.end]);
    deepStrictEqual(grammarShape(false), grammarShape(true));
});

test("观察者不接管节点时语法错误照常抛出", () => {
    const seen: string[] = [];
    throws(() => createParser("@div(1").parseGrammar(0, 6, node => {
        seen.push(node.kind);
        return false;
    }));
    deepStrictEqual(seen, ["call"], "the node must be observed before validation throws");
});

test("语法糖要求注册对应的节点函数，显式调用可以通过变量转发", () => {
    const functions = defaultFunctions.filter(fn => fn !== TempoNode);
    const options = { functions, variables: { tempo: TempoNode } };
    const missingParser = { name: "TypeError", message: /@tempo\b/ };
    compileValid("@tempo(94)", options);
    throws(() => compileScore("H.tempo: 94", options), missingParser);

    functions.push({ def: TempoNode.def, evaluate: () => 94 });
    throws(() => compileScore("H.tempo: 94", { functions }), missingParser);
});

test("参数不足的调用在严格与宽容模式下各自处理", () => {
    const source = "@tie()";
    const span = { start: 0, end: source.length };
    expectDiagnostic(() => createParser(source).parse(), "E_NOT_ENOUGH_ARGS");
    for (const strict of [true, false]) {
        const parser = createParser(source);
        parser.setVariable("strict", strict);
        const expand = () => parser.expandContent({ kind: "content", ...span }, span, false, true);
        if (strict) expectDiagnostic(expand, "E_NOT_ENOUGH_ARGS");
        else strictEqual(expand(), null);
        deepStrictEqual(parser.diagnostics.map(item => item.code), strict ? [] : ["E_NOT_ENOUGH_ARGS"]);
    }
});

test("content recovery discards failed inner labels while preserving valid outer labels", () => {
    const parser = createParser("@head(center={1 @tie()}) 2");
    const nodes = parser.parse();
    deepStrictEqual(parser.labelableNodes, [nodes.at(-1)]);
    deepStrictEqual(parser.diagnostics.map(item => item.code), ["E_NOT_ENOUGH_ARGS"]);
    expectCompileError("@head(center={1 @tie()}) 2 @tie()", "E_NOT_ENOUGH_ARGS");
    const leaked = compileScore("1 @head(center={@x @tie()}) 2 @tie(x)");
    assert(leaked.diagnostics.some(item => item.code === "W_UNKNOWN_LABEL"), "failed inner label must remain unknown outside");

    for (const source of ["@div({1@x}) 2@y @tie(x,y)", "1 @div({2 @x}) 3@y @tie(x,y)"]) {
        deepStrictEqual(compileValid(source).layout.attachments.map(a => a.kind), ["tie"], source);
    }
});

test("标签不越过所在层的开头向前绑定", () => {
    for (const source of ["1 @box(@a) 2", "1@x @box(@a) 2", "@up(1, @a)", "1 {@a 2}", "1 {@a}", "N: 1 2\nN: @a 3", "1\nH.left: {@a}\n2"]) {
        const parser = parsedContext(source);
        deepStrictEqual(parser.diagnostics.map(item => item.code), ["W_LABEL_WITHOUT_TARGET"], source);
        assert(parser.labelableNodes.every(node => node?.label !== "a"), `${source}: the label must not bind before its layer`);
    }
    expectDiagnostics("1 @div({@x}) 2@y @tie(x,y)", "W_LABEL_WITHOUT_TARGET", "W_UNKNOWN_LABEL", "W_DIV_NO_TARGET");
});

test("标签名不能以 @ 开头", () => {
    for (const source of ["1@@a 2", "1@@ 2", "N: 1@@a 2"]) {
        const parser = parsedContext(source);
        deepStrictEqual(parser.diagnostics.map(item => item.code), ["W_INVALID_LABEL_NAME"], source);
        assert(parser.labelableNodes.every(node => node?.label === undefined), `${source}: the invalid label must not bind`);
    }
    expectDiagnostics("1@@a 2@b @tie(@a, b)", "W_INVALID_LABEL_NAME", "W_UNKNOWN_LABEL");
    // 只限制开头，名字中间的 @ 照常可用
    const result = compileValid("1@a@b 2@c @tie(a@b, c)");
    strictEqual(result.layout.attachments.filter(a => a.kind === "tie").length, 1);
});

test("关系函数的未知标签在非严格模式下警告并丢弃节点，严格模式保持致命", () => {
    const cases: [string, string[], string][] = [
        ["1@a 2 @tie(a, zz)", ["zz"], "tie"],
        ["1@a 2@b 3 @tie(a, b, zz)", ["zz"], "tie"],
        ["@div(1, autobeam=false)@a @div(2, autobeam=false) @beam(a, zz)", ["zz"], "beam"],
        ["1@a 2 @gliss(a, q)", ["q"], "gliss"],
        ["1@a 2 @dyn(a, zz, 24)", ["zz"], "dyn"],
        ["1@a 2 @ottava(a, zz, 1)", ["zz"], "ottava"],
        ["1 2 @volta(a, b, 1)", ["a", "b"], "volta"],
    ];
    for (const [source, missing, kind] of cases) {
        const compiled = expectDiagnostics(source, ...missing.map(() => "W_UNKNOWN_LABEL"));
        deepStrictEqual(compiled.diagnostics.map(d => d.params?.label), missing, source);
        assert(compiled.diagnostics.every(d => source.slice(d.span.start, d.span.end) === d.params?.label), source);
        assert(compiled.layout.attachments.every(a => a.kind !== kind), `${source}: failed ${kind} must be discarded`);
        expectCompileError(source, "E_UNKNOWN_LABEL", { variables: { strict: true } });
    }

    // 丢弃的关系节点对标签透明，且不影响外层容器与后续有效关系
    const transparent = expectDiagnostics("1 @tie(zz) @a 2@b @tie(a, b)", "W_UNKNOWN_LABEL");
    deepStrictEqual(transparent.layout.attachments.map(a => a.kind), ["tie"]);

    const inBox = expectDiagnostics("@box(1@a @tie(a, zz))", "W_UNKNOWN_LABEL");
    strictEqual(inBox.layout.attachments.filter(a => a.kind === "tie").length, 0);

    // 被命名参数覆写的无效位置标签不触发警告
    const overridden = compileValid("1@a 2@b @dyn(zz, b, 24, from=a)");
    deepStrictEqual(overridden.layout.attachments.map(a => a.kind), ["dyn"]);
});

test("外层后缀标签仍落到刚结束的内层，按名查找不受层限制", () => {
    for (const [source, text] of [["{2 3}@m", "3"], ["1 {2}@m", "2"], ["@box({2})@m", "2"], ["@div({1 2}, 1)@m", "2"], ["1 @voice({2 3})@m", "3"]]) {
        const parser = parsedContext(source);
        const target = parser.labelableNodes.find(node => node?.label === "m");
        assert(target && source.slice(target.sourceSpan.start, target.sourceSpan.end) === text, `${source}: m must label ${text}`);
        deepStrictEqual(parser.diagnostics, [], source);
    }
    const result = compileValid("1@a @box({2@b @tie(a, b)})");
    strictEqual(result.layout.attachments.filter(a => a.kind === "tie").length, 1);
});

test("必填 content 参数解析失败时抛出真正的内部错误而非缺参", () => {
    expectDiagnostic(() => createParser("@set(strict=true) @box(1@a @tie(a,zz))").parse(), "E_UNKNOWN_LABEL");
    expectDiagnostic(() => createParser("@div(@box(1 2 @n(Q) 3))").parse(), "E_WRONG_NOTE_NAME");
});

test("内容解析恢复时不重复记录内部错误", () => {
    const failure = new ErrorDiagnostic("E_TEST_ATOM", "atom", { start: 4, end: 5 });
    class Fail extends DashNode {
        static override def: FunctionDef = { name: "fail", description: "", details: "", args: [] };
        static override deSugarAtom(source: string, start: number) {
            if (source[start] === "!") throw failure;
            return null;
        }
    }
    const parser = new ParserContext({ source: "@up(!) 1" });
    parser.registerFunctions([...defaultFunctions, Fail]);
    parser.parse();
    deepStrictEqual(parser.diagnostics.filter(item => item === failure).length, 1);
});

test("增时线独立承载标签，时值包装透明，小节线保持透明", () => {
    for (const dash of ["-", "-/.", "@dash()", "@div(-,1)", "@box(-)"]) {
        const parser = parsedContext(`1@a ${dash}@b`);
        const targets = parser.labelableNodes.filter(node => node?.label);
        deepStrictEqual(targets.map(node => node?.label), ["a", "b"], dash);
        assert(targets[1] instanceof DashNode, dash);
        deepStrictEqual(parser.diagnostics, [], dash);
    }
    deepStrictEqual(parsedContext("1 |@a").labelableNodes.map(node => node?.label), ["a"]);
});

test("标签的 target 指向被标注对象，不随容器改写", () => {
    const labelsOf = (root: ASTNodeBase) => astNodes(root).filter(node => node instanceof ASTLabelNode);
    const targetStart = (label: ASTLabelNode) => label.target.sourceSpan.start;

    // 根 ASTBraceNode 会把顶层节点的 parent 改写成自己，target 必须幸免
    const flat = parse(`1@x 2@y`);
    const flatLabels = labelsOf(flat);
    deepStrictEqual(flatLabels.map(targetStart), [0, 4]);
    assert(flatLabels.every(label => label.parent === flat), "parent must keep meaning the AST container");

    // 同名标签可以反复使用，各自指向自己那个对象
    const reused = labelsOf(parse(`1@x 2@y @tie(x,y) 3@x 4@y @tie(x,y)`));
    deepStrictEqual(reused.filter(label => label.label === "x").map(targetStart), [0, 18]);

    deepStrictEqual(labelsOf(parse("@div({1@x})")).map(targetStart), [6]);

    for (const source of ["1 ^ $p @a", "1 ^ 2 @a"]) {
        deepStrictEqual(labelsOf(parse(source)).map(node => node.label), ["a"], source);
    }
    deepStrictEqual(
        parse("1 ^\n2 tail").content.map(node => node instanceof ASTTextNode ? "text" : "function"),
        ["function", "text"],
    );
});

test("后缀语法糖包装带标签目标时保留标签，合并重复后缀时更新源码跨度", () => {
    for (const source of [
        "1@a / 2@b @tie(a,b)",
        "1@a . 2@b @tie(a,b)",
        "1@a /. 2@b @tie(a,b)",
        "1/ @a / 2@b @tie(a,b)",
    ]) {
        const first = compileValid(source).ast.content[0];
        const replaced = first.toString(source) + source.slice(first.sourceSpan.end);
        const after = compileValid(replaced);
        assert(after.lowering.attachments.some(item => "endPoints" in item),
            `replacing ${source} with ${replaced} must preserve the labeled tie endpoint`);
    }

    for (const source of ["1/ /", "1. .", "1@a / /", "@div(1)/", "@div(1)//", "@dot(1)."]) {
        const node = parse(source).content[0];
        deepStrictEqual(node.sourceSpan, { start: 0, end: source.length }, source);
    }
});

test("诊断保留结构化参数并支持自定义格式化", context => {
    const missing = expectCompileError("@meter(4)", "E_MISSING_REQUIRED_ARG");
    deepStrictEqual(missing.params, { fn: "meter", arg: "第 2 个参数（den）" });

    const mismatch = () => expectDiagnostics("@meter(4, 4) | 1 2 3 |", "W_METER_MISMATCH").diagnostics[0];
    deepStrictEqual(mismatch().params, { duration: "3", num: "4", den: "4" });
    deepStrictEqual(expectDiagnostics("$foo", "W_UNKNOWN_SYMBOL").diagnostics[0].params, { name: "foo" });

    const originalFormat = Diagnostic.format;
    const format: typeof Diagnostic.format = (code, message, params) =>
        code === "W_METER_MISMATCH" && params ? JSON.stringify(params) : originalFormat(code, message, params);
    context.mock.method(Diagnostic, "format", format);
    const custom = mismatch();
    deepStrictEqual(JSON.parse(custom.message), custom.params);
});

test("FoldNode.flatten 在左/右合并路径下保持成员顺序", () => {
    for (const foldSrc of ["@up(1, 2) ^ @up(3, 4)", "@up(@up(1, 2), @up(3, 4))"]) {
        const fold = parse(foldSrc).content[0] as UpNode;
        deepStrictEqual(fold.contents.map(c => foldSrc.slice(c.sourceSpan.start, c.sourceSpan.end)), ["1", "2", "3", "4"], foldSrc);
    }
});

