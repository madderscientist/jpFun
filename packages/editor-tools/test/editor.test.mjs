import assert from "node:assert/strict";
import { test } from "node:test";
import { CompilationError, analyzeScoreSyntax, compileScore } from "jpfun";
import {
    applyRelationCommand, applySourceEditsToText, createScoreEditor, createScoreEditIndex,
    deleteScoreSelection, expandFunction, functionSite, setRhythm, shiftOctave, unwrappedContent,
} from "@jpfun/editor-tools/edit";

function rewrite(source, ...steps) {
    const score = createScoreEditor(source);
    const { edits } = score.edit(edit => steps.forEach(step => step(edit)));
    return applySourceEditsToText(source, edits);
}

function raise(score, notes = score.notes()) {
    return score.edit(edit => notes.forEach(note => shiftOctave(edit, note, 1)));
}

test("语法快照可直接改参，未写完的乐谱也能保留固定与变长标签", () => {
    const source = "@tempo( 92 ) 1@a 2@b @dyn(a,b,dv=1) @tie(a,b,height=1em) @n(";
    const { syntax } = analyzeScoreSyntax(source);
    const score = createScoreEditor(source, { syntax });
    const [tempo, dyn, tie] = score.calls();
    assert.equal(tempo, syntax.calls[0]);
    const { edits } = score.edit(edit => {
        edit.call(tempo).setArg("bpm", "84");
        edit.call(dyn).setArg("dv", "2");
        edit.call(tie).setArg("height", "2em");
    });
    assert.equal(applySourceEditsToText(source, edits), "@tempo( 84 ) 1@a 2@b @dyn(a,b,dv=2) @tie(a,b,height=2em) @n(");
    const [stale] = createScoreEditor(source).calls();
    assert.throws(() => score.edit(edit => edit.call(stale)), { code: "E_EDIT_SNAPSHOT" });
    assert.throws(() => score.ast, error => error instanceof CompilationError && error.cause.code === "E_UNTERMINATED_CALL");
});

test("独立复用语法和编译结果时，两处的调用共用同一份草稿", () => {
    const source = "@n(1)";
    const { syntax } = analyzeScoreSyntax(source);
    const compiled = compileScore(source);
    for (const options of [{ compiled }, { syntax }, { syntax, compiled }]) {
        const score = createScoreEditor(source, options);
        const { edits } = score.edit(edit => {
            const draft = edit.call(score.compiled.callsByStart.get(0));
            assert.equal(edit.call(score.calls()[0]), draft);
            draft.setArg("octave", "1");
        });
        assert.equal(score.structure.items[0].call, score.compiled.callsByStart.get(0));
        assert.equal(applySourceEditsToText(source, edits), "@n(1, octave=1)");
    }
});

test("解开组合时保护裸实参边界、整组时值和局部设置", () => {
    for (const [source, expected] of [
        ["@div(@box({(1 2) 3}) 4)", "{(1 2) 3}"],
        ["@box(1 2)/", "{1 2}"],
        ["@box({@set(note.octave=5) C}) C", "{@set(note.octave=5) C}"],
        ["@set(f=@set) @box({@f(note.octave=5) C}) C", "{@f(note.octave=5) C}"],
    ]) {
        const score = createScoreEditor(source);
        const box = score.structure.items.find(item => item.name === "box");
        assert.equal(unwrappedContent(score, box), expected);
    }
});

test("同版选区共用 AST，按完整音符或相交范围去重，改写后映射选区", () => {
    const source = "#1'/.@a @n(C4!, color=#abc) @note(5, octave=-2) 0 X 8 - 6";
    const score = createScoreEditor(source);
    const [first] = score.notes();
    assert.equal(score.structure.items[0].ast, first.ast);
    assert.equal(score.compiled.lowering, score.lowering);
    assert.equal(score.compiled.callsByStart, score.syntax.callsByStart);
    assert.equal(score.index.streamTargets[0].ast, first.ast);
    const ranges = [{ start: 1, end: source.indexOf("0 X") }, { start: 2, end: 5 }];
    assert.equal(score.select({ ranges, match: "contained" }).notes().length, 2);
    const picked = score.select({ ranges }).notes();
    assert.deepEqual(score.select({ targets: score.index.streamTargets.slice(0, 3) }).notes(), picked);
    assert.deepEqual(score.select({ ranges: [] }).notes(), []);
    assert.deepEqual(score.select({ ranges: [{ start: 1, end: 1 }] }).notes(), []);
    const change = raise(score, picked);
    const next = applySourceEditsToText(source, change.edits);
    assert.equal(next, "#1''/.@a @n(C5!, color=#abc) @note(5, octave=-1) 0 X 8 - 6");
    const { start, end } = change.mapSpan(ranges[0]);
    assert.equal(next.slice(start, end), next.slice(0, next.indexOf("0 X")));
    assert.equal(raise(score).edits.length, 4);
});

test("谱面沿正文取音，选中连音线或函数调用时保护端点和定义", () => {
    const score = createScoreEditor("@set(m=@fun({1 2})) @m() @div({3 4}) (5 6)");
    for (const name of ["tie", "m", "div"]) {
        const item = score.structure.items.find(i => i.name === name);
        const notes = score.select({ items: [item] }).notes();
        assert.deepEqual(notes.map(n => n.ast.name), name === "div" ? ["3", "4"] : []);
    }

    for (const body of ["@f(@m,{2})", "@f(@m,{2})^4", "4^@f(@m,{2})"]) {
        const alias = createScoreEditor(`@set(f=@up,m={1}) 3 ${body} @m()`);
        const item = alias.structure.items[1];
        assert.equal(alias.structure.items.length, 3);
        assert.equal(functionSite(alias, item), undefined);
        assert.equal(expandFunction(alias.source, alias.syntax, alias.ast.content[2]), body);
        assert.throws(() => deleteScoreSelection(score, [item]), { code: "E_EDIT_SNAPSHOT" });
        const { edits } = deleteScoreSelection(alias, [item]);
        assert.equal(applySourceEditsToText(alias.source, edits), "@set(f=@up,m={1}) 3 @m()");
    }
});

test("同一处源码的多次展开只写一次，保留各次读法", () => {
    const source = "@set(twice=@fun({@1(C4) @body() @1(D4) @body()}, body)) @twice({1})";
    const score = createScoreEditor(source);
    const midi = editor => editor.notes()[0].instances.map(t => t.resolvedMidi);
    assert.deepEqual(midi(score), [60, 62]);
    const { edits } = raise(score);
    assert.equal(edits.length, 1);
    const raised = createScoreEditor(applySourceEditsToText(source, edits));
    assert.deepEqual(midi(raised), [72, 74]);

    const variable = createScoreEditor("@set(m={C}) @m() @set(note.octave=5) @m()");
    const call = variable.calls().at(-1);
    const selection = variable.select({ ranges: [call.span] });
    assert.deepEqual(selection.calls(), [call]);
    assert.deepEqual(selection.notes(), []);
    assert.deepEqual(selection.targets(), []);
    const [note] = variable.notes();
    assert.equal(variable.select({ ranges: [note.span] }).notes()[0].instances.length, 2);
    assert.throws(() => raise(variable), { code: "E_EDIT_CONFLICT" });
    const colored = rewrite(variable.source, edit => edit.call(edit.score.notes()[0]).setArg("color", "#c33"));
    assert.deepEqual(midi(createScoreEditor(colored)), [60, 72]);
});

test("复用编译结果和索引只接受同一源码、同一编译轮次", () => {
    const source = "@set(note.color=#abc) 1@a 2@b @tie(a,b) % A";
    const compiled = compileScore(source);
    const index = createScoreEditIndex(source, compiled);
    const stale = { code: "E_EDIT_SNAPSHOT" };
    assert.throws(() => createScoreEditor(source, { index }), stale);
    assert.throws(() => createScoreEditor(source, { syntax: analyzeScoreSyntax("1").syntax }), stale);
    assert.throws(() => createScoreEditor(source, { compiled: compileScore(source), index }), stale);
    assert.throws(() => createScoreEditor(source.replace("1@a", "3@a"), { compiled, index }), stale);
    const score = createScoreEditor(source, { compiled, index });
    assert.equal(score.compiled, compiled);
    assert.equal(score.index, index);
    const second = createScoreEditIndex(source, compiled);
    assert.deepEqual(score.select({ targets: second.targets }).targets(), index.targets);
});

test("拒绝同位置的过期音符、叠层、调用和关系端点", () => {
    const score = createScoreEditor("@n(2)");
    const fold = createScoreEditor("1^3_5");
    const tie = createScoreEditor("(1 2)").structure.items.find(i => i.name === "tie");
    const [call] = createScoreEditor("@n(3)").calls();
    const stale = { code: "E_EDIT_SNAPSHOT" };
    const targets = [fold.notes()[0], ...fold.structure.items, fold.index.streamTargets[0], fold.ast.content[0]];
    for (const target of [...targets, call, tie, tie.target]) {
        assert.throws(() => score.edit(edit => edit.call(target)), stale);
    }
    const items = fold.structure.root.items;
    assert.throws(() => score.select({ items }), stale);
    assert.throws(() => deleteScoreSelection(score, items), stale);
});

test("八度调整可连续组合，保护低八度逗号与相邻的变音号", () => {
    const next = rewrite("1#'b2 @n(1') @up(1, 3) 5'''", edit => {
        const [first, , named, host, , high] = edit.score.notes();
        for (const note of [first, named, named, host]) shiftOctave(edit, note, -1);
        shiftOctave(edit, high, 1);
    });
    assert.equal(next, `1# b2 @n("1,") @up({1,}, 3) 5''''`);
});

test("同一调用共用草稿，合并改参和音高，拒绝重叠写入", () => {
    const source = '@set(q=2) @div({C3 @n("2,") 5}, n=@q)/';
    const score = createScoreEditor(source);
    const [, outer, inner] = score.calls();
    const { edits } = score.edit(edit => {
        const layer = score.structure.items.find(i => i.name === "div");
        assert.equal(edit.call(layer), edit.call(outer));
        edit.call(layer).setArg("autobeam", "false");
        for (const note of score.notes()) {
            if (!note.instances.every(t => t.resolvedMidi !== null && t.resolvedMidi < 60)) continue;
            shiftOctave(edit, note, 1);
            edit.call(note).setArg("color", "#c33");
        }
        assert.equal(edit.call(inner), edit.call(score.notes()[1]));
    });
    const next = applySourceEditsToText(source, edits);
    assert.equal(next, '@set(q=2) @div({@n("C", "", 4, color=#c33) @n("2", color=#c33) 5}, n=@q, autobeam=false)/');
    assert.deepEqual(compileScore(next).diagnostics, []);
    assert.throws(() => score.edit(edit => {
        edit.remove(outer.span);
        edit.call(inner).setArg("color", "#c33");
    }), { code: "E_EDIT_CONFLICT" });
    assert.throws(() => score.edit(edit => edit.insert(-1, "1")), { code: "E_EDIT_RANGE" });
    const duplicate = score.edit(edit => {
        edit.replace(inner.span, "3");
        edit.replace(inner.span, "3");
        edit.insert(source.length, " |");
    });
    assert.equal(duplicate.edits.length, 2);
});

test("移除外层实参与改写正文可组合，避免旧值复活或后续歌词移位", () => {
    for (const [source, key, expected] of [
        ["@div(1, autobeam=false)", "autobeam", "@div(1')"],
        ["@div(1, @unused(), n=, autobeam=false)", "n", "@div(1', autobeam=false)"],
        ["@up(1,3,gap=1em)", "gap", "@up(1',3)"],
        ["@voice({1 2}, Solo)", "name", "@voice({1' 2})"],
        ['@voice({1 2}, Solo, "do re")', "name", `@voice({1' 2}, , "do re")`],
    ]) {
        const next = rewrite(source, edit => {
            edit.call(edit.score.calls()[0]).setArg(key, undefined);
            shiftOctave(edit, edit.score.notes()[0], 1);
        });
        assert.equal(next, expected);
    }
});

test("插入文本保留在简写两端，裸补丁按原文写入", () => {
    const fold = rewrite("1^3", edit => {
        edit.call(edit.score.structure.root.items[0]).setArg("gap", "2em");
        edit.insert(0, "2 ");
        edit.insert(edit.score.source.length, " 5");
    });
    assert.equal(fold, "2 @up({1}, {3}, gap=2em) 5");
    const labels = createScoreEditor("1@a 2@b @tie(a,b)");
    const edits = [3, 14].map(at => ({ span: { start: at, end: at }, text: "z" }));
    assert.deepEqual(labels.edit(edit => edit.add(edits)).edits, edits);
});

test("多声部简写合并内部修改，保留声部归属和歌词", () => {
    const renamed = rewrite("N: 1 2\nL: do re\nN: 3 4", edit => {
        const voices = edit.score.structure.items.filter(i => i.name === "voice");
        voices.forEach((voice, i) => edit.call(voice).setArg("name", "V" + (i + 1)));
        for (const note of edit.score.notes()) shiftOctave(edit, note, 1);
    });
    const next = createScoreEditor(renamed);
    assert.equal(next.structure.root.items.length, 1);
    assert.deepEqual(next.ast.content[0].voices.map(v => v.name), ["V1", "V2"]);
    assert.equal(next.ast.content[0].voices[0].lyrics.length, 1);
    assert.deepEqual(next.notes().map(n => n.ast.octave), [1, 1, 1, 1]);
    const moved = rewrite("N: 1\nN: 1\nN: 1", edit => {
        const [group] = edit.score.structure.root.items;
        edit.call(group).removeLayer(0);
        edit.call(group.slots[1].items[0]).setArg("name", "lead");
    });
    assert.deepEqual(createScoreEditor(moved).ast.content[0].voices.map(v => v.name), ["lead", ""]);
});

test("歌词行名无法写成参数名时保留声部简写", () => {
    for (const name of ["Part A", '"bad)"', "a,b", "lyricGap"]) {
        const score = createScoreEditor(`N: 1\nL(${name}): hi\nN: 2`);
        const group = score.ast.content[0];
        assert.equal(expandFunction(score.source, score.syntax, group), score.source);
        assert.throws(() => score.edit(edit => edit.call(group.voices[1]).setArg("name", "B")), { code: "E_EDIT_CALL" });
    }
});

test("同一调用的参数、减时与附点合并一次，两种提交顺序等价", () => {
    const divide = edit => setRhythm(edit, edit.score.index.streamTargets, { div: 2 });
    const dot = edit => setRhythm(edit, edit.score.index.streamTargets, { dot: 1 });
    const reset = edit => setRhythm(edit, edit.score.index.streamTargets, { div: 0 });
    const manual = edit => edit.call(edit.score.calls()[0]).setArg("autobeam", "false");
    for (const source of ["@div(1)", "@div(1,)"]) {
        const expected = "@div(1., n=2, autobeam=false)";
        assert.equal(rewrite(source, divide, dot, manual), expected);
        assert.equal(rewrite(source, manual, dot, divide), expected);
        assert.equal(rewrite(source, reset, manual), "@div(1, n=0, autobeam=false)");
    }
});

test("时值与显式层数冲突，包含共享层、混写后缀、空值复位及省略", () => {
    for (const [source, div, value] of [
        ["@div(1)", 2, "3"],
        ["@div(1,)", 2, "3"],
        ["@div(1,n=2)/", 2, "5"],
        ["@div(1,n=2)/", 3, "5"],
        ["@div({1 2})", 2, "4"],
        ["@set(div.n=2) @div(1)", 2, ""],
        ["@set(div.n=2) @div(1,n=)", 1, undefined],
    ]) {
        assert.throws(() => rewrite(source, edit => {
            setRhythm(edit, [edit.score.index.streamTargets[0]], { div });
            edit.call(edit.score.calls().at(-1)).setArg("n", value);
        }), { code: "E_EDIT_CONFLICT" });
    }
});

test("音高与时值合并后重新检查音名和实参边界", () => {
    for (const [source, expected] of [["1#'/2", "1# 2"], ["@voice({1 2}/ 3)", "@voice({1, 2/} 3)"]]) {
        const next = rewrite(source, edit => {
            const { score } = edit;
            const selection = score.select({ ranges: [score.notes()[0].span] });
            shiftOctave(edit, selection.notes()[0], -1);
            setRhythm(edit, selection.targets(), { div: 0 });
        });
        assert.equal(next, expected);
    }
});

test("时值后缀先于同址标签和新正文，普通插入仍按调用顺序", () => {
    const tied = rewrite("1 2", edit => {
        const targets = edit.score.index.streamTargets;
        edit.add(applyRelationCommand(edit.score.source, { kind: "tie", targets }).edits);
        setRhythm(edit, targets, { dot: 1 });
    });
    assert.equal(tied, "1.@t1 2.@t2\n@tie(t1, t2)");
    const inserted = rewrite("1 2", edit => {
        edit.insert(1, " 5");
        setRhythm(edit, [edit.score.index.streamTargets[0]], { div: 2 });
        edit.insert(1, " 6");
    });
    assert.equal(inserted, "1// 5 6 2");
});

test("共享减时按 AST 归并，同一属性多次设置以最终值为准", () => {
    const next = rewrite("{1 2}/", edit => {
        const { source, compiled } = edit.score;
        const [first, second] = createScoreEditIndex(source, compiled).streamTargets;
        setRhythm(edit, [first, second], { div: 0 });
        setRhythm(edit, [first], { div: 2 });
        setRhythm(edit, [first], { div: 2 });
    });
    assert.equal(next, "1// 2");
    const score = createScoreEditor("@div({1 2}, n=1)");
    const [a, b] = score.index.streamTargets;
    const change = score.edit(edit => {
        setRhythm(edit, [b, a, b], { div: 2 });
        shiftOctave(edit, score.notes()[1], 1);
    });
    assert.equal(change.edits.length, 2);
    assert.equal(applySourceEditsToText(score.source, change.edits), "@div({1 2'}, n=2)");
});

test("局部调整减时保留额外参数、同组时值及倚音，拒绝拆开手动梁", () => {
    const divide = (source, div, index = 0) => rewrite(source, edit => {
        setRhythm(edit, [edit.score.index.streamTargets.at(index)], { div });
    });
    const next = divide("@div(1, 2, autobeam=false)/ 2/ @.(3, n=1).", 2);
    assert.equal(next, "@div(1, 2, autobeam=false) 2/ @.(3, n=1).");
    assert.equal(compileScore(next).layout.attachments.length, 0);
    assert.equal(divide("@div({1 2}, n=1)", 0), "@div({1 2/}, n=0)");
    assert.equal(divide("{@grace(5,{- 2}) 6}/", 2, -1), "@grace(5/,{- 2}) 6//");
    assert.throws(() => divide("@div({1 2}, n=1, autobeam=false) 3/", 0), { code: "E_EDIT_RHYTHM" });
});

test("批量时值可超出面板层数，溢出时报错", () => {
    const change = rhythm => rewrite("1", edit => setRhythm(edit, edit.score.index.streamTargets, rhythm));
    assert.equal(change({ div: 4, dot: 3 }), "1////...");
    assert.throws(() => change({ div: Number.MAX_SAFE_INTEGER }), RangeError);
});
