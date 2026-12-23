import assert from "node:assert/strict";
import { test } from "node:test";
import { compileScore, compilePlayback, lowerScore, performanceTimeToSeconds } from "../../../packages/jpfun/src/index.ts";
import { loadTinySynth, TinySynthPlayer } from "../tiny-synth.ts";
import { createMidiBlob } from "../midi-export.ts";
import { createPlaybackController } from "../playback.ts";

class MidiEventStub {
    constructor(event) { Object.assign(this, event); }
    static tempo(ticks, bpm) {
        const microseconds = Math.round(60_000_000 / bpm);
        return { ticks, code: 0xff51, value: MidiTrackStub.number_hex(microseconds, 3) };
    }
    static time_signature(ticks, numerator, denominator) {
        return { ticks, code: 0xff58, value: [numerator, denominator] };
    }
}

class MidiTrackStub {
    static exported = [];
    static number_hex(value, length) {
        return Array.from({ length }, (_, index) => (value >>> ((length - index - 1) * 8)) & 255);
    }
    constructor(name, events = []) {
        this.name = name;
        this.events = [...events];
    }
    addEvent(event) { this.events.push(event); }
    export(channelId) {
        MidiTrackStub.exported.push({ channelId, name: this.name, events: this.events });
        return [77, 84, 114, 107, 0, 0, 0, 4, 0, 255, 47, 0];
    }
}

globalThis.mtrk = MidiTrackStub;
globalThis.midiEvent = MidiEventStub;
globalThis.midi = class {};

class AudioContextStub {
    currentTime = 0;
    async resume() {}
}

class TinySynthStub {
    static instrument = Array.from({ length: 128 }, (_, index) => `Instrument ${index}`);
    static wave = Array.from({ length: 128 }, () => []);
    static instances = [];
    channel = [];
    calls = [];
    stops = 0;

    constructor(context) {
        this.audioContext = context;
        TinySynthStub.instances.push(this);
    }

    addChannel(at, instrument, gain = 1) {
        const channel = { instrument, out: { gain: { value: gain } } };
        this.channel.splice(at, 0, channel);
        return channel;
    }

    play(options) {
        this.calls.push({ ...options, instrument: this.channel[options.id].instrument });
    }

    stopAll() { this.stops++; }
}

globalThis.TinySynth = TinySynthStub;
globalThis.window = {
    AudioContext: AudioContextStub,
    setInterval: () => 1,
    clearInterval() {},
    setTimeout,
};
globalThis.document = {
    createElement: () => new EventTarget(),
    head: { append: script => queueMicrotask(() => script.dispatchEvent(new Event("load"))) },
};

function planOf(source) {
    return compilePlayback(lowerScore(source).lowering);
}

function settingsFor(plan) {
    return plan.tracks.map(() => ({ program: 0, overrideProgram: false, volume: 100, muted: false, solo: false }));
}

function playerFor(context, plan, settings = settingsFor(plan)) {
    const player = new TinySynthPlayer({ onStateChange() {}, onError: error => { throw error; } });
    context.after(() => player.destroy());
    player.setPlan(plan, settings);
    return player;
}

test("percussion timbre registration is idempotent and hidden from the program menu", async () => {
    const instruments = await loadTinySynth();
    const wave = TinySynthStub.wave[128];
    await loadTinySynth();
    assert.equal(instruments.length, 128);
    assert.equal(TinySynthStub.instrument.length, 129);
    assert.equal(TinySynthStub.wave[128], wave);
    assert.equal(wave[0].t, 0);
    assert.equal(wave[0].s, 0);
    assert.ok(wave[0].d < 0.01);
});

class ElementStub extends EventTarget {
    dataset = {};
    attributes = {};
    value = "";
    textContent = "";
    append() {}
    replaceChildren() {}
    setAttribute(name, value) { this.attributes[name] = value; }
    matches() { return false; }
    click() { this.dispatchEvent(new Event("click")); }
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function controllerFor(context) {
    const documentBefore = globalThis.document;
    const elements = new Map();
    const created = [];
    globalThis.document = {
        ...documentBefore,
        querySelector(selector) {
            if (!elements.has(selector)) elements.set(selector, new ElementStub());
            return elements.get(selector);
        },
        createElement() {
            const element = new ElementStub();
            created.push(element);
            return element;
        },
    };
    window.cancelAnimationFrame = () => {};
    window.requestAnimationFrame = () => 1;
    const controller = createPlaybackController({
        requestPlan: () => false, showDiagnostics() {}, getFileName: () => "score.jpfun", onScorePosition() {},
    });
    context.after(() => { controller.destroy(); globalThis.document = documentBefore; });
    const control = label => created.findLast(element => element.attributes["aria-label"] === label);
    return { controller, elements, control };
}

test("playback recovers after an initial compile failure and preserves a paused plan", async context => {
    const { controller, elements } = controllerFor(context);
    const toggle = document.querySelector("#playbackToggle");
    controller.setActive(true);
    await tick();
    controller.setPlan(planOf("1 2 3 4"));
    await tick();
    assert.equal(toggle.disabled, false);
    toggle.dispatchEvent(new Event("click"));
    await tick();
    const synth = TinySynthStub.instances.at(-1);
    const starts = synth.calls.length;
    controller.pause();
    assert.equal(controller.hasPlan, true);
    assert.equal(elements.get("#playbackTotalTime").textContent, "00:02");
    toggle.dispatchEvent(new Event("click"));
    await tick();
    assert.ok(synth.calls.length > starts);
});

test("mixer settings survive re-planning, even after a voice is briefly removed", async context => {
    const { controller, control } = controllerFor(context);
    controller.setActive(true);
    await tick();
    controller.setPlan(planOf("@stack({1}, {2})"));
    await tick();
    control("声部 2 乐器").value = "41";
    control("声部 2 乐器").dispatchEvent(new Event("change"));
    controller.setPlan(planOf("1"));
    controller.setPlan(planOf("@stack({1}, {2})"));
    assert.equal(control("声部 2 乐器").value, "41");
});

test("pause cancels audio startup without discarding the plan", async context => {
    const player = playerFor(context, planOf("1 2"));
    const pending = player.play();
    player.pause();
    await pending;
    assert.equal(player.isPlaying, false);
    assert.equal(player.duration, 1);
    await player.play();
    assert.equal(player.isPlaying, true);
});

test("mixed notes reuse one channel while percussion ignores program and transpose", async context => {
    const plan = planOf("@program(24) 1 9 - 2");
    const settings = settingsFor(plan);
    const player = playerFor(context, plan, settings);
    await player.setRate(4);
    await player.setTranspose(12);
    await player.play();
    const synth = TinySynthStub.instances.at(-1);
    assert.deepEqual(synth.calls.map(call => call.instrument), [24, 128, 24]);
    assert.deepEqual(synth.calls.map(call => call.id), [0, 0, 0]);
    assert.equal(synth.calls[0].f, 440 * 2 ** ((72 - 69) / 12));
    assert.equal(synth.calls[1].f, 440 * 2 ** ((37 - 69) / 12));
    assert.equal(synth.calls[1].last, 0.025);
    settings[0].program = 11;
    settings[0].overrideProgram = true;
    await player.updateTrackSettings(settings, true);
    assert.deepEqual(synth.calls.slice(-3).map(call => call.instrument), [11, 128, 11]);
});

test("percussion keeps independent source-track mixer gains", async context => {
    const plan = planOf("@stack({9 -}, {9 -})");
    const settings = settingsFor(plan);
    const player = playerFor(context, plan, settings);
    await player.play();
    const synth = TinySynthStub.instances.at(-1);
    assert.deepEqual(synth.calls.map(call => call.id), [0, 1]);
    settings[0].muted = true;
    settings[1].volume = 40;
    await player.updateTrackSettings(settings, false);
    assert.deepEqual(synth.channel.map(channel => channel.out.gain.value), [0, 0.4]);
    settings[0].muted = false;
    settings[0].solo = true;
    await player.updateTrackSettings(settings, false);
    assert.deepEqual(synth.channel.map(channel => channel.out.gain.value), [1, 0]);
});

test("seeking or resuming inside a percussion sustain does not retrigger the attack", async context => {
    const player = playerFor(context, planOf("9 - - 1"));
    await player.setRate(4);
    player.seek(0.75);
    await player.play();
    const synth = TinySynthStub.instances.at(-1);
    assert.deepEqual(synth.calls.map(call => call.instrument), [0]);
    player.pause();
    await player.play();
    assert.deepEqual(synth.calls.map(call => call.instrument), [0, 0]);
    player.seek(0);
    assert.deepEqual(synth.calls.slice(-2).map(call => call.instrument), [128, 0]);
});

async function exportedTracks(plan, settings = settingsFor(plan)) {
    MidiTrackStub.exported.length = 0;
    const blob = await createMidiBlob(plan, settings);
    assert.equal(blob.type, "audio/midi");
    return [...MidiTrackStub.exported];
}

test("MIDI samples tempo at integer ticks, retaining meter changes and trailing rests", async () => {
    const plan = planOf('@tuplet({1 2@a 3 4 5 6 7},4) @meter(3,4) 0 0@b 0 @tempoCurve(a,b,"",-60)');
    const [conductor, notes] = await exportedTracks(plan);
    assert.ok([...conductor.events, ...notes.events].every(event => Number.isInteger(event.ticks)));
    assert.ok(conductor.events.every((event, i) => i === 0 || event.ticks >= conductor.events[i - 1].ticks));
    const signatures = conductor.events.filter(event => event.code === 0xff58);
    assert.deepEqual(signatures.map(event => [event.ticks, event.value]), [[0, [4, 4]], [4 * 480, [3, 4]]]);
    const tail = conductor.events.find(event => event.code === 0xff01);
    assert.equal(tail.ticks, 7 * 480);
    const tempos = conductor.events.filter(event => event.code === 0xff51);
    assert.equal(tempos.length, 73); // 71 个变速步，首尾各一段恒速
    assert.equal(tempos[0].ticks, 0);
    assert.equal(tempos[1].ticks, Math.round(4 / 7 * 480));
    assert.equal(tempos.at(-1).ticks, 5 * 480);
    let seconds = 0;
    for (const [i, event] of tempos.entries()) {
        const end = tempos[i + 1]?.ticks ?? tail.ticks;
        assert.ok(end > event.ticks);
        const microseconds = event.value.reduce((value, byte) => value * 256 + byte, 0);
        seconds += (end - event.ticks) / 480 * microseconds / 1_000_000;
        // 每 QN 的速度量化误差至多半微秒
        assert.ok(Math.abs(seconds - performanceTimeToSeconds(plan.tempoMap, end / 480)) <= end / 480 * 0.5e-6);
    }
    assert.ok(Math.abs(seconds - plan.durationSeconds) <= 7 * 0.5e-6);
});

test("MIDI rejects an unencodable tempo step even when both boundary snapshots are valid", async () => {
    const plan = planOf('1@a - - - @tempo(120) 2@b @tempoCurve(a,b,"",-119)');
    await assert.rejects(exportedTracks(plan), /MIDI 无法表示速度/);
});

test("MIDI keeps sub-tick notes paired inside the exported duration", async () => {
    for (const [source, end] of [["@div(1,10)", 1], ["0/ @div(9,10)", 240]]) {
        const [conductor, track] = await exportedTracks(planOf(source));
        const notes = track.events.filter(event => event.code === 0x9);
        assert.deepEqual(notes.map(event => [event.ticks, event.value[1]]), [[end - 1, 80], [end, 0]]);
        assert.equal(conductor.events.find(event => event.code === 0xff01).ticks, end);
    }
});

test("MIDI export without a valid layout neither installs a playback plan nor clears its error", async context => {
    const source = "@page(height=36px,top=10px,bottom=10px) 1 2 3 4";
    assert.throws(() => compileScore(source), error => error.code === "E_PAGE_OVERFLOW");
    const { controller, elements } = controllerFor(context);
    controller.setError("请先修复排版错误");
    MidiTrackStub.exported.length = 0;
    await controller.downloadMidi(() => planOf(source));
    const events = MidiTrackStub.exported.flatMap(track => track.events);
    assert.deepEqual(events.filter(e => e.code === 0x9 && e.value[1] > 0).map(e => e.value[0]), [60, 62, 64, 65]);
    await assert.rejects(controller.downloadMidi(() => planOf("@up({1 2},3)")), e => e.code === "E_UP_INVALID_CHILD");
    assert.equal(controller.hasPlan, false);
    assert.equal(elements.get("#playbackToggle").disabled, true);
    assert.equal(elements.get("#playbackStatus").textContent, "请先修复排版错误");
    controller.setPlan(planOf("5"));
    await controller.downloadMidi(() => assert.fail("reuse the installed plan rather than recompiling"));
});

test("MIDI exports free meter without zero-valued signatures and retains later fixed meters", async () => {
    for (const meter of ["@meter(0,4)", "@meter(4,0)", "@meter(0,0)"]) {
        const tracks = await exportedTracks(planOf(`@set(strict=true) ${meter} 1 2/ | @meter(3,4) 3 4 5 |`));
        const signatures = tracks.flatMap(track => track.events).filter(event => event.code === 0xff58);
        assert.deepEqual(signatures.map(event => [event.ticks, event.value]), [
            [0, [4, 4]],
            [720, [3, 4]],
        ]);
        assert.equal(tracks.flatMap(track => track.events)
            .filter(event => event.code === 0x9 && event.value[1] > 0).length, 5);
    }
});

test("MIDI routes both drum edges to channel 10 without changing source tracks", async () => {
    const plan = planOf("@program(24) 1 9 - 2");
    const before = JSON.stringify(plan.events);
    const settings = settingsFor(plan);
    settings[0].volume = 50;
    const tracks = await exportedTracks(plan, settings);
    assert.equal(plan.tracks.length, 1);
    assert.equal(JSON.stringify(plan.events), before);
    assert.deepEqual(tracks.map(track => track.channelId), [0, 0, 9]);
    const drum = tracks.at(-1);
    assert.deepEqual(drum.events, [
        { ticks: 0, code: 0xb, value: [7, 127] },
        { ticks: 480, code: 0x9, value: [37, 40] },
        { ticks: 1440, code: 0x9, value: [37, 0] },
    ]);
    assert.equal(tracks[1].events.filter(event => event.code === 0x9).length, 4);
    assert.ok(tracks[1].events.some(event => event.code === 0xc && event.value[0] === 24));
    assert.ok(tracks[0].events.some(event => event.code === 0xff01 && event.ticks === 1920));
});

test("MIDI omits empty melodic and silent drum tracks and does not bake in mute/solo", async () => {
    const plan = planOf("9 -");
    const settings = settingsFor(plan);
    settings[0].muted = true;
    settings[0].overrideProgram = true;
    settings[0].program = 42;
    const audible = await exportedTracks(plan, settings);
    assert.deepEqual(audible.map(track => track.channelId), [0, 9]);
    assert.ok(audible[1].events.every(event => event.code !== 0xc));
    settings[0].volume = 0;
    assert.equal((await exportedTracks(plan, settings)).length, 1);
    settings[0].volume = 0.01;
    const quiet = (await exportedTracks(plan, settings))[1].events.filter(event => event.code === 0x9);
    assert.deepEqual(quiet.map(event => event.value[1]), [1, 0]);
    assert.equal((await exportedTracks(planOf("0 8"))).length, 1);
    assert.deepEqual((await exportedTracks(planOf("1"))).map(track => track.channelId), [0, 0]);
});

test("MIDI shares one drum track, scales each source track independently and keeps each overlapping note's own end", async () => {
    const plan = planOf("@stack({9 - -}, {0 9})");
    const settings = settingsFor(plan);
    settings[0].volume = 25;
    settings[1].volume = 75;
    const tracks = await exportedTracks(plan, settings);
    assert.equal(tracks.length, 2);
    assert.equal(tracks[1].channelId, 9);
    const notes = tracks[1].events.filter(event => event.code === 0x9);
    assert.deepEqual(notes.map(event => [event.ticks, event.value[1]]), [[0, 20], [480, 60], [960, 0], [1440, 0]]);
    assert.equal(tracks[1].events.filter(event => event.code === 0xb).length, 1);
});

test("MIDI reserves channel 10 in every port, not just the first", async () => {
    const plan = planOf(`@stack(${Array.from({ length: 31 }, () => "{1}").join(",")})`);
    const tracks = (await exportedTracks(plan)).slice(1);
    assert.equal(tracks.length, 31);
    assert.ok(tracks.every(track => track.channelId % 16 !== 9));
    assert.deepEqual([tracks[8], tracks[9], tracks[15], tracks[24], tracks[30]].map(track => track.channelId),
        [8, 10, 16, 26, 32]);
});

test("pause, stop, clearPlan and destroy all stop pre-scheduled percussion", async context => {
    const plan = planOf("9 9 9");
    const player = playerFor(context, plan);
    for (const action of ["pause", "stop", "clearPlan", "destroy"]) {
        player.setPlan(plan, settingsFor(plan));
        await player.play();
        const synth = TinySynthStub.instances.at(-1);
        const stops = synth.stops;
        player[action]();
        assert.equal(synth.stops, stops + 1);
        assert.equal(player.isPlaying, false);
    }
});
