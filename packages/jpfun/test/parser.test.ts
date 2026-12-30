import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { Diagnostic, ErrorDiagnostic } from "../src/diagnostic.js";
import { ASTLabelNode, ASTTextNode } from "../src/functions/ASTtypes.js";
import { DashNode } from "../src/functions/dash/index.js";
import { defaultFunctions } from "../src/functions/default.js";
import { TextNode } from "../src/functions/text/index.js";
import { TempoNode } from "../src/functions/tempo/index.js";
import { UpNode } from "../src/functions/up/index.js";
import { GrammarParser } from "../src/parser/grammar.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { analyzeScoreSyntax, compileScore, lowerScore, parseGrammar } from "../src/pipeline.js";
import {
    assert, astNodes, compileValid, expectCompileError,
    expectDiagnostic, expectDiagnostics, parse, parsedContext,
} from "./helpers.js";

test("数值溢出回退到默认值，分数运算溢出立即中止", () => {
    const div = expectDiagnostics("@div(1, 1e309)", "E_INVALID_RESULT");
    assert(div.lowering.duration.equals(1, 2));
    const result = expectDiagnostics(`@set(fontsize=${"9".repeat(309)}px) 1`, "E_INVALID_LENGTH");
    assert(result.layout.hosts.every(host => Number.isFinite(host.box.w) && Number.isFinite(host.box.x)), "fallback geometry must be finite");
    for (const source of ["@div(1, 1024)", "@dot(1, 1024)", "@dot(@dot(1, 800), 800)"]) {
        throws(() => compileScore(source), RangeError, "finite counts must not hang when fraction arithmetic overflows");
    }
});

test("反斜杠的奇偶决定是否续行，注释和换行保留原文偏移", () => {
    const { maskedSource, lineStarts, commentSpans } = parseGrammar("1\\ %a\r\n%b\r\n2\\\\\n3\r4").source;
    strictEqual(maskedSource, `1${" ".repeat(10)}2 \\\n3\r4`);
    deepStrictEqual(lineStarts, [0, 7, 11, 15, 17]);
    deepStrictEqual(commentSpans, [{ start: 3, end: 5 }, { start: 7, end: 9 }]);

    const source = "1 %x\r\n@div(1, nope)";
    const [error] = expectDiagnostics(source, "E_EXPR_SYNTAX").diagnostics;
    strictEqual(source.slice(error.span.start, error.span.end), "nope");
});

test("裸谱头和文字实参按各自的规则处理引号与分隔符", () => {
    const texts = (source: string) => astNodes(compileValid(source).ast).filter(n => n instanceof TextNode).map(n => n.text);
    deepStrictEqual(texts('@text({123) @text("rgb(10,20,30)")'), ["{123", "rgb(10,20,30)"]);
    deepStrictEqual(texts('H.title: A " %x\nH.author: B"'), ['A "', 'B"']);
    deepStrictEqual(texts('H.title: "50%"\n@text("50%")'), ['"50', '50%']);
    deepStrictEqual(texts("H.title: @name\nH.author: {@text(A)}"), ["@name", "{@text(A)}"]);
    deepStrictEqual(texts("H.title: A  \\ %x\r\n%y\r\n  B"), ["A  B"]);
    strictEqual(parseGrammar('"a\\" % b" 5" %x').source.maskedSource, '"a\\" % b" 5"   ');
    expectCompileError("@text(50%)", "E_UNTERMINATED_CALL");
});

test("readCall 只在顶层按逗号和赋值号划分实参", () => {
    const source = '@f(, "k=v", @g(x=1), {1,2}, true==false, K=1==1)';
    const { args } = syntaxOf(source).calls[0];
    deepStrictEqual(args.map(({ name, valueSpan }) => [name, source.slice(valueSpan.start, valueSpan.end)]), [
        [undefined, ""], [undefined, '"k=v"'], [undefined, "@g(x=1)"], [undefined, "{1,2}"],
        [undefined, "true==false"], ["k", "1==1"],
    ]);
    deepStrictEqual(syntaxOf("@f( )").calls[0].args, []);
});

test("readCall 判断比较符和嵌套调用时不越过 end", () => {
    deepStrictEqual(new GrammarParser("@f(a==1)").readCall(0, 5)!.info.args[0].nameSpan, { start: 3, end: 4 });
    const text = new GrammarParser("@text(@1(C4))", defaultFunctions);
    strictEqual(text.readCall(0, "@text(@".length)!.args[0].expr?.kind, "literal");
    strictEqual(text.readCall(0, "@text(@1".length)!.args[0].expr?.kind, "variable");
    strictEqual(text.readCall(0)!.args[0].expr?.kind, "call");
});

test("语法糖试读不登记掩码，确认消费后才记录注释", () => {
    const source = "~%a~ !%b";
    class Probe extends DashNode {
        static override deSugarAtom(g: GrammarParser, p: number) {
            if (p === 0) {
                g.skipSpaces(1);
                return { kind: "call", name: "dash", typed: true, args: new Map(), span: { start: 0, end: 4 } } as const;
            }
            if (g.source[p] === "!") g.skipSpaces(p + 1, g.limit, true);
            return null;
        }
    }
    const { maskedSource, commentSpans } = parseGrammar(source, { functions: [Probe] }).source;
    strictEqual(maskedSource, "~%a~ !  ");
    deepStrictEqual(commentSpans, [{ start: 6, end: 8 }]);
});

test("高亮和编译共享全部显式调用，分支内的错误只在选中时抛出", () => {
    const grammar = parseGrammar('@if(@show, {@note(1}, {@text("a")})');
    const { syntax, diagnostics } = analyzeScoreSyntax(grammar);
    deepStrictEqual(syntax.calls.map(c => c.name), ["if", "note", "text"]);
    deepStrictEqual(diagnostics.map(d => d.code), ["E_UNTERMINATED_CALL"]);
    const lowered = lowerScore(grammar, { variables: { show: false } });
    strictEqual(lowered.callsByStart, syntax.callsByStart);
    strictEqual(lowered.contextAt, syntax.contextAt);
    deepStrictEqual(lowered.diagnostics, []);
    expectDiagnostic(() => lowerScore(grammar, { variables: { show: true } }), "E_UNTERMINATED_CALL");
});

test("实参和乐谱块按光标位置嵌套，分隔符前后分别属于两侧", () => {
    const text = "@up({@box(1 2)}, )";
    const { contextAt } = parseGrammar(text).source;
    const inner = contextAt(text.indexOf(" "));
    assert(inner?.type === "content" && inner.call.name === "box");
    const block = inner.parent;
    assert(block?.type === "brace" && block.closed);
    strictEqual(contextAt(text.indexOf("}")), block);
    const comma = text.indexOf(",");
    strictEqual(contextAt(comma), block.parent);
    const last = contextAt(comma + 1);
    assert(last?.type === "content" && last.index === 1 && last.call.args.length === 1);
    strictEqual(contextAt(text.length), undefined);
    strictEqual(parseGrammar("@fun({1}, ").source.contextAt(10)?.type, "identifier");
});

test("裸实参让出分隔符，裸谱头和歌词读到逻辑行末", () => {
    const args = (source: string) => syntaxOf(source).calls[0].args
        .map(({ valueSpan }) => source.slice(valueSpan.start, valueSpan.end));
    deepStrictEqual(args('@up(1"a,b"2, @text(5"))'), ['1"a,b"2', '@text(5")']);
    deepStrictEqual(args("@box((1)2)"), ["(1"]);
    deepStrictEqual(args("@text(rgb(10,20,30))"), ["rgb(10", "20", "30"]);
    deepStrictEqual(args("@text({1,2)"), ["{1", "2"]);
    syntaxOf("@box({1123)", "W_UNMATCHED_BRACE", "E_UNTERMINATED_CALL");
    compileValid("@box({\nN: 1\nL: {one two}\n})");
    for (const line of ['H.title: A, B) "}"', "N: 1\nL: ,a)b", "N: 1\nL: {one two}", 'N: 1\nL: "one two"']) {
        deepStrictEqual(args(`@box(${line}\n)`), [line]);
        const { calls } = syntaxOf(`@box({${line}}) @text("OK")`, "W_UNMATCHED_BRACE", "E_UNTERMINATED_CALL");
        deepStrictEqual(calls.map(c => c.name), ["box"]);
    }
});

test("嵌套形参只捕获一次，保留最后一次绑定和父作用域", () => {
    const span = { start: 0, end: 1 };
    const parent = new ParserContext(parseGrammar("1")).enter(span, { x: 1, y: 2 });
    const child = parent.enter(span, { x: 3 });
    deepStrictEqual(child.params, ["x", "y"]);
    deepStrictEqual(child.quote(span, []).params, { x: 3, y: 2 });
    deepStrictEqual(parent.quote(span, []).params, { x: 1, y: 2 });
});

test("乐谱块由注册的糖定界，重复展开复用语法记录", () => {
    let hits = 0;
    class Escape extends DashNode {
        static override deSugarAtom(parser: GrammarParser, start: number) {
            if (start + 3 > parser.limit || !parser.source.startsWith("\\}%", start)) return super.deSugarAtom(parser, start);
            hits++;
            return { kind: "call", typed: true, name: "text", args: new Map([[0, "}%"]]), span: { start, end: start + 3 } } as const;
        }
    }
    const functions = defaultFunctions.map(fn => fn === DashNode ? Escape : fn);
    const grammar = parseGrammar("@set(m={\\}%}) @box(@m()) @m()", { functions });
    deepStrictEqual(analyzeScoreSyntax(grammar).diagnostics, []);
    const { ast, diagnostics } = lowerScore(grammar);
    deepStrictEqual(diagnostics, []);
    deepStrictEqual(astNodes(ast).filter(n => n instanceof TextNode).map(n => n.text), ["}%", "}%"]);
    strictEqual(hits, 1);
});

function syntaxOf(source: string, ...codes: string[]) {
    const { syntax, diagnostics } = analyzeScoreSyntax(source);
    deepStrictEqual(diagnostics.map(d => d.code), codes, source);
    let end = 0;
    for (const { span } of syntax.tokens) {
        assert(end <= span.start && span.start < span.end && span.end <= source.length, source);
        end = span.end;
    }
    const tokens = syntax.tokens.filter(t => t.kind !== "punctuation")
        .map(({ kind, span }) => [kind, source.slice(span.start, span.end)]);
    return { tokens, calls: syntax.calls };
}

test("未闭合的实参保留类型和调用信息", () => {
    const { calls, tokens } = syntaxOf("@page(width=800px, height= %x", "E_UNTERMINATED_CALL");
    strictEqual(calls[0].closeParenSpan, undefined);
    deepStrictEqual(tokens, [
        ["function", "@page"], ["property", "width"], ["length", "800px"], ["property", "height"], ["comment", "%x"],
    ]);
    for (const value of ['"12345', '"a, @foo(42) %']) {
        const quoted = syntaxOf("@text(" + value, "E_EXPR_INCOMPLETE", "E_UNTERMINATED_CALL");
        deepStrictEqual(quoted.tokens, [["function", "@text"], ["string", value]]);
        deepStrictEqual(quoted.calls.map(c => c.name), ["text"]);
    }
    for (const source of ["@set(x=(", "@set(x={"]) {
        syntaxOf(source, "E_EXPR_INCOMPLETE", "E_UNTERMINATED_CALL");
    }
    syntaxOf("@page(width=795px, he", "E_UNTERMINATED_CALL");
    syntaxOf("@page(width=795px, 1, he", "E_UNTERMINATED_CALL", "E_POSARG_AFTER_KWARG");
});

test("谱头区分裸文字和嵌套调用，跨行文字在注释处切开", () => {
    const { tokens, calls } = syntaxOf("H.title: jpFun % x\nH.title: @box(@text(甲 % 乙\n丙))");
    deepStrictEqual(calls.map(c => c.name), ["box", "text"]);
    deepStrictEqual(tokens, [
        ["operator", "H.title:"], ["string", "jpFun"], ["comment", "% x"],
        ["operator", "H.title:"], ["function", "@box"], ["function", "@text"],
        ["string", "甲 "], ["comment", "% 乙"], ["string", "\n丙"],
    ]);
});

test("声部和歌词前缀是完整的运算符，歌词中的标记保留原文", () => {
    const source = 'V{"Piano [I]"}:\nN(主): 1\nL(男): V{}: {for-@@}ev-er @\nV[]:\nV|:';
    deepStrictEqual(syntaxOf(source).tokens, [
        ["operator", 'V{"Piano [I]"}:'], ["operator", "N(主):"], ["atom", "1"],
        ["operator", "L(男):"], ["string", "V{}: {for-@@}ev-er @"], ["operator", "V[]:"], ["operator", "V|:"],
    ]);
});

test("按参数类型着色，区分变量、减号和标签", () => {
    const source = "@set(fontsize=30, count=2, note.color=#f00) @br(@gap-(-@d)) @up(1,2)@a @tie(a,b)";
    deepStrictEqual(syntaxOf(source).tokens, [
        ["function", "@set"], ["property", "fontsize"], ["length", "30"], ["property", "count"], ["number", "2"],
        ["property", "note.color"], ["string", "#f00"], ["function", "@br"], ["variable", "@gap"],
        ["operator", "-"], ["operator", "-"], ["variable", "@d"], ["function", "@up"], ["atom", "1"], ["atom", "2"],
        ["label", "@a"], ["function", "@tie"], ["label", "a"], ["label", "b"],
    ]);
});

test("源码索引按参数类型区分文字中的花括号和乐谱块", () => {
    const grammar = parseGrammar("@set(font={123}) @box({@text({123)}) @voice(1, 男={123})");
    const { rawSource } = grammar.source;
    const blocks = [...rawSource.matchAll(/{/g)].map(m => grammar.source.contextAt(m.index + 1)?.type);
    deepStrictEqual(blocks, ["string", "brace", "string", "string"]);
    deepStrictEqual(analyzeScoreSyntax(grammar).diagnostics, []);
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

test("可选内容解析失败时回滚内部标签，严格模式直接中止", () => {
    const source = "@head(center={1@x @tie()}) 2@b @tie(x,b)";
    expectDiagnostics(source, "E_NOT_ENOUGH_ARGS", "W_UNKNOWN_LABEL");
    expectCompileError(source, "E_NOT_ENOUGH_ARGS", { variables: { strict: true } });
});

test("标签只能绑定本层已有的目标，按名查找可以跨层", () => {
    for (const source of ["1 @box(@a)", "@up(1, @a)", "1 {@a 2}", "N: 1\nN: @a 3"]) {
        const parser = parsedContext(source);
        deepStrictEqual(parser.diagnostics.map(d => d.code), ["W_LABEL_WITHOUT_TARGET"], source);
        assert(parser.labelableNodes.every(node => !node?.label), source);
    }
    const { layout } = compileValid("1@a @box({2@b @tie(a,b)})");
    assert(layout.attachments.some(a => a.kind === "tie"));
});

test("标签名中间允许 @，开头不允许", () => {
    expectDiagnostics("1@@a 2@b @tie(@a, b)", "W_INVALID_LABEL_NAME", "W_UNKNOWN_LABEL");
    compileValid("1@a@b 2@c @tie(a@b, c)");
});

test("关系函数缺少任一标签就丢弃，严格模式报错", () => {
    const source = "1@a 2@b @tie(a, b, zz)";
    const { layout } = expectDiagnostics(source, "W_UNKNOWN_LABEL");
    deepStrictEqual(layout.attachments, []);
    expectCompileError(source, "E_UNKNOWN_LABEL", { variables: { strict: true } });

    const volta = "1 2 @volta(a, b, 1)";
    const { diagnostics } = expectDiagnostics(volta, "W_UNKNOWN_LABEL", "W_UNKNOWN_LABEL");
    deepStrictEqual(diagnostics.map(d => d.params?.label), ["a", "b"]);
    for (const d of diagnostics) strictEqual(volta.slice(d.span.start, d.span.end), d.params?.label);

    const transparent = expectDiagnostics("1 @tie(zz) @a 2@b @tie(a, b)", "W_UNKNOWN_LABEL");
    deepStrictEqual(transparent.layout.attachments.map(a => a.kind), ["tie"]);
    compileValid("1@a 2@b @dyn(zz, b, 24, from=a)");
});

test("必填 content 参数解析失败时抛出真正的内部错误而非缺参", () => {
    expectDiagnostic(() => parse("@set(strict=true) @box(1@a @tie(a,zz))"), "E_UNKNOWN_LABEL");
    expectDiagnostic(() => parse("@div(@box(1 2 @n(Q) 3))"), "E_WRONG_NOTE_NAME");
});

test("内容解析恢复时不重复记录内部错误", () => {
    const failure = new ErrorDiagnostic("E_TEST_ATOM", "atom", { start: 4, end: 5 });
    class Fail extends DashNode {
        static override deSugarAtom({ source }: GrammarParser, start: number) {
            if (source[start] === "!") throw failure;
            return null;
        }
    }
    const functions = defaultFunctions.map(fn => fn === DashNode ? Fail : fn);
    const grammar = parseGrammar("@up(!) 1", { functions });
    deepStrictEqual(analyzeScoreSyntax(grammar).diagnostics, [failure]);
    deepStrictEqual(lowerScore(grammar).diagnostics, [failure]);
});

test("小节线对标签透明，增时线独立承载标签", () => {
    const { labelableNodes } = parsedContext("1 |@a @box(-/.)@b");
    deepStrictEqual(labelableNodes.map(node => node?.label), ["a", "b"]);
    assert(labelableNodes[1] instanceof DashNode);
});

test("同名标签各自保留目标，外层后缀可以标记内层末音", () => {
    const source = "1@x @box({2 3})@x";
    const root = parse(source);
    const labels = root.content.filter(node => node instanceof ASTLabelNode);
    deepStrictEqual(labels.map(({ target: { sourceSpan } }) => source.slice(sourceSpan.start, sourceSpan.end)), ["1", "3"]);
    assert(labels.every(label => label.parent === root));
});

test("中缀折叠保留右侧标签和尾随文本", () => {
    const [fold, label, tail] = parse("1 ^\n2 @x tail").content;
    assert(fold instanceof UpNode && tail instanceof ASTTextNode);
    assert(label instanceof ASTLabelNode && label.target === fold.contents[1]);
});

test("重复后缀扩展源码跨度，重新序列化仍保留标签", () => {
    for (const first of ["1@a / /", "1@a . .", "1/ @a /", "1@a /."]) {
        const source = first + " 2@b @tie(a,b)";
        const node = parse(source).content[0];
        deepStrictEqual(node.sourceSpan, { start: 0, end: first.length }, source);
        const after = compileValid(node.toString(source) + source.slice(node.sourceSpan.end));
        assert(after.layout.attachments.some(a => a.kind === "tie"), source);
    }
});

test("同一条诊断保留结构化参数，分析与编译只格式化一次", context => {
    const original = Diagnostic.format;
    const localize: typeof original = (code, _, params) => original(code, "Unterminated @{fn}", params);
    const format = context.mock.method(Diagnostic, "format", localize);
    const grammar = parseGrammar("@note(");
    const [problem] = analyzeScoreSyntax(grammar).diagnostics;
    deepStrictEqual(problem.params, { fn: "note" });
    strictEqual(problem.message, "Unterminated @note");
    strictEqual(expectCompileError(() => lowerScore(grammar), "E_UNTERMINATED_CALL").cause, problem);
    strictEqual(format.mock.callCount(), 1);
});

test("FoldNode.flatten 在左/右合并路径下保持成员顺序", () => {
    for (const foldSrc of ["@up(1, 2) ^ @up(3, 4)", "@up(@up(1, 2), @up(3, 4))"]) {
        const fold = parse(foldSrc).content[0] as UpNode;
        deepStrictEqual(fold.contents.map(c => foldSrc.slice(c.sourceSpan.start, c.sourceSpan.end)), ["1", "2", "3", "4"], foldSrc);
    }
});

