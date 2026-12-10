import { MERGE_KEY_ANCHOR, DEFAULT_PAGE_CONFIG, chooseLineBreaks, compileScore } from "jpfun";
import {
    convertMidiJsonToJpFun,
    type MidiToJpFunOptions,
} from "./convert.js";
import type { MidiJson } from "./json.js";

export type * from "./json.js";
export type { MidiToJpFunOptions } from "./convert.js";

export function midiJsonToJpFun(input: MidiJson, options: MidiToJpFunOptions = {}) {
    return convertMidiJsonToJpFun(input, options, {
        compileScore,
        chooseLineBreaks,
        anchorKey: MERGE_KEY_ANCHOR,
        page: DEFAULT_PAGE_CONFIG,
    });
}