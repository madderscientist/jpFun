import { DEFAULT_PROGRAM, performanceTimeToBpm, performanceTimeToSeconds, type PlaybackPlan } from "jpfun";
import { loadMidiApi } from "./midi-api.js";
import { constrain } from "./platform.js";
import type { PlaybackTrackSettings } from "./tiny-synth.js";

const PPQ = 480;
const DEFAULT_TIME_SIGNATURE = [4, 4] as const;

function tickOf(qn: number) {
    return Math.round(qn * PPQ);
}

/** 在最终写入的整数 tick 之间取等耗时恒速。多个边界落在同一 tick 时只采样一次 */
function midiTempos(tempoMap: PlaybackPlan["tempoMap"], endTick: number) {
    const tempos: { ticks: number; bpm: number }[] = [];
    function addTempo(ticks: number, bpm: number) {
        const microseconds = Math.round(60_000_000 / bpm);
        if (!Number.isSafeInteger(microseconds) || microseconds < 1 || microseconds > 0xff_ff_ff) {
            throw new Error(`MIDI 无法表示速度 ${bpm} BPM`);
        }
        tempos.push({ ticks, bpm });
    }

    let ticks = 0;
    let seconds = 0;
    for (const [index, point] of tempoMap.entries()) {
        const start = ticks;
        const following = tempoMap[index + 1];
        const end = following ? tickOf(following.performance) : endTick;
        const length = end - start;
        if (length <= 0) continue;
        const count = point.clock ? Math.min(1024, Math.ceil(length * 16 / PPQ)) : 1;
        for (let i = 1; i <= count; i++) {
            const next = start + Math.round(length * i / count);
            const until = performanceTimeToSeconds(tempoMap, next / PPQ);
            const bpm = 60 * (next - ticks) / PPQ / (until - seconds);
            addTempo(ticks, bpm);
            ticks = next;
            seconds = until;
        }
    }
    if (!tempos.length) addTempo(0, performanceTimeToBpm(tempoMap, 0));
    return tempos;
}

function validatePlan(plan: PlaybackPlan) {
    let hasInitialTimeSignature = false;
    for (const event of plan.events) {
        if (event.kind === "time-signature") {
            if (tickOf(event.at.toNumber()) === 0) hasInitialTimeSignature = true;
            if (!Number.isSafeInteger(event.numerator)
                || event.numerator < 1 || event.numerator > 0xff) {
                throw new Error(`MIDI 拍号分子必须在 1..255，无法导出 ${event.numerator}/${event.denominator}`);
            }
            if (!Number.isSafeInteger(event.denominator)
                || event.denominator <= 0
                || !Number.isInteger(Math.log2(event.denominator))) {
                throw new Error(`MIDI 拍号分母必须是 2 的幂，无法导出 ${event.numerator}/${event.denominator}`);
            }
        } else if (event.kind === "program-change"
            && (!Number.isSafeInteger(event.program) || event.program < 0 || event.program > 127)) {
            throw new Error(`MIDI program 必须在 0..127，无法导出 ${event.program}`);
        }
    }
    return hasInitialTimeSignature;
}

export async function createMidiBlob(
    plan: PlaybackPlan,
    settings: readonly PlaybackTrackSettings[],
): Promise<Blob> {
    const hasInitialTimeSignature = validatePlan(plan);
    const duration = plan.performanceDuration.toNumber();
    const endTick = duration > 0 ? Math.max(1, tickOf(duration)) : 0;
    const tempos = midiTempos(plan.tempoMap, endTick);
    const { mtrk, midiEvent } = await loadMidiApi();

    const conductorEvents = tempos.map(({ ticks, bpm }) => midiEvent.tempo(ticks, bpm));
    if (!hasInitialTimeSignature) {
        conductorEvents.push(midiEvent.time_signature(0, ...DEFAULT_TIME_SIGNATURE));
    }
    const programTracks = new Set<number>();
    const tracks = new Array<InstanceType<typeof mtrk> | undefined>(plan.tracks.length);
    for (const event of plan.events) {
        if (event.kind === "program-change") programTracks.add(event.track);
        else if (event.kind === "note-on" && !event.percussion) {
            tracks[event.track] ??= new mtrk(`声部 ${event.track + 1}`);
        }
    }
    let percussionTrack: InstanceType<typeof mtrk> | undefined;

    for (let index = 0; index < plan.tracks.length; index++) {
        const track = tracks[index];
        if (!track) continue;
        const setting = settings[index] ?? { program: DEFAULT_PROGRAM, overrideProgram: false, volume: 100 };
        if (setting.overrideProgram || !programTracks.has(index)) {
            track.addEvent({
                ticks: 0,
                code: 0xc,
                value: [Math.round(constrain(setting.program, 0, 127))],
            });
        }
        track.addEvent({
            ticks: 0,
            code: 0xb,
            value: [7, Math.round(constrain(setting.volume, 0, 100) * 127 / 100)],
        });
    }

    const activeNotes = new Map<number, { ticks: number; percussion?: true }>();
    for (const event of plan.events) {
        let ticks = tickOf(event.at.toNumber());
        if (event.kind === "time-signature") {
            conductorEvents.push(midiEvent.time_signature(
                ticks,
                event.numerator,
                event.denominator,
            ));
        } else if (event.kind === "program-change") {
            if (!settings[event.track]?.overrideProgram) tracks[event.track]?.addEvent({
                ticks,
                code: 0xc,
                value: [event.program],
            });
        } else {
            // midi.js 在同一 tick 先关音。为每个音留一 tick，曲末的极短音向前借位
            let percussion: boolean | undefined;
            if (event.kind === "note-on") {
                ticks = Math.min(ticks, endTick - 1);
                percussion = event.percussion;
                activeNotes.set(event.noteId, { ticks, percussion });
            } else {
                const onset = activeNotes.get(event.noteId)!;
                activeNotes.delete(event.noteId);
                ticks = Math.max(ticks, onset.ticks + 1);
                percussion = onset.percussion;
            }
            let track = tracks[event.track];
            let velocity = event.kind === "note-on" ? Math.round(constrain(event.velocity, 0, 127)) : 0;
            if (percussion) {
                const volume = constrain(settings[event.track]?.volume ?? 100, 0, 100) / 100;
                if (volume === 0) continue;
                if (!percussionTrack) {
                    percussionTrack = new mtrk("打击乐");
                    percussionTrack.addEvent({ ticks: 0, code: 0xb, value: [7, 127] });
                }
                track = percussionTrack;
                if (event.kind === "note-on") velocity = constrain(Math.round(event.velocity * volume), 1, 127);
            }
            track!.addEvent({
                ticks,
                code: 0x9,
                value: [Math.round(constrain(event.midi, 0, 127)), velocity],
            });
        }
    }
    conductorEvents.push(new midiEvent({
        ticks: endTick,
        code: 0xff01,
        value: [],
    }));

    conductorEvents.sort((left, right) => left.ticks - right.ticks);
    const trackData = [new mtrk("", conductorEvents).export(0)];
    for (const [index, track] of tracks.entries()) {
        const slot = index % 15;
        const channelId = Math.floor(index / 15) * 16 + slot + (slot >= 9 ? 1 : 0);
        if (track) trackData.push(track.export(channelId));
    }
    if (percussionTrack) trackData.push(percussionTrack.export(9));
    const header = [
        77, 84, 104, 100, 0, 0, 0, 6, 0, 1,
        ...mtrk.number_hex(trackData.length, 2),
        ...mtrk.number_hex(PPQ, 2),
    ];
    const bytes = new Uint8Array(header.length + trackData.reduce((sum, track) => sum + track.length, 0));
    bytes.set(header);
    let offset = header.length;
    for (const track of trackData) {
        bytes.set(track, offset);
        offset += track.length;
    }
    return new Blob([bytes.buffer], { type: "audio/midi" });
}
