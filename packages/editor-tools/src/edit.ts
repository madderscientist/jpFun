export * from "./edit/types.js";
export * from "./edit/editor.js";
export type { ScoreChange, ScoreEdit } from "./edit/transaction.js";
export { shiftOctave } from "./edit/octave.js";
export * from "./edit/function-call.js";
export {
    fieldDefault, fieldInput, fieldType, formatFunctionCall, functionFields, setFieldInput, settingFields, type FunctionField,
} from "./edit/fields.js";
export { editorFunctions, EMPTY_CONTENT } from "./edit/empty-content.js";
export * from "./edit/structure.js";
export { appendFoldLayer, isFold } from "./edit/fold.js";
export {
    SYMBOL_TOKEN_END_RE, allocateLabels, applySourceEditsToText, deleteRangeCleanly,
    formatNoteWithRhythm, formatPitchToken, guardSymbolBoundaries, isInCallArg,
    isTopLevelLineBreakAllowed, mapSpanThroughEdits, trailingSpace, unionRects, wrapInsertionText,
} from "./edit/spans.js";
export * from "./edit/index-targets.js";
export { applyRelationCommand } from "./edit/relations.js";
export { applyScoreEditAction, deleteScoreSelection } from "./edit/transform.js";
export { setRhythm } from "./edit/rhythm.js";
export * from "./edit/reflow-lines.js";

