import {
    convertMidiJsonToJpFun,
    type MidiLayoutCapability,
    type MidiToJpFunOptions,
} from "../midi/convert.js";
import type { MidiJson } from "../midi/json.js";

type CoreGlobal = Record<string, unknown> & {
    compileScore?: MidiLayoutCapability["compileScore"];
    chooseLineBreaks?: MidiLayoutCapability["chooseLineBreaks"];
    MERGE_KEY_ANCHOR?: number;
    DEFAULT_PAGE_CONFIG?: MidiLayoutCapability["page"];
};

const target = globalThis as typeof globalThis & { jpfun?: CoreGlobal };
const api = target.jpfun ??= {};

Object.assign(api, {
    midiJsonToJpFun(input: MidiJson, options: MidiToJpFunOptions = {}) {
        const layoutCapability = (options.barsPerLine ?? 0) <= 0
            ? {
                compileScore: api.compileScore!,
                chooseLineBreaks: api.chooseLineBreaks!,
                anchorKey: api.MERGE_KEY_ANCHOR!,
                page: api.DEFAULT_PAGE_CONFIG!,
            }
            : undefined;
        return convertMidiJsonToJpFun(input, options, layoutCapability);
    },
});