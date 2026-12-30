import assert from "node:assert/strict";
import { ErrorDiagnostic, compilePlayback, compileScore } from "jpfun";

// 换行会移动源码区间，重编译也会重建时钟对象。
function playbackSignature({ lowering }) {
    const { events, tempoMap } = compilePlayback(lowering);
    return {
        events: events.map(({ sourceSpans, ...event }) => event),
        tempos: tempoMap.map(({ clock, ...point }) => point),
    };
}

export function checkReflow(before, source) {
    const after = compileScore(source);
    assert.deepEqual(after.diagnostics.filter(d => d instanceof ErrorDiagnostic), [], source);
    assert.deepEqual(playbackSignature(after), playbackSignature(before), source);
    return after;
}
