import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeScoreSyntax, compileScore } from "jpfun";
import { completionsAt, labelJumpAt, labelSymbolAt, parameterCompletionEdit, parameterDocAt } from "@jpfun/editor-tools/language";

test("parameter help handles incomplete, named and nested calls", () => {
    for (const [source, position, parameter] of [
        ["@br(", 4, "gap"],
        ["@page(width=120px, height=200px)", 15, "width"],
        ["@page(width=120px, height=200px)", 28, "height"],
        ["@up(1, @br(2em))", 12, "gap"],
        ["@set(fontsize=20px)", 10, "18px"],
        ["@set(n.octave=5)", 14, "@note"],
        ["@head(left=", 11, "可选"],
    ]) {
        const { syntax } = analyzeScoreSyntax(source);
        const help = parameterDocAt(source, syntax, position);
        assert.ok(help?.doc.includes(parameter), source);
    }
    for (const source of ["1 2 3", "@unknown(1)", "@set()", "@set(note.)"]) {
        assert.equal(parameterDocAt(source, analyzeScoreSyntax(source).syntax, source.length - 1), null);
    }
});

test("label references bind to their own declaration, including repeated names", () => {
    const source = "% \uD834\uDD1E\n1@a 2@b @tie(a,b) 3@a 4@b @tie(a,b)";
    const { syntax } = analyzeScoreSyntax(source);
    for (const [declaration, reference] of [
        [source.indexOf("@a") + 1, source.indexOf("a,b")],
        [source.lastIndexOf("@a") + 1, source.lastIndexOf("a,b")],
    ]) {
        const expected = { name: "a", declaration: { start: declaration, end: declaration + 1 },
            references: [{ start: reference, end: reference + 1 }] };
        assert.deepEqual(labelSymbolAt(source, syntax, declaration - 1), expected);
        assert.deepEqual(labelSymbolAt(source, syntax, reference), expected);
    }
});

test("label jumps use AST targets or fall back to declarations without an AST", () => {
    const source = "1@a 2@b @tie(a,b)";
    const { syntax } = analyzeScoreSyntax(source);
    const position = source.indexOf("a,b");
    const fallback = labelJumpAt(source, syntax, position);
    assert.equal(source.slice(fallback.target.start, fallback.target.end), "@a");
    const jump = labelJumpAt(source, syntax, position, compileScore(source).ast);
    assert.equal(source.slice(jump.target.start, jump.target.end), "1");
    assert.deepEqual(jump.reference, fallback.reference);
    assert.equal(labelJumpAt(source, syntax, source.indexOf("@a")), null);
    const unresolved = "@tie(missing, other)";
    const analysis = analyzeScoreSyntax(unresolved).syntax;
    assert.equal(labelJumpAt(unresolved, analysis, 6), null);
    assert.equal(labelSymbolAt(unresolved, analysis, 6), null);
});

test("shared completion candidates preserve function, symbol, parameter and label rules", () => {
    const query = (source, pos = source.length) => completionsAt(source, analyzeScoreSyntax(source).syntax, pos);
    assert.ok(query("@br").candidates.some(item => item.kind === "function" && item.label === "@br"));
    assert.ok(query("$tr").candidates.some(item => item.kind === "symbol" && item.label === "$tr"));
    const parameters = query("@page(width=100px, he").candidates;
    assert.ok(parameters.some(item => item.kind === "parameter" && item.label === "height"));
    assert.ok(!parameters.some(item => item.label === "width"));
    const labels = query("1@a 2@b 3@@c @tie(").candidates.filter(item => item.kind === "label");
    assert.deepEqual(labels.map(item => item.label), ["a", "b"]);
    const voltaOpenLabels = query("1@a 2@b @volta(a, b, 1, open=").candidates.filter(item => item.kind === "label");
    assert.deepEqual(voltaOpenLabels.map(item => item.label), ["a", "b"]);
    const setStage1 = query("@set(tie.height=1em, tie.level=0, ").candidates.map(item => item.label);
    assert.ok(setStage1.includes("fontsize") && setStage1.includes("note") && !setStage1.includes("tie") && !setStage1.includes("n"));
    assert.deepEqual(query("@set(n.color=#f00, note.").candidates.map(item => item.label), ["name", "acc", "octave", "carry", "force"]);
    assert.deepEqual(query("@set(tie.").candidates.map(item => item.label), ["height", "level"]);
    for (const source of ["@up(1", "@page(width=100", "@unknown(", "@set(fontsize=20", "@set(unknown."]) {
        assert.equal(query(source), null, source);
    }
});

test("user variables, @fun parameters and custom function signatures appear in completions and parameter help", () => {
    const base = `@set(gap = 1em, motif = {1 2}, oct = @fun({ @set(note.octave = @note.octave + @d) @body() }, body, d=1))\n`;
    const query = (source, pos = source.length) => completionsAt(source, analyzeScoreSyntax(source).syntax, pos);

    // 乐谱语境 @ 补全：提供自定义函数和乐谱变量，不混入普通数据变量
    const inScore = query(`${base}@`).candidates;
    assert.ok(inScore.some(c => c.kind === "function" && c.label === "@oct"));
    assert.ok(inScore.some(c => c.kind === "function" && c.label === "@motif"));
    assert.ok(!inScore.some(c => c.label === "@gap"));

    // 表达式语境 @ 补全：提供自定义变量、系统变量与自定义函数，且无重名重复
    const inExpr = query(`${base}@br(@`).candidates;
    assert.ok(inExpr.some(c => c.kind === "variable" && c.label === "@gap"));
    assert.ok(inExpr.some(c => c.kind === "variable" && c.label === "@motif"));
    assert.ok(inExpr.some(c => c.kind === "variable" && c.label === "@fontsize"));
    assert.ok(inExpr.some(c => c.kind === "function" && c.label === "@oct"));
    assert.equal(inExpr.filter(c => c.label === "@motif").length, 1);

    // @fun 函数体内的参数表达式可补全当前形参
    const inBody = "@set(f = @fun({ @note(@) }, pitch, oct=4))";
    const bodyPos = inBody.indexOf("@)") + 1;
    const bodyCands = query(inBody, bodyPos).candidates;
    assert.ok(bodyCands.some(c => c.kind === "variable" && c.label === "@pitch" && c.detail === "形参"));

    // 表达式里的 @变量 不污染 label 参数补全
    assert.deepEqual(query(`${base}1@a @tie(`).candidates.filter(c => c.kind === "label").map(c => c.label), ["a"]);

    // 自定义函数调用的参数提示与命名参数补全
    const callSrc = `${base}@oct({C D E}, `;
    const help = parameterDocAt(callSrc, analyzeScoreSyntax(callSrc).syntax, callSrc.length);
    assert.ok(help?.doc.includes("d") && help?.doc.includes("1"));
    const paramCands = query(callSrc).candidates;
    assert.ok(paramCands.some(c => c.kind === "parameter" && c.label === "d"));

    // 作用域隔离、形参遮蔽、递归自身签名、- / 切词边界、静态签名校验以及注释/字符串抑制
    assert.ok(!query("@box({@set(local={1})}) @").candidates.some(c => c.label === "@local"));
    assert.ok(!query("@box(@set(local={1}) 1) @").candidates.some(c => c.label === "@local"));
    const shadowed = "@set(foo=@fun({1}, value), f=@fun({@foo()}, FOO))";
    assert.equal(parameterDocAt(shadowed, analyzeScoreSyntax(shadowed).syntax, shadowed.indexOf("@foo()") + 5), null);
    const recursive = "@set(fib=@fun(@fib(), k))";
    assert.ok(parameterDocAt(recursive, analyzeScoreSyntax(recursive).syntax, recursive.indexOf("@fib()") + 5)?.doc.includes("k"));
    const inDefault = "@set(fib=@fun(1, k=@fib()))";
    assert.equal(parameterDocAt(inDefault, analyzeScoreSyntax(inDefault).syntax, inDefault.indexOf("@fib()") + 5), null);
    for (const [exprSrc, expected] of [
        [`${base}@br(2em/@ga`, `${base}@br(2em/@gap`],
        [`${base}@br(@gap-@ga`, `${base}@br(@gap-@gap`],
    ]) {
        const res = query(exprSrc);
        assert.ok(res.candidates.some(c => c.kind === "variable" && c.label === "@gap"), exprSrc);
        assert.equal(exprSrc.slice(0, res.range.start) + "@gap" + exprSrc.slice(res.range.end), expected);
    }
    const nonFun = "@set(f=@fun({1}, x=1)+2) @f(";
    assert.equal(parameterDocAt(nonFun, analyzeScoreSyntax(nonFun).syntax, nonFun.length), null);
    const dupParam = '@set(f=@fun({1}, A, a=2, s="ok")) @f(';
    const dupCands = query(dupParam).candidates.filter(c => c.kind === "parameter").map(c => c.label);
    assert.deepEqual(dupCands, ["A", "s"]);
    assert.ok(parameterDocAt(`${dupParam}1, `, analyzeScoreSyntax(`${dupParam}1, `).syntax, dupParam.length + 3)?.doc.includes('`"ok"`'));
    assert.equal(query(`${base}% @ga`), null);
    const inStr = `${base}@text("Hello @ga")`;
    assert.equal(query(inStr, inStr.indexOf('")')), null);
    assert.ok(query(`${base}@text(@`).candidates.some(c => c.kind === "variable" && c.label === "@gap"));
});

test("parameter completion replaces the complete name but preserves its value", () => {
    for (const [source, pos, name, expected] of [
        ["@page(heig=100px)", 8, "height", "@page(height=100px)"],
        ["@page(he", 8, "height", "@page(height="],
        ["@set(fo=20px)", 7, "fontsize", "@set(fontsize=20px)"],
        ["@set(no", 7, "note", "@set(note."],
        ["@set(note.oc", 12, "octave", "@set(note.octave="],
        ["@set(note.oct=5)", 12, "octave", "@set(note.octave=5)"],
    ]) {
        const syntax = analyzeScoreSyntax(source).syntax;
        const edit = parameterCompletionEdit(syntax, completionsAt(source, syntax, pos).range, name);
        assert.equal(source.slice(0, edit.span.start) + edit.text + source.slice(edit.span.end), expected);
    }
});