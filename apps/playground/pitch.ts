import { ErrorDiagnostic, lowerScore, transformNotes, type NoteTransform } from "jpfun";
import { editorFunctions, shiftOctave, stepOctave, type ScoreEditor, type ScoreSelectionInput } from "@jpfun/editor-tools/edit";

export type PitchOperation = NoteTransform | "octave-up" | "octave-down" | "octave-reset";

/** 工具栏与谱面步进共用一次编辑，八度界限按简谱上显示的点数计算 */
export function pitchChange(score: ScoreEditor, operation: PitchOperation, selection?: ScoreSelectionInput) {
    return score.edit(edit => {
        if (operation === "octave-up" || operation === "octave-down" || operation === "octave-reset") {
            const step = operation === "octave-up" ? 1 : -1;
            const offset = (octave: number) => operation === "octave-reset" ? -octave : stepOctave(octave, step) - octave;
            const selected = selection ? score.select(selection) : score;
            for (const note of selected.notes()) {
                const delta = offset(note.instances[0].octave);
                if (note.instances.some(t => offset(t.octave) !== delta)) {
                    throw new ErrorDiagnostic("E_EDIT_CONFLICT", "同一音符在不同位置需要不同的八度偏移", note.span);
                }
                shiftOctave(edit, note, delta);
            }
            return;
        }
        // 半音与音名转换沿用整音覆盖规则，源码选区可直接交给 transformNotes
        const ranges = selection && ("ranges" in selection
            ? selection.ranges
            : score.select(selection).notes().map(note => note.span));
        if (ranges && !ranges.some(r => r.start < r.end)) return;
        edit.add(transformNotes(score.source, score.lowering, operation, ranges,
            candidate => lowerScore(candidate, { functions: editorFunctions }).lowering));
    });
}
