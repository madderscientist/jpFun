import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PAGE_CONFIG, compileScore } from "jpfun";
import {
    adjacentEditTarget,
    applyRelationCommand,
    applyScoreEditAction,
    applySourceEditsToText,
    createScoreEditIndex,
    editHitAt,
    editTargetAt,
    insertSlotAfter,
    mapSpanThroughEdits,
    stepOctave,
} from "@jpfun/editor-tools/edit";
import { createPreviewNavigationMap } from "@jpfun/editor-tools/navigation";

function editState(source) {
    const compiled = compileScore(source);
    return { source, compiled, index: createScoreEditIndex(source, compiled) };
}

// target 可以是 streamTargets 下标、index => target 或 null，action 也可由编辑状态生成。
function runEdit(source, target, action) {
    const state = editState(source);
    const { compiled, index } = state;
    const resolved = typeof target === "number" ? index.streamTargets[target]
        : typeof target === "function" ? target(index) : null;
    if (target !== null) assert.ok(resolved);
    const command = typeof action === "function" ? action(state) : action;
    const result = applyScoreEditAction(source, compiled, index, resolved, command);
    const ordered = [...result.edits].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
    for (let i = 1; i < ordered.length; i++) {
        assert.ok(ordered[i - 1].span.end <= ordered[i].span.start, `overlapping edits for ${source}`);
    }
    const nextSource = applySourceEditsToText(source, result.edits);
    const { compiled: nextCompiled, index: nextIndex } = editState(nextSource);
    return { nextSource, nextCompiled, nextIndex, result };
}

function assertEdits(cases) {
    for (const [source, target, action, expected] of cases) {
        const { nextSource, nextCompiled } = runEdit(source, target, action);
        assert.equal(nextSource, expected, source);
        assert.deepEqual(nextCompiled.diagnostics, [], source);
    }
}

const selectedText = ({ nextSource, result }) => nextSource.slice(result.nextSpan.start, result.nextSpan.end);
const remove = { type: "delete" };
const reflowBars = { type: "reflow-bars" };
const sharp = { type: "set-accidental", acc: "#" };
const octave = delta => ({ type: "adjust-octave", delta });
const toggle = symbol => ({ type: "toggle-symbol", symbol });
const grace = (side, pitch) => ({ type: "insert-grace", side, pitch });
const rhythm = (div, dot = 0) => ({ type: "set-rhythm", rhythm: { div, dot } });
const insertNote = (slot, pitch, div = 0) => ({ type: "insert-note", slot, pitch, rhythm: { div, dot: 0 } });
const appendNote = pitch => ({ index }) => insertNote(index.defaultInsertSlot, pitch);

function applyRelation(source, command) {
    return applySourceEditsToText(source, applyRelationCommand(source, command).edits);
}

test("melody insertion with rhythm preset and auto-barline on full measure", () => {
    let source = "H.signature: 1=C 4/4";
    let { compiled, index } = editState(source);
    let slot = index.defaultInsertSlot;
    const insert = (pitch, div) => {
        const res = applyScoreEditAction(source, compiled, index, null, insertNote(slot, pitch, div));
        source = applySourceEditsToText(source, res.edits);
        ({ compiled, index } = editState(source));
        slot = insertSlotAfter(source, compiled, index, res.nextSpan);
    };

    for (const pitch of ["1", "2", "3", "5"]) insert(pitch, 1);
    assert.equal(source.trim(), "H.signature: 1=C 4/4\n1/ 2/ 3/ 5/");
    assert.equal(slot.measureUsed.toNumber(), 2);
    assert.equal(slot.measureRemaining?.toNumber(), 2);

    for (const pitch of ["6", "-"]) insert(pitch, 0);
    assert.deepEqual(compiled.diagnostics, []);
    assert.equal(source.trim(), "H.signature: 1=C 4/4\n1/ 2/ 3/ 5/ 6 - |");
    assert.equal(slot.measureUsed.toNumber(), 0);
});

test("insertion slot meter progress only counts the preceding element's voice", () => {
    const source = "H.signature: 1=C 4/4\n@voices(@voice({1 2 3}, A), @voice({4}, B))";
    const { compiled, index } = editState(source);
    const [a3, b4] = index.streamTargets.slice(-2);
    assert.equal(insertSlotAfter(source, compiled, index, a3.span).measureUsed.toNumber(), 3);
    assert.equal(insertSlotAfter(source, compiled, index, b4.span).measureUsed.toNumber(), 1);
    assert.equal(index.defaultInsertSlot.measureUsed.toNumber(), 1);
});

test("insertion slot after a line break follows the next line onto the next page", () => {
    const source = "@page(height=230px) 1 @br() 2 @br() 3 @br() 4 @br() 5";
    const { compiled, index } = editState(source);
    const [four, five] = index.streamTargets.slice(-2);
    assert.ok(five.region.y > 230, "the last line should be laid out on the second page");
    const { region } = insertSlotAfter(source, compiled, index, four.span);
    assert.equal(region.y + region.h / 2, five.region.y + five.region.h / 2);

    const { index: trailingIndex } = editState("1 @br()");
    const first = trailingIndex.streamTargets[0];
    assert.equal(trailingIndex.defaultInsertSlot.region.x, DEFAULT_PAGE_CONFIG.marginLeft);
    assert.equal(trailingIndex.defaultInsertSlot.region.y, first.region.y + first.region.h + 18);
});

test("an explicit page moves both the insertion offset and its visible slot, even on an empty tail page", () => {
    const source = "1 @page() @page(left=70px,top=55px)";
    const { compiled, index } = editState(source);
    const page = compiled.layout.pages.at(-1);
    for (const slot of [index.defaultInsertSlot, insertSlotAfter(source, compiled, index, index.streamTargets[0].span)]) {
        assert.equal(slot.insertAt, source.length);
        assert.equal(slot.region.x, 70);
        assert.equal(slot.region.y, page.bounds.y + 55);
    }
    const { nextCompiled } = runEdit(source, null, appendNote("2"));
    assert.deepEqual(nextCompiled.layout.hosts.map(host => nextCompiled.layout.lineOf(host.node)), [0, 2]);
});

test("selecting existing note modifies pitch with advance, octave, accidental, rhythm, and shared div splitting", () => {
    const step1 = runEdit("1/ 2/ 3/", 0, { type: "set-pitch", pitch: "5" });
    assert.equal(step1.nextSource, "5/ 2/ 3/");
    assert.equal(step1.result.nextMode, "select");
    assert.equal(selectedText(step1), "2/");

    const stepLast = runEdit(step1.nextSource, 2, { type: "set-pitch", pitch: "9" });
    assert.equal(stepLast.nextSource, "5/ 2/ 9/");
    assert.equal(stepLast.nextIndex.streamTargets[2].pitch, "9");
    assert.equal(stepLast.result.nextMode, "insert");

    // 八度编辑上限与面板一致为 ±3，已超出的源码八度只允许向内收
    assert.deepEqual(runEdit("5'''", 0, octave(1)).result.edits, []);
    assert.deepEqual([stepOctave(3, 1), stepOctave(5, 1), stepOctave(5, -1), stepOctave(-4, -1)], [3, 5, 4, -4]);

    assertEdits([
        ["5/ 2/", 0, sharp, "#5/ 2/"],
        ["#5/ 2/", 0, sharp, "5/ 2/"],
        ["5/ 2/", 0, octave(1), "5'/ 2/"],
        ["5/ 2/", 0, octave(-2), "5,,/ 2/"],
        // 函数实参内含双引号 `{` 时，后续裸音符降八度仍正确加 `{...}` 保护逗号
        ['@div("{" 1)', 0, octave(-1), '@div("{" {1,})'],
        // 附点与减时线可以独立调整
        ["5/ 2/", 0, { type: "set-rhythm", rhythm: { dot: 1 } }, "5/. 2/"],
        ["5/. 2/", 0, { type: "set-rhythm", rhythm: { div: 0 } }, "5. 2/"],
        // 拆开共享减时块时保留内部结构和兄弟节点的时值
        ["{1 2}/", 0, rhythm(0), "1 2/"],
        ["{1 | 2}/", 0, rhythm(0), "1 | 2/"],
        ["{6>1 2}/", 1, rhythm(0), "6>1 2/"],
        ["@up(1,3) 2", 0, rhythm(1), "@up(1/,3) 2"],
        ["{{1 2}/ 3}/", 0, rhythm(0), "1 2// 3/"],
        // 保留音名末尾的 force 标记
        ["#1! 2", 0, octave(1), "#1'! 2"],
        ["@n(1!) 2", 0, sharp, "@n(#1!) 2"],
    ]);

    // 折叠结构的外层减时线只计算一次
    const foldedOuterDiv = runEdit("{1^$accent}/", 0, rhythm(2));
    assert.equal(foldedOuterDiv.nextSource, "1//^$accent");
    assert.equal(foldedOuterDiv.nextIndex.streamTargets[0].rhythm.div, 2);

    // 显式 @note 不重复叠加默认升号
    for (const [action, expected, acc] of [
        [{ type: "set-pitch", pitch: "3" }, '@set(note.acc=#) @note(3, acc="#")', "#"],
        [sharp, '@set(note.acc=#) @note(1, acc="")', ""],
    ]) {
        const res = runEdit("@set(note.acc=#) @note(1)", 0, action);
        assert.equal(res.nextSource, expected);
        assert.equal(res.nextIndex.streamTargets[0].acc, acc);
    }
});

test("toggling symbols and grace notes on a note", () => {
    let source = "1/ 2";
    for (const [symbol, expected, symbols] of [
        ["staccato", "1/^$staccato 2", ["staccato"]],
        ["accent", "1/^$staccato ^$accent 2", ["staccato", "accent"]],
        ["staccato", "1/^$accent 2", ["accent"]],
        ["p", "1/^$accent _$p 2", ["accent", "p"]],
        ["mf", "1/^$accent _$mf 2", ["accent", "mf"]],
        ["ppp", "1/^$accent _$ppp 2", ["accent", "ppp"]],
        ["fff", "1/^$accent _$fff 2", ["accent", "fff"]],
        ["fff", "1/^$accent 2", ["accent"]],
        ["accent", "1/ 2", []],
    ]) {
        const res = runEdit(source, 0, toggle(symbol));
        assert.equal(res.nextSource, expected);
        assert.deepEqual(res.nextIndex.streamTargets[0].symbols, symbols);
        source = res.nextSource;
    }

    assertEdits([
        // 力度互斥与 AST 折叠符号改写（下方默认 _$p、保留原方向、@symbol / @up 拆包、外层包装保护）
        ["1 _ $p ^ $f ^$accent 2", 0, toggle("mf"), "1 _ $mf ^$accent 2"],
        ["1^$pppp ^$f 2", 0, toggle("pppp"), "1 2"],
        ['1 _ @symbol(p, name="f", size=0.6em) 2', 0, toggle("mf"), '1 _ @symbol(p, name="mf", size=0.6em) 2'],
        ["@up(1, $p) 2", 0, toggle("mf"), "@up(1, $mf) 2"],
        ["@up(1, $p) 2", 0, toggle("p"), "1 2"],
        ["@up(1, 3)/. 2", 0, toggle("p"), "{@up(1, 3)_$p}/. 2"],
        ["{1^$accent}/ 2", 0, toggle("p"), "{1^$accent _$p}/ 2"],
        ["1^3 ^$p 2", 1, toggle("mf"), "1^3 ^$mf 2"],
        // 插入前倚音、后倚音与删除还原（支持和弦成员、折叠符号、标签与外层时值）
        ["1 2", 0, grace("pre", "6"), "6>1 2"],
        ["1^3^5 2", 1, grace("pre", "6"), "1^{6>3}^5 2"],
        ["6>1 2", 0, remove, "1 2"],
        ["6>1 2", 1, remove, "2"],
        ["6>1@a 2@b @tie(a,b)", 1, remove, "2"],
        ["1/. 2", 0, grace("post", "6"), "1/.<6 2"],
        ["1/^$accent 2", 0, grace("post", "6"), "{1/^$accent}<6 2"],
        ["1^3^5 2", 1, grace("post", "6"), "1^{3<6}^5 2"],
        ["1@a 2@b @tie(a, b)", 0, grace("post", "6"), "1@a <6 2@b @tie(a, b)"],
        ["{1^$accent}/@a 2@b @tie(a, b)", 0, rhythm(2), "{1//^$accent}@a 2@b @tie(a, b)"],
        ["{1^$p}<6 2", 0, rhythm(2), "{1//^$p}<6 2"],
        // 删除和弦成员、多关系共享端点与倚音分支成员
        ["1^3^5 2", 1, remove, "1^5 2"],
        ["1^3@a 2@b @tie(a,b)", 1, remove, "1 2"],
        ["1^3<{5 6} 2", 2, remove, "1^3<{6} 2"],
        ["1@a 2@b @tie(a,b) @gliss(a,b)", 0, remove, "2"],
        // 括号连音线内的音符编辑与删除保持原括号位置
        ["(1 2/)", 1, rhythm(2), "(1 2//)"],
        ["(1 2 3)", 1, remove, "(1 3)"],
        ["{1 2 (3}/ 4)", 2, rhythm(2), "1/ 2/ (3// 4)"],
    ]);
});

test("multi-note relation commands (@tie, @gliss, @tuplet) and orphan label cleanup on delete", () => {
    const source = "1/ 2/ 3/ 5/";
    const { streamTargets } = editState(source).index;
    const targets = [streamTargets[0], streamTargets[2]];
    const relation = kind => index => index.targets.find(t => t.kind === "relation" && t.relationKind === kind);

    const tiedSource = applyRelation(source, { kind: "tie", targets });
    assert.equal(tiedSource, "1/@t1 2/ 3/@t2 @tie(t1, t2) 5/");
    assert.deepEqual(compileScore(tiedSource).diagnostics, []);

    // 删除时清理孤立标签，选中紧邻的前驱音符
    const delTie = runEdit(tiedSource, relation("tie"), remove);
    assert.equal(delTie.nextSource, source);
    assert.equal(selectedText(delTie), "3/");
    for (const [src, target, expected, selected] of [
        ["H.signature: 1=C 4/4\n1 2 3", 4, "H.signature: 1=C 4/4\n1 2", "2"],
        ["1@a 2@b 3@c @tie(a, b) @gliss(b, c)", 1, "1 3", "1"],
    ]) {
        const edit = runEdit(src, target, remove);
        assert.equal(edit.nextSource.trim(), expected, src);
        assert.equal(selectedText(edit), selected, src);
    }
    assert.equal(runEdit("1\u30002\u30003", 1, remove).nextSource, "1\u30003");
    // 关系调用嵌在 @tuplet 内时，只删除该关系，外层连音保持不动
    assert.equal(runEdit("@tuplet({1@a 2@b @tie(a,b) 3 4}, 2) 5", 0, remove).nextSource, "@tuplet({2 3 4}, 2) 5");

    const tupletSource = applyRelation(source, { kind: "tuplet", targets, normal: 2 });
    assert.equal(tupletSource, "@tuplet({1/ 2/ 3/}, 2) 5/");
    assert.equal(runEdit(tupletSource, relation("tuplet"), remove).nextSource, source);
    assert.equal(runEdit("@tuplet({1/} {2/ 3/}, 2) 5/", relation("tuplet"), remove).nextSource, "{1/} {2/ 3/} 5/");
});

test("mid-score meter change, barline type change, and barline reflow", () => {
    const meterInsert = runEdit("H.signature: 1=C 4/4\n1 2 3 4 | 5 6 7 1' | 2 3 |", index => index.streamTargets.find(t => t.kind === "bar"), {
        type: "set-meter",
        numerator: 3,
        denominator: 4,
    });
    assert.equal(meterInsert.nextSource, "H.signature: 1=C 4/4\n1 2 3 4 | @meter(3, 4) 5 6 7 1' | 2 3 |");

    assertEdits([
        // 将变拍后的 4+2 拍重排成 3+3
        [meterInsert.nextSource, index => index.streamTargets.find(t => t.kind === "meter" && !t.inHeader), reflowBars,
            "H.signature: 1=C 4/4\n1 2 3 4 | @meter(3, 4) 5 6 7 | 1' 2 3 |"],
        ["@meter(2,4) @tuplet({1/ 2/ 3/}, 2) 4 |", 0, reflowBars, "@meter(2,4) @tuplet({1/ 2/ 3/}, 2) 4 |"],
        ["@tuplet({1/ 2/ 3/}, 2)", null, appendNote("4"), "@tuplet({1/ 2/ 3/}, 2) 4"],
        ["@meter(2,4) 1^3 2 |", 0, reflowBars, "@meter(2,4) 1^3 2 |"],
        ["{1 2}/", null, appendNote("3"), "{1 2}/ 3"],
        ["1 2 3 4 |", null, { type: "insert-line-break" }, "1 2 3 4 |\n\n"],
        ["1 2 3 4 |\n\n", null, appendNote("5"), "1 2 3 4 |\n\n5"],
        ["1 2\u3000\u30003", 1, { type: "insert-line-break" }, "1 2\n\n3"],
        // 原位改写时保留额外命名参数和引号
        ["@meter(3, 4, size=1em) 1", 0, { type: "set-meter", numerator: 6, denominator: 8 }, "@meter(6, 8, size=1em) 1"],
        ['@key("F#", size=1em) 1', 0, { type: "set-key", tonality: "G" }, '@key("G", size=1em) 1'],
        ["@tempo(120, size=1em) 1", 0, { type: "set-tempo", bpm: 96 }, "@tempo(96, size=1em) 1"],
        ["@bar(length=2em) 1", 0, { type: "set-bar", barType: 3 }, "@bar(length=2em, type=3) 1"],
    ]);

    assert.equal(runEdit("1 2@b @tie(b, b)", 1, remove).nextSource.trim(), "1");
});

test("barline reflow only rewrites the track of the first note after the meter", () => {
    for (const [source, expected] of [
        ["H.signature: 1=C 2/4\nN: 1 2 3 4 | 5 6 |\nN: 1 2 | 3 4 5 6 |", "H.signature: 1=C 2/4\nN: 1 2 | 3 4 | 5 6 |\nN: 1 2 | 3 4 5 6 |"],
        ["H.signature: 1=C 2/4\n1 2 @stack({3 4 | 5}, {1 | 2 3 4}) 6 |", "H.signature: 1=C 2/4\n1 2 | @stack({3 4 | 5}, {1 | 2 3 4}) 6 |"],
    ]) {
        const res = runEdit(source, index => index.streamTargets.find(t => t.kind === "meter"), reflowBars);
        assert.equal(res.nextSource, expected);
    }
});

test("barline reflow uses the nearest preceding meter of the selection or insert slot", () => {
    const source = "@meter(2,4) 1 2 3 4 @meter(3,4) 5 6 7 1 2 3";
    const first = "@meter(2,4) 1 2 | 3 4 | @meter(3,4) 5 6 7 1 2 3";
    const second = "@meter(2,4) 1 2 3 4 @meter(3,4) 5 6 7 | 1 2 3 |";
    const reflowAfter = n => ({ index, compiled }) => ({
        ...reflowBars,
        slot: insertSlotAfter(source, compiled, index, index.streamTargets[n].span),
    });
    for (const [target, action, expected] of [
        // 选中态：选 `5` 用 3/4，选 `4` 用 2/4
        [6, reflowBars, second],
        [4, reflowBars, first],
        // 插入态：以插入槽为锚点；`4` 之后仍属 2/4，`@meter(3,4)` 之后属 3/4；无槽时取谱尾默认槽
        [null, reflowAfter(4), first],
        [null, reflowAfter(5), second],
        [null, reflowBars, second],
    ]) assert.equal(runEdit(source, target, action).nextSource, expected);
});

test("rest target reports the measure count of @rest", () => {
    const source = "@meter(4,4) 1 2 3 4 | @rest(3) |";
    const rest = editState(source).index.streamTargets.find(t => t.kind === "rest");
    assert.equal(rest?.measures, 3);
});

test("span mapping absorbs the replacement text of partially overlapping edits", () => {
    const span = { start: 5, end: 10 };
    const edit = (start, end, text) => ({ span: { start, end }, text });
    for (const [edits, start, end] of [
        [[edit(3, 7, "")], 3, 6],
        [[edit(3, 7, "xy")], 3, 8],
        [[edit(8, 12, "")], 5, 8],
        [[edit(8, 12, "xyz")], 5, 11],
        [[edit(4, 11, "ab")], 4, 6],
        [[edit(0, 1, ""), edit(3, 7, ""), edit(9, 12, "q")], 2, 5],
    ]) assert.deepEqual(mapSpanThroughEdits(span, edits), { start, end }, JSON.stringify(edits));
});

test("preview hit detection resolves both existing targets and the insertion slot", () => {
    const source = "1 2 3";
    const { compiled, index } = editState(source);
    const navigation = createPreviewNavigationMap(compiled);
    const slot = index.defaultInsertSlot;
    const hitCenter = ({ region }, activeSlot) =>
        editHitAt(index, navigation, region.x + region.w / 2, region.y + region.h / 2, 4, activeSlot);
    const [note0, note1] = index.streamTargets;

    assert.equal(hitCenter(slot, slot)?.kind, "insert");

    // 当插入槽在音符 1 之后时，点击音符 2 仍优先命中音符 2，不被相邻插入槽拦截
    const hitNote1 = hitCenter(note1, insertSlotAfter(source, compiled, index, note0.span));
    assert.equal(hitNote1?.kind, "target");
    assert.equal(hitNote1.target.span.start, note1.span.start);

    const hitNote = hitCenter(note0, slot);
    assert.equal(hitNote?.kind, "target");
    assert.equal(hitNote.target.kind, "note");
    assert.equal(adjacentEditTarget(index, note0.span, 1)?.span.start, note1.span.start);
});

test("paren tie relations: indexing, direct deletion, and endpoint deletion cleanup", () => {
    const tieAt = pos => index => editTargetAt(index, pos);

    // 连续连音 (1 (2) 3) 通过各括号精确区分两条关系，空白不误中，且预览点击返回配对关系
    const { compiled, index } = editState("(1 (2) 3)");
    const navigation = createPreviewNavigationMap(compiled);
    for (const [open, close] of [[0, 5], [3, 8]]) {
        const tie = editTargetAt(index, open);
        assert.equal(tie?.kind, "relation");
        assert.equal(editTargetAt(index, close), tie);
        assert.equal(editTargetAt(index, tie.span), tie);
    }
    assert.equal(editTargetAt(index, 2), null);
    const first = editTargetAt(index, 0);
    const { x, y, w, h } = first.region;
    const hitArc = editHitAt(index, navigation, x + w / 2, y + h / 2, 4, index.defaultInsertSlot);
    assert.equal(hitArc?.kind, "target");
    assert.equal(hitArc.target, first);

    assertEdits([
        // 直接删除括号连音线：只移除成对括号，保留内部音符并保护词法空格
        ["(1 2)", tieAt(0), remove, "1 2"],
        ["( 1 2 )", tieAt(0), remove, "1 2"],
        ["1 ( 2 3 ) 4", tieAt(2), remove, "1 2 3 4"],
        ["1(2 3)4", tieAt(1), remove, "1 2 3 4"],
        ["(1 2)@tie()", tieAt(0), remove, "1 2 @tie()"],
        ["{(1 2)}/", tieAt(1), remove, "{1 2}/"],
        ["(1 (2) 3)", tieAt(0), remove, "1 (2 3)"],
        ["(1 (2) 3)", tieAt(3), remove, "(1 2) 3"],
        ["((1 2) 3)", tieAt(1), remove, "(1 2 3)"],
        ["((1 2) 3)", tieAt(0), remove, "(1 2) 3"],
        // 删除音符使 () 连音线剩余端点不足 2 个或交叠支点清空时自动清理对应括号
        ["(1 2)", 0, remove, "2"],
        ["(1 2)", 1, remove, "1"],
        ["(1 -)", 1, remove, "1"],
        ["(1 (2) 3)", 1, remove, "1 3"],
        ["(1 (2) 3)", 0, remove, "(2 3)"],
        ["(1 (2) 3)", 2, remove, "(1 2)"],
        ["(1 2 (3) 4 5)", 2, remove, "1 2 4 5"],
        ["(1 (2) (3) 4)", 1, remove, "1 (3 4)"],
        ["((1 2) 3)", 0, remove, "(2 3)"],
        // 和弦删成员、倚音删附枝保持外层 ()；删倚音宿主或删子域内仅剩一音的 () 自动清理
        ["(1 2^3)", 2, remove, "(1 2)"],
        ["(1<6 2)", 1, remove, "(1 2)"],
        ["(1<6 2)", 0, remove, "2"],
        ["1 < {(2 3)}", 1, remove, "1 < {3}"],
        // 多声部跨行按轨隔离：其他声部的音符不充当本声部 () 的存活端点
        ["N: (1 2)\nN: 3 4 5", 0, remove, "N: 2\nN: 3 4 5"],
        // 宏展开保护：删无关音符或剩余宏内仍有 >=2 端点时不误删 ()；仅剩 1 端点时才清理
        ["@set(m={1 2}) (@m()) 3", 2, remove, "@set(m={1 2}) (@m())"],
        ["@set(m={1 2}) (@m() 3)", 2, remove, "@set(m={1 2}) (@m())"],
        ["@set(m={1}) (@m() 2)", 1, remove, "@set(m={1}) @m()"],
        // $symbol 词法器吞到空白或 }，在 ) 前追加/卸载符号、删后继/关系、解包 @tuplet、重排小节线或拆嵌套节奏时始终补空格
        ["(1 2)", 1, toggle("tr"), "(1 2^$tr )"],
        ["@div((1 2))", 1, toggle("tr"), "@div((1 2^$tr ))"],
        ["(1 2^$tr ^{$p})", 1, toggle("p"), "(1 2^$tr )"],
        ["(1 2^$tr 3)", 2, remove, "(1 2^$tr )"],
        ["(1 2^$tr @tie())", tieAt(9), remove, "(1 2^$tr )"],
        ["(1 @tuplet({2 3 4^$tr}, 2))", tieAt(3), remove, "(1 2 3 4^$tr )"],
        ["(1 {2^$tr}/)", 1, rhythm(2), "(1 2//^$tr )"],
        ["({1 2^$tr}/)", 0, rhythm(2), "(1// 2/^$tr )"],
        ["{(1 {2 3^$tr}/) 4}/", 0, rhythm(2), "(1// 2// 3//^$tr ) 4/"],
        ["@meter(4,4) (1 2^$tr |) 3 4", 0, reflowBars, "@meter(4,4) (1 2^$tr ) 3 4 |"],
        // 调用实参顶层拆掉 () 且内部含低八度逗号时对整个实参补 {} 保护；无逗号直接删除
        ["@div((1, 2))", tieAt(5), remove, "@div({1, 2})"],
        ["@div((1, 2))", 1, remove, "@div({1,})"],
        ["@div((1 2))", tieAt(5), remove, "@div(1 2)"],
        ["@div((1 (2) 3,))", tieAt(8), remove, "@div({(1 2) 3,})"],
        ["@div((1 (2) 3,))", 1, remove, "@div({1 3,})"],
        // 含 $symbol 与显式关系的组合删除不产生重叠补丁
        ["(1 2@a 3@b ^$tr @tie(a,b)) 4", 2, remove, "(1 2) 4"],
        // 尾随插入槽与小节线重排自动跨过配对右括号 )（含跨行/注释/嵌套花括号/尾随标签与括号内关系调用），同时不越出 N: { ... }
        ["(1 2)", null, appendNote("3"), "(1 2) 3"],
        ["((1 2))", null, appendNote("3"), "((1 2)) 3"],
        ["(1 2\n)", null, appendNote("3"), "(1 2\n) 3"],
        ["(1 2 % comment\n)", null, appendNote("3"), "(1 2 % comment\n) 3"],
        ["(1 {2 3})", null, appendNote("4"), "(1 {2 3}) 4"],
        ["N: { 1 2 }", null, appendNote("3"), "N: { 1 2 3 }"],
        ["(1 2)@a (3 4)@b @tie(a,b)", null, appendNote("5"), "(1 2)@a (3 4)@b 5 @tie(a,b)"],
        ["(1@o1 2@o2 @ottava(o1, o2, 1))", null, appendNote("7"), "(1@o1 2@o2 @ottava(o1, o2, 1)) 7"],
        ["@meter(2,4) (1 2) 3 4", 0, reflowBars, "@meter(2,4) (1 2) | 3 4 |"],
        ["@meter(2,4) (1 2 3 4)", 0, reflowBars, "@meter(2,4) (1 2 | 3 4) |"],
    ]);

    // 选中括号弧线后直接插入音符，复用末端音符的安全插入锚点，不破坏外层标签/@tuplet/减时线
    const afterArc = open => ({ index, compiled, source }) => {
        const arc = editTargetAt(index, open);
        assert.equal(arc?.kind, "relation");
        const slot = insertSlotAfter(source, compiled, index, arc.span);
        return { ...insertNote(slot, "7"), autoBar: false };
    };
    assertEdits([
        ["(1 2)@a 3@b @tie(a,b)", null, afterArc(0), "(1 2)@a 7 3@b @tie(a,b)"],
        ["@tuplet({1 (2 3)}, 2) 4", null, afterArc(11), "@tuplet({1 (2 3)}, 2) 7 4"],
        ["{(1 2)}/ 3", null, afterArc(1), "{(1 2)}/ 7 3"],
    ]);

    // 重排小节线前方因 $symbol 补空格时，后方选中音符的 nextSpan 同步偏移不误中空格
    const guardedReflow = runEdit("@meter(4,4) (1 2^$tr |) 3 4", 4, reflowBars);
    assert.equal(guardedReflow.nextSource, "@meter(4,4) (1 2^$tr ) 3 4 |");
    const reflowedSelected = editTargetAt(guardedReflow.nextIndex, guardedReflow.result.nextSpan);
    assert.equal(reflowedSelected?.kind, "note");
    assert.equal(reflowedSelected?.pitch, "3");

    // 裸调用实参内对跨/含括号区间建 @tuplet，自动包入完整闭合 ) 或以 {} 保护外层实参，不静默改变后续音符时值
    const div = "@div(1 (2 3) 4)";
    const { streamTargets } = editState(div).index;
    const wrap = count => applyRelation(div, { kind: "tuplet", targets: streamTargets.slice(0, count), normal: 2 });
    const wrapped = wrap(3);
    assert.equal(wrapped, "@div(@tuplet({1 (2 3)}, 2) 4)");
    assert.deepEqual(compileScore(wrapped).diagnostics, []);
    assert.equal(wrap(2), "@div({@tuplet({1 (2}, 2) 3) 4})");

    // 为括号内末尾端点（含挂在 ) 后的标签）施加关系命令时，调用语句落在括号与标签之外
    for (const [relSrc, expected] of [
        ["(1 2)", "(1@o1 2@o2) @ottava(o1, o2, 1)"],
        ["(1 2)@a", "(1@o1 2)@a @ottava(o1, a, 1)"],
    ]) {
        const targets = editState(relSrc).index.streamTargets.slice(0, 2);
        const next = applyRelation(relSrc, { kind: "ottava", targets, shift: 1 });
        assert.equal(next, expected, relSrc);
        assert.deepEqual(compileScore(next).diagnostics, [], relSrc);
    }

    // reflow-lines 重定位关系选区时区分括号与显式 @tie() 且按同轨过滤，多声部断行后仍选中原连音线
    for (const [source, expected, barsPerLine] of [
        ["1 2 @tie() (3 4) | 5 6 |", "(3 4)", 1],
        ["N: 1 2 | 3 4 | (5 6) |\nN: (7 1) | 2 3 | 4 5 |", "(5 6)", 2],
    ]) {
        const { nextSource, nextIndex, result } = runEdit(source, tieAt(source.indexOf(expected)), { type: "reflow-lines", barsPerLine });
        const tie = editTargetAt(nextIndex, result.nextSpan);
        assert.equal(tie?.kind, "relation");
        assert.equal(nextSource.slice(tie.span.start, tie.span.end), expected);
    }
});
