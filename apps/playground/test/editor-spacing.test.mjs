import assert from "node:assert/strict";
import { test } from "node:test";
import { history, undo, redo } from "@codemirror/commands";
import { EditorSelection, EditorState, StateField } from "@codemirror/state";
import { compileScore } from "jpfun";
import { reflowLineBreaks } from "@jpfun/editor-tools/edit";
import { checkReflow } from "../../../packages/editor-tools/test/reflow-helpers.mjs";
import { PLAYGROUND_EXAMPLE } from "../example.ts";
import { insertFormattedNewline, jpFunLanguage, sourceField } from "../jpfun-language.ts";
import { sourceEditTransaction } from "../editor.ts";

test("source edits form one isolated undo step and map multiple selections", () => {
    const editor = editorFor("1 3", [1, 3]);
    editor.dispatch(editor.state.update({ changes: { from: 3, insert: " 7" }, userEvent: "input.type" }));
    const original = editor.state.doc.toString();
    const transaction = sourceEditTransaction(editor, original, [
        { span: { start: 0, end: 1 }, text: "C4" },
        { span: { start: 2, end: 3 }, text: "E4" },
        { span: { start: 4, end: 5 }, text: "B4" },
    ]);
    const { grammar, syntax } = transaction.state.field(sourceField);
    assert.equal(compileScore(grammar).callsByStart, syntax.callsByStart);
    assert.equal(editor.state.doc.toString(), original);
    editor.dispatch(transaction);
    assert.equal(editor.state.doc.toString(), "C4 E4 B4");
    assert.deepEqual(editor.state.selection.ranges.map(range => range.head), [2, 5]);
    editor.dispatch(editor.state.update({ changes: { from: 8, insert: " " }, userEvent: "input.type" }));
    assert.equal(undo(editor), true);
    assert.equal(editor.state.doc.toString(), "C4 E4 B4");
    assertUndoRedo(editor, original, "C4 E4 B4");
});

test("source edits refuse stale documents, composition and empty changes", () => {
    const editor = editorFor("1");
    const edits = [{ span: { start: 0, end: 1 }, text: "#1" }];
    assert.equal(sourceEditTransaction(editor, "2", edits), undefined);
    editor.composing = true;
    assert.equal(sourceEditTransaction(editor, "1", edits), undefined);
    editor.composing = false;
    assert.equal(sourceEditTransaction(editor, "1", []), undefined);
    assert.equal(editor.state.doc.toString(), "1");
    assert.equal(undo(editor), false);
});

function assertUndoRedo(editor, before, after) {
    assert.equal(undo(editor), true);
    assert.equal(editor.state.doc.toString(), before);
    assert.equal(redo(editor), true);
    assert.equal(editor.state.doc.toString(), after);
}

function editorFor(doc, positions = [doc.length], extensions = [history(), EditorState.allowMultipleSelections.of(true)]) {
    const editor = {
        state: EditorState.create({
            doc,
            selection: EditorSelection.create(positions.map(position => EditorSelection.cursor(position))),
            extensions: [jpFunLanguage, ...extensions],
        }),
        dispatch(transaction) { editor.state = transaction.state; },
    };
    return editor;
}

function assertEnter(source, expected = source + "\n", position = source.length) {
    const editor = editorFor(source, [position]);
    assert.equal(insertFormattedNewline(editor), true);
    assert.equal(editor.state.doc.toString(), expected, source);
    assert.equal(editor.state.selection.main.head, expected.length - (source.length - position), source);
    assert.equal(undo(editor), true);
    assert.equal(editor.state.doc.toString(), source);
}

test("Enter spaces score tokens and argument commas without splitting notes", () => {
    for (const [source, expected] of [
        ["6#3", "6 #3"],
        ["@up(1,3)", "@up(1, 3)"],
        ["@div(6#3,1)", "@div(6 #3, 1)"],
        ["@voice(1,,abc)", "@voice(1, , abc)"],
        ["@text(a,b)", "@text(a, b)"],
        ["1(2)3", "1 (2) 3"],
        ["1,,2", "1,, 2"],
        ["1/2", "1/ 2"],
        ["1^3", "1 ^ 3"],
        ["1/.2", "1/. 2"],
        ['@text("a,b",size=2em)', '@text("a,b", size=2em)'],
    ]) assertEnter(source, expected + "\n");
    for (const source of ["@tempo(120)", "@up(1,)", "(1 2)", "((1 2)/)", "6  #3", '"6#3"', "% 6#3", "@up(1,", ""]) {
        assertEnter(source);
    }
});

test("Enter preserves indentation and formats only the line just left", () => {
    assertEnter("  6#3\n12", "  6 #3\n  \n12", 5);
    assertEnter("6#312", "6 #3\n12", 3);
});

test("Enter preserves voice declarations, comments and connector strings", () => {
    for (const marker of ["V{}:", "V[]:", "V|:"]) {
        assertEnter(marker);
        assertEnter(`  ${marker}`, `  ${marker}\n  `);
        assertEnter(`  ${marker} % 6#3`, `  ${marker} % 6#3\n  `);
        assertEnter(`${marker}N:123`, `${marker} N: 1 2 3\n`);
    }
    assertEnter('@voices(@voice(1),@voice(2),connect="[1-2]{-}")', '@voices(@voice(1), @voice(2), connect="[1-2]{-}")\n');
    assertEnter('@vs(@voice(1),@voice(2),connect="")', '@vs(@voice(1), @voice(2), connect="")\n');
    assertEnter('@set(voices.connect="[-4] { 3 - }")');
    assertEnter('@set(vs.connect="[-]{-}")');
});

test("Enter handles multiple cursors in one transaction", () => {
    const editor = editorFor("6#3\n1,,2", [3, 8]);
    insertFormattedNewline(editor);
    assert.equal(editor.state.doc.toString(), "6 #3\n\n1,, 2\n");
    assert.equal(editor.state.selection.ranges.length, 2);
    assert.equal(undo(editor), true);
    assert.equal(editor.state.doc.toString(), "6#3\n1,,2");
});

test("Enter reuses the original transaction when no spacing is needed", () => {
    let updates = 0;
    const counter = StateField.define({
        create: () => 0,
        update: () => ++updates,
    });
    const editor = editorFor("6 #3", [4], [counter]);
    insertFormattedNewline(editor);
    assert.equal(editor.state.doc.toString(), "6 #3\n");
    assert.equal(editor.state.field(counter), 1);
    assert.equal(updates, 1);
});

test("line-break reflow on PLAYGROUND_EXAMPLE preserves playback and forms one undo step", () => {
    const editor = editorFor(PLAYGROUND_EXAMPLE);
    const original = editor.state.doc.toString();
    const before = compileScore(original);
    const edits = reflowLineBreaks(original, before);
    assert.ok(edits.length > 0);
    editor.dispatch(sourceEditTransaction(editor, original, edits));

    const reflowed = editor.state.doc.toString();
    const after = checkReflow(before, reflowed);
    assert.deepEqual(reflowLineBreaks(reflowed, after), []);
    assertUndoRedo(editor, original, reflowed);
});
