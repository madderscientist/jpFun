import { deepStrictEqual, ok } from "node:assert/strict";
import { compilePlayback, compileScore, performanceTimeToBpm, type PlaybackPlan } from "jpfun";

export function compileValid(source: string) {
    const result = compileScore(source);
    deepStrictEqual(result.diagnostics, [], source);
    return result;
}

export function playbackOf(source: string) {
    const plan = compilePlayback(compileScore(source).lowering);
    deepStrictEqual(plan.diagnostics, [], source);
    return plan;
}

export function playedNotes(score: string | PlaybackPlan) {
    const plan = typeof score === "string" ? playbackOf(score) : score;
    const ends = new Map(plan.events.filter(e => e.kind === "note-off").map(e => [e.noteId, e.at]));
    return plan.events.filter(e => e.kind === "note-on").map(note => {
        const end = ends.get(note.noteId);
        ok(end, `Missing NoteOff for ${note.noteId}`);
        const bpm = performanceTimeToBpm(plan.tempoMap, note.at.toNumber());
        return { ...note, start: note.at, end, duration: end.clone().sub(note.at), bpm };
    });
}

/** 断言每个 note-on 所在 Track 的当前 program 在 changeAt 前后分别为 before/after，返回 note-on 数量。 */
export function assertProgramsAt(source: string, changeAt: number, before: number, after: number) {
    const programs = new Map<number, number>();
    let count = 0;
    for (const event of playbackOf(source).events) {
        if (event.kind === "program-change") programs.set(event.track, event.program);
        if (event.kind === "note-on") {
            count++;
            deepStrictEqual(programs.get(event.track), event.at.compare(changeAt) < 0 ? before : after, source);
        }
    }
    return count;
}
