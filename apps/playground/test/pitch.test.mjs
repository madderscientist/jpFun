import assert from "node:assert/strict";
import { test } from "node:test";
import { applySourceEdits } from "jpfun";
import { createScoreEditor } from "@jpfun/editor-tools/edit";
import { pitchChange } from "../pitch.ts";

test("升降八度包含选中的部分音名，升降半音只处理完整音符", () => {
    const source = "#1' 2 C4";
    const score = createScoreEditor(source);
    const selection = { ranges: [{ start: 1, end: 5 }] };
    assert.equal(applySourceEdits(source, pitchChange(score, "octave-up", selection).edits), "#1'' 2' C4");
    assert.equal(applySourceEdits(source, pitchChange(score, "semitone-up", selection).edits), "#1' #2 C4");
    assert.deepEqual(pitchChange(score, "semitone-up", { ranges: [] }).edits, []);
    assert.deepEqual(pitchChange(score, "octave-up", { items: [] }).edits, []);
});

test("同一音符的每次展开都参与八度限幅和归零", () => {
    const source = "@set(m={C4}) @1(C4) @m() @1(C1) @m()";
    const score = createScoreEditor(source);
    for (const operation of ["octave-up", "octave-reset"]) {
        assert.throws(() => pitchChange(score, operation), { code: "E_EDIT_CONFLICT", span: score.notes()[0].span });
    }
    const { edits } = pitchChange(score, "octave-down");
    assert.equal(applySourceEdits(source, edits), "@set(m={C3}) @1(C4) @m() @1(C1) @m()");
});
