import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeScoreSyntax, compileScore, defaultFunctions } from "jpfun";
import { argumentAt, completionsAt, definitionsFor, labelJumpAt, labelSymbolAt, parameterCompletionEdit, parameterDocAt } from "@jpfun/editor-tools/language";

const query = (source, pos = source.length) => completionsAt(source, analyzeScoreSyntax(source).syntax, pos);
const helpAt = (source, pos = source.length) => parameterDocAt(source, analyzeScoreSyntax(source).syntax, pos);
const labels = ({ candidates }, kind) => candidates.filter(c => !kind || c.kind === kind).map(c => c.label);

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
        assert.ok(helpAt(source, position)?.doc.includes(parameter), source);
    }
    for (const source of ["1 2 3", "@unknown(1)", "@set()", "@set(note.)"]) {
        assert.equal(helpAt(source, source.length - 1), null, source);
    }
});

test("空实参沿用自定义读法，乐谱块内可查询外层参数", () => {
    const functions = [...defaultFunctions, { def: { name: "pick", args: [{ type: "raw" }] }, rawArgSyntax: () => "label" }];
    const source = "@up({1@a 2@b}, @pick(";
    const { syntax } = analyzeScoreSyntax(source, { functions });
    assert.equal(argumentAt(syntax, source.indexOf("1")).index, 0);
    assert.deepEqual(labels(completionsAt(source, syntax, source.length, definitionsFor(functions)), "label"), ["a", "b"]);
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
    assert.ok(labels(query("@br"), "function").includes("@br"));
    assert.ok(labels(query("$tr"), "symbol").includes("$tr"));
    const parameters = query("@page(Width=100px, he");
    assert.ok(labels(parameters, "parameter").includes("height"));
    assert.ok(!labels(parameters).includes("width"));
    for (const source of ["1@a 2@b 3@@c @tie(", "1@a 2@b @volta(a, b, 1, open="]) {
        assert.deepEqual(labels(query(source), "label"), ["a", "b"]);
    }
    const settings = labels(query("@set(tie.height=1em, tie.level=0, "));
    assert.ok(settings.includes("fontsize") && settings.includes("note") && !settings.includes("tie") && !settings.includes("n"));
    assert.deepEqual(labels(query("@set(n.color=#f00, note.")), ["name", "acc", "octave", "carry", "force"]);
    assert.deepEqual(labels(query("@set(tie.")), ["height", "level"]);
    assert.ok(labels(query("@set($."), "parameter").includes("size"));
    for (const source of ["@up(1", "@tempo(@x-", "@page(width=100", "@unknown(", "@set(fontsize=20", "@set(unknown."]) {
        assert.equal(query(source), null, source);
    }
});

test("user variables, @fun parameters and custom function signatures appear in completions and parameter help", () => {
    const base = `@set(gap = 1em, motif = {1 2}, oct = @fun({ @set(note.octave = @note.octave + @d) @body() }, body, d=1))\n`;

    const inScore = query(`${base}@`);
    const functions = labels(inScore, "function");
    assert.ok(functions.includes("@oct") && functions.includes("@motif"));
    assert.ok(!labels(inScore).includes("@gap"));

    const inExpr = query(`${base}@br(@`);
    assert.ok(!inExpr.validFor.test("@--g"));
    const variables = labels(inExpr, "variable");
    for (const name of ["@gap", "@motif", "@fontsize"]) assert.ok(variables.includes(name), name);
    assert.ok(labels(inExpr, "function").includes("@oct"));
    assert.equal(labels(inExpr).filter(name => name === "@motif").length, 1);

    // @fun 函数体内的参数表达式可补全当前形参
    const inBody = "@set(f = @fun({ @note(@) }, pitch, oct=4))";
    const bodyCands = query(inBody, inBody.indexOf("@)") + 1).candidates;
    assert.ok(bodyCands.some(c => c.kind === "variable" && c.label === "@pitch" && c.detail === "形参"));

    // 表达式里的 @变量 不污染 label 参数补全
    assert.deepEqual(labels(query(`${base}1@a @tie(`), "label"), ["a"]);

    // 自定义函数调用的参数提示与命名参数补全
    const callSrc = `${base}@oct({C D E}, `;
    const help = helpAt(callSrc);
    assert.ok(help?.doc.includes("d") && help.doc.includes("1"));
    assert.ok(labels(query(callSrc), "parameter").includes("d"));

    assert.ok(labels(query("{@set(local={1}) @"), "function").includes("@local"));
    assert.ok(!labels(query("@set(m={@")).includes("@fontsize"));
    for (const source of ["@box({@set(local={1})}) @", "@box(@set(local={1}) 1) @"]) {
        assert.ok(!labels(query(source)).includes("@local"), source);
    }
    const shadowed = "@set(foo=@fun({1}, value), f=@fun({@foo()}, FOO))";
    assert.equal(helpAt(shadowed, shadowed.indexOf("@foo()") + 5), null);
    const recursive = "@set(fib=@fun(@fib(), k))";
    assert.ok(helpAt(recursive, recursive.indexOf("@fib()") + 5)?.doc.includes("k"));
    const inDefault = "@set(fib=@fun(1, k=@fib()))";
    assert.equal(helpAt(inDefault, inDefault.indexOf("@fib()") + 5), null);
    for (const [prefix, name] of [["2em/@2", "@2x"], ["@2x-@-g", "@-gap"]]) {
        const expr = `@set(2x=1em, -gap=1em) @br(${prefix}`;
        const result = query(expr);
        assert.ok(labels(result, "variable").includes(name), expr);
        assert.deepEqual(result.range, { start: expr.lastIndexOf("@"), end: expr.length });
    }
    assert.equal(helpAt("@set(f=@fun({1}, x=1)+2) @f("), null);
    const dupParam = '@set(f=@fun({1}, A, a=2, s="ok")) @f(';
    assert.deepEqual(labels(query(dupParam), "parameter"), ["A", "s"]);
    assert.ok(helpAt(`${dupParam}1, `)?.doc.includes('`"ok"`'));
    assert.equal(query(`${base}% @ga`), null);
    const inStr = `${base}@text("Hello @ga")`;
    assert.equal(query(inStr, inStr.indexOf('")')), null);
    assert.ok(labels(query(`${base}@text(@`), "variable").includes("@gap"));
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
