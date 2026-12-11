import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import { compileScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { assert, commandsOfKind, nearly, playedNotes } from "./helpers.js";

test("tempo 忽略音符高度并与同轨文字对齐", () => {
    const commands = commandsOfKind(`@tempo(96) @text("96", size=1em)`, "text");
    const tempo = commands.find(command => command.text === "= 96");
    const text = commands.find(command => command.text === "96");
    assert(tempo && text && nearly(tempo.y, text.y),
        "tempo equals text and following plain text must share one baseline");
});

test("非正速度即使在严格模式下也只发警告，保留记号并沿用原速", () => {
    const res = compileScore("@set(strict=true) @tempo(96) 1 @tempo(0) 2 @tempo(-60) 3");
    deepStrictEqual(res.diagnostics.map(d => d.code), ["W_TEMPO_INVALID", "W_TEMPO_INVALID"]);
    deepStrictEqual(playedNotes(compilePlayback(res.lowering)).map(n => n.bpm), [96, 96, 96]);
});