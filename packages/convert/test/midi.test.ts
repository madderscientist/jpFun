import test from "node:test";
import { deepStrictEqual, ok as assert, throws } from "node:assert/strict";

import { midiJsonToJpFun, type MidiJson, type MidiJsonNote, type MidiToJpFunOptions } from "@jpfun/convert/midi";
import { convertMidiJsonToJpFun } from "../src/midi/convert.js";
import { assertProgramsAt, playbackOf, playedNotes } from "./helpers.js";

function midi(
    tracks: readonly (readonly MidiJsonNote[])[],
    { names, ...header }: Partial<MidiJson["header"]> & { names?: string[] } = {},
): MidiJson {
    return {
        header: { name: "", tick: 480, tempos: [], timeSignatures: [], ...header },
        tracks: tracks.map((notes, index) => ({
            channel: index,
            name: names?.[index] ?? "",
            controlChanges: [],
            instruments: [],
            notes,
        })),
    };
}

function note(ticks: number, durationTicks: number, pitch: number, intensity = 100): MidiJsonNote {
    return { ticks, durationTicks, midi: pitch, intensity };
}

function convertTrack(notes: MidiJsonNote[], options?: MidiToJpFunOptions) {
    return midiJsonToJpFun(midi([notes]), options);
}

function expectDuration(source: string, count: number, numerator: number, denominator = 1) {
    const notes = playedNotes(source);
    deepStrictEqual(notes.length, count, source);
    for (const note of notes) assert(note.duration.equals(numerator, denominator), source);
}

const programsIn = (source: string) => source.match(/@program\(\d+\)/g);

test("reused overlap lanes restore the current program", () => {
    const input = midi([[
        note(0, 960, 60), note(480, 960, 67), note(1440, 480, 62),
        note(1920, 960, 64), note(2400, 960, 69),
    ]]);
    input.tracks[0].instruments = [{ ticks: 0, number: 40 }, { ticks: 1440, number: 41 }];
    const source = midiJsonToJpFun(input, { barsPerLine: 4 });
    deepStrictEqual(programsIn(source), ["@program(40)", "@program(41)", "@program(41)"], source);
    deepStrictEqual(assertProgramsAt(source, 3, 40, 41), 5);

    // 中途 program 变化处新拆出的 stack lane 也必须继承新 program
    const split = midi([[note(0, 960, 60), note(480, 960, 67)]]);
    split.tracks[0].instruments = [{ ticks: 0, number: 40 }, { ticks: 480, number: 41 }];
    deepStrictEqual(assertProgramsAt(midiJsonToJpFun(split), 1, 40, 41), 2);
});

test("MIDI JSON 按音符时长自适应量化并生成无诊断的 jpFun", () => {
    const source = convertTrack([note(61, 358, 60), note(480, 240, 64)]);
    const notes = playedNotes(source);
    assert(!source.includes("@head(")
        && source.includes("H.signature: 1=C4 4/4") && source.includes("H.tempo: 120"),
        `初始状态必须使用 head 语法糖：${source}`);
    deepStrictEqual(notes.map(n => [n.midi, String(n.start), String(n.duration)]), [
        [60, "1/8", "3/4"], [64, "1", "1/2"],
    ], source);
});

test("非连续二进制时值不会被错误合并为附点", () => {
    expectDuration(convertTrack([note(0, 300, 60)]), 1, 5, 8);
});

test("等起止音符合成低音在下的 up", () => {
    const source = convertTrack([67, 60, 64].map(pitch => note(0, 480, pitch)));
    const chord = playedNotes(source);
    assert(source.includes("{C4 ^ E4 ^ G4}")
        && chord.length === 3 && chord.every(item => item.start.equals(0) && item.duration.equals(1)),
    `和弦应按低到高生成且同起同止：${source}`);
});

test("重叠区域结束后回到单线输出", () => {
    const source = convertTrack([note(0, 1440, 60), note(480, 480, 72), note(1440, 480, 62)], { barsPerLine: 4 });
    assert(source.includes("@stack({ C4 - - }, { 0 C5 0 }) D4 |"), source);
    assert(playedNotes(source).some(n => n.midi === 62 && n.start.equals(3) && n.duration.equals(1)), source);
});

const passingOverlap = (base: number) => [
    note(0, 480, base),
    note(480, 960, base + 2),
    note(960, 960, base + 7),
    note(1920, 480, base + 4),
];

test("普通片段之间只为重叠区间生成局部 stack", () => {
    const source = convertTrack(passingOverlap(60), { barsPerLine: 4 });
    deepStrictEqual(source.match(/@stack\(/g)?.length, 1, source);
    assert(/N: \{ C4 @stack\([\s\S]*\) \| E4/.test(source), source);
    const notes = playedNotes(source);
    deepStrictEqual(notes.length, 4, source);
    for (const [midi, start] of [[62, 1], [67, 2]]) {
        assert(notes.some(n => n.midi === midi && n.start.equals(start) && n.duration.equals(2)), source);
    }
});

test("钢琴双轨保持两个 N，手内重叠仅生成局部 stack", () => {
    const source = midiJsonToJpFun(midi([passingOverlap(60), passingOverlap(48)], { names: ["RH", "LH"] }), { barsPerLine: 4 });
    assert((source.match(/^N/gm) ?? []).length === 2
        && (source.match(/@stack\(/g) ?? []).length === 2
        && source.includes('N("RH"):') && source.includes('N("LH"):'),
    `钢琴左右手应保持两个命名 N，每手只在重叠片段使用局部 stack：${source}`);
    assert(playedNotes(source).length === 8, source);
});

test("局部 stack 边界恰逢换行时不产生空声部", () => {
    const source = convertTrack([
        note(0, 1440, 60), note(480, 480, 67),
        note(1920, 1440, 62), note(2400, 480, 69),
    ], { barsPerLine: 1 });
    const systems = source.split("\n\n").slice(1);
    assert(systems.length === 2 && systems.every(system => (system.match(/^N:/gm) ?? []).length === 1)
        && systems.every(system => system.includes("@stack(")),
    `换行两侧的局部 stack 应各自留在一个非空 N 中：${source}`);
    assert(playedNotes(source).length === 4, source);
});

test("局部 stack 内跨小节持续音保持 tie 和时值", () => {
    const source = convertTrack([note(0, 2880, 60), note(480, 960, 67)], { barsPerLine: 2 });
    const sustained = playedNotes(source).find(item => item.midi === 60);
    assert(source.includes("@stack(") && source.includes("@tie(")
        && sustained?.start.equals(0) && sustained.duration.equals(6),
    `局部 stack 内跨小节长音应用 tie 连接并保持六拍：${source}`);
});

test("同 tick 的不同长度音符共享量化起点", () => {
    const source = convertTrack([note(61, 120, 60), note(61, 480, 64)]);
    const notes = playedNotes(source);
    assert(notes.length === 2 && notes[0].start.equals(notes[1].start),
        `同 tick 音符不得因各自时值精度而错开：${source}`);
});

test("MIDI 八分、四分、十六分三连音与和弦三连音识别及边界排除", () => {
    const threeNotes = (ticks: number, start = 0, duration = ticks) =>
        [60, 62, 64].map((pitch, i) => note(start + i * ticks, duration, pitch));
    for (const [ticks, spelling, num, den] of [
        [160, "@tuplet({C4/ D4/ E4/}, 2)", 1, 3],
        [320, "@tuplet({C4 D4 E4}, 2)", 2, 3],
        [80, "@tuplet({C4// D4// E4//}, 2)", 1, 6],
    ] as const) {
        const source = convertTrack(threeNotes(ticks));
        assert(source.includes(spelling), source);
        expectDuration(source, 3, num, den);
    }

    const chordSource = convertTrack([
        note(0, 480, 36),
        note(0, 160, 60), note(0, 160, 64),
        note(160, 160, 62), note(160, 160, 65),
        note(320, 160, 64), note(320, 160, 67),
    ]);
    assert(chordSource.includes("@stack(") && chordSource.includes("@tuplet("), chordSource);

    for (const nonTriplet of [
        midi([threeNotes(120)]),
        midi([[note(0, 160, 60), note(320, 160, 64)]]),
        midi([threeNotes(160)], { tempos: [{ ticks: 160, bpm: 90 }] }),
        midi([threeNotes(320, 960)], { timeSignatures: [{ ticks: 0, timeSignature: [3, 4] }] }),
        midi([threeNotes(160, 0, 180)]),
    ]) {
        const source = midiJsonToJpFun(nonTriplet);
        assert(!source.includes("@tuplet("), source);
    }
});

test("和弦的减时与附点写在宿主音符上", () => {
    const chord = (ticks: number) => convertTrack([note(0, ticks, 60), note(0, ticks, 64)]);
    const dotted = chord(360);
    assert(dotted.includes("{C4/. ^ E4}") && !dotted.includes("-//"), dotted);
    expectDuration(dotted, 2, 3, 4);

    const sustained = chord(600);
    assert(!/-\/+/.test(sustained) && sustained.match(/@tie\(/g)?.length === 2, sustained);
    expectDuration(sustained, 2, 5, 4);
});

test("跨小节持续音在每个小节首重写，并用完整 tie 链连接", () => {
    const timeSignatures = [{ ticks: 0, timeSignature: [3, 4] as const }];
    const single = midiJsonToJpFun(midi([[note(0, 4320, 60)]], { timeSignatures }), { barsPerLine: 3 });
    const chord = midiJsonToJpFun(midi([[note(0, 2880, 60), note(0, 2880, 64)]], { timeSignatures }), { barsPerLine: 2 });
    assert(!/\|\s*-/.test(single)
        && /C4@mt\d+ - - \| C4@mt\d+ - - \| C4@mt\d+ - - @tie\(mt\d+, mt\d+, mt\d+\)/.test(single),
    `跨三小节单音必须在每个小节首重写，并在末尾生成一条 tie 链：${single}`);
    assert(!/\|\s*-/.test(chord) && (chord.match(/@tie\([^)]*,[^)]*\)/g) ?? []).length === 2,
        `跨小节和弦必须逐音生成完整 tie 链：${chord}`);
    expectDuration(single, 1, 9);
    expectDuration(chord, 2, 6);
});

test("速度和拍号变化在量化时间生效，首版忽略力度", () => {
    const input = midi([[note(0, 1920, 60, 20), note(1920, 1440, 62, 127)]], {
        tempos: [{ ticks: 0, bpm: 100 }, { ticks: 960, bpm: 80 }],
        timeSignatures: [
            { ticks: 0, timeSignature: [4, 4] },
            { ticks: 1920, timeSignature: [3, 4] },
        ],
    });
    const source = midiJsonToJpFun(input, { barsPerLine: 1 });
    assert(source.includes("^ @tempo(80)") && source.includes("^ @meter(3, 4)")
        && !source.includes("@br()") && source.includes("\n\nN:"),
    `中途状态应附着到音符或 dash，系统间应使用空行：${source}`);
    deepStrictEqual(playedNotes(source).map(n => n.velocity), [80, 80], source);
});

test("全谱速度变化附着到最高 lane", () => {
    const input = midi([[note(0, 1920, 48), note(480, 480, 72)]], { tempos: [{ ticks: 480, bpm: 80 }] });
    const source = midiJsonToJpFun(input);
    const stack = source.match(/@stack\(\{ ([\s\S]*?) \}, \{ ([\s\S]*?) \}\)/);
    assert(stack && !stack[1].includes("@tempo(80)") && stack[2].includes("@tempo(80)"),
        `全谱速度必须写在最高 lane，不得落在低声部：${source}`);
});

test("MIDI 多轨每个系统重写 N，只有首系统保留并转义轨名", () => {
    const input = midi([
        [note(0, 480, 72), note(1920, 480, 74)],
        [note(0, 960, 48), note(1920, 480, 50)],
    ], { names: ["主唱", 'Bass "A"'] });
    const source = midiJsonToJpFun(input, { barsPerLine: 1 });
    const systems = source.split("\n\n").slice(1);
    assert(systems.length === 2
        && systems.every(system => (system.match(/^N(?:\(|:)/gm) ?? []).length === 2)
        && (systems[0].match(/^N\(/gm) ?? []).length === 2
        && systems[0].includes('N("主唱"):') && systems[0].includes('N("Bass \\"A\\""):')
        && (systems[1].match(/^N:/gm) ?? []).length === 2,
    `后续系统只能使用 N:：${source}`);
    assert(!source.includes("@br()") && !source.includes("@voices(") && !source.includes("@voice("), source);
    const notes = playedNotes(source);
    assert(notes.length === 4 && notes.some(item => item.midi === 72) && notes.some(item => item.midi === 48), source);
});

test("MIDI 默认自动换行，barsPerLine 正数可强制覆盖", () => {
    const repeated = (count: number, ticks: number) => midi([Array.from({ length: count }, (_, i) => note(i * ticks, ticks, 60))]);
    const sparseInput = repeated(8, 1920);
    const denseInput = repeated(64, 120);
    const systemCount = (source: string) => source.split("\n\n").length - 1;

    const automaticZero = midiJsonToJpFun(sparseInput, { barsPerLine: 0 });
    const defaulted = midiJsonToJpFun(denseInput);
    const forced = midiJsonToJpFun(denseInput, { barsPerLine: 2 });

    assert(systemCount(automaticZero) === 2, `0 应让八个稀疏小节自动排成两个系统：${automaticZero}`);
    assert(defaulted === midiJsonToJpFun(denseInput, { barsPerLine: 0 }), "省略 barsPerLine 必须等价于显式 0");
    assert(systemCount(defaulted) === 2 && systemCount(forced) === 2, "自动与显式换行均应生成两个系统");
    const twoBars = midi([[note(0, 1920, 60), note(1920, 1920, 62)]]);
    deepStrictEqual(systemCount(convertMidiJsonToJpFun(twoBars, { barsPerLine: 1 })), 2, "无布局能力时固定换行仍生效");
});

test("拍号对齐到最近小节边界并忽略尾音之后的元事件", () => {
    const source = midiJsonToJpFun(midi([[note(0, 3840, 60)]], {
        tempos: [{ ticks: 2, bpm: 90 }, { ticks: 1, bpm: 100 }, { ticks: 9600, bpm: 40 }],
        timeSignatures: [
            { ticks: 960, timeSignature: [3, 4] },
            { ticks: 9600, timeSignature: [6, 8] },
        ],
    }));
    const signatures = playbackOf(source).events.filter(event => event.kind === "time-signature");
    deepStrictEqual(signatures.map(s => [String(s.at), s.numerator, s.denominator]), [
        ["0", 4, 4], ["4", 3, 4],
    ], source);
    assert(source.includes("H.tempo: 90") && !source.includes("@tempo(40)") && !source.includes("@meter(6, 8)"),
        `同刻元事件应取最后值，尾音之后的元事件应忽略：${source}`);

    const adjacent = midiJsonToJpFun(midi([[note(0, 331, 60)]], {
        tempos: [{ ticks: 332, bpm: 40 }],
        timeSignatures: [{ ticks: 332, timeSignature: [3, 4] }],
    }));
    assert(!adjacent.includes("@tempo(40)") && !adjacent.includes("@meter(3, 4)"),
        `尾音后 1 tick 的元事件不得因量化提前生效：${adjacent}`);
});

test("所有空白使用可见休止符，绝对与相对音高均可选", () => {
    const input = midi([[note(480, 240, 61)]]);
    const absolute = midiJsonToJpFun(input);
    const relative = midiJsonToJpFun(input, { pitchMode: "relative" });
    assert(absolute === midiJsonToJpFun(input, { pitchMode: "absolute" }),
        "默认调用必须等价于显式 absolute 模式");
    assert(relative.includes("0") && relative.includes("#1"), `相对模式应生成休止和 C 调数字：${relative}`);
    assert(!absolute.includes("@1(C4)") && absolute.includes("C#4"), `绝对模式应生成字母音名：${absolute}`);
    playbackOf(relative);
});

test("绝对 MIDI 0、零八度和相对低八度和弦不丢失音高", () => {
    const absolute = convertTrack([note(0, 480, 0), note(960, 240, 12), note(1440, 480, 23)], { pitchMode: "absolute" });
    assert(absolute.includes("C-1") && absolute.includes("@note(C, , 0)"), absolute);
    deepStrictEqual(playedNotes(absolute).map(n => n.midi), [0, 12, 23], absolute);

    const chord = convertTrack([note(0, 480, 51), note(0, 480, 60)], { pitchMode: "relative" });
    assert(chord.includes("{#2, ^ 1}"), chord);
    deepStrictEqual(playedNotes(chord).map(n => n.midi).sort((a, b) => a - b), [51, 60], chord);
});

test("MIDI program 按原轨切换且 channel 10 整轨跳过", () => {
    const input = midi([
        [note(0, 480, 60), note(480, 480, 62), note(960, 480, 64), note(1440, 480, 65)],
        [note(0, 480, 36)],
    ], { names: ["Lead", "Drums"] });
    input.tracks[0].instruments = [
        { ticks: 0, number: 40 },
        { ticks: 480, number: 41 },
        { ticks: 960, number: 41 },
        { ticks: 1440, number: 0 },
    ];
    input.tracks[1].channel = 9;
    input.tracks[1].instruments = [{ ticks: 0, number: 0 }];

    const source = midiJsonToJpFun(input, { barsPerLine: 4 });
    const plan = playbackOf(source);
    const programs = plan.events.filter(event => event.kind === "program-change");

    deepStrictEqual(programsIn(source), ["@program(40)", "@program(41)", "@program(0)"], source);
    assert(!source.includes("Drums") && playedNotes(plan).every(n => n.midi !== 36), source);
    deepStrictEqual(programs.map(e => [String(e.at), e.track, e.program]), [
        ["0", 0, 40], ["1", 0, 41], ["3", 0, 0],
    ], source);

    const defaultPiano = midi([[note(0, 480, 60), note(960, 480, 64)]], { names: ["Solo"] });
    defaultPiano.tracks[0].instruments = [{ ticks: 0, number: 0 }, { ticks: 960, number: 0 }];
    const pianoSource = midiJsonToJpFun(defaultPiano, { barsPerLine: 4 });
    assert(pianoSource.includes("\n\nN:") && !pianoSource.includes('N("Solo"):'), pianoSource);
    assert(!pianoSource.includes("@program("), `默认钢琴音色不应重复输出 @program(0)：${pianoSource}`);
});

test("多端口 MIDI channel 按 channel % 16 判断打击乐", () => {
    const input = midi([[note(0, 480, 60)], [note(0, 480, 36)]], { names: ["Lead", "Drums"] });
    input.tracks[0].channel = 16;
    input.tracks[1].channel = 25;
    const source = midiJsonToJpFun(input, { barsPerLine: 4 });
    assert(!source.includes("Drums"), source);
    deepStrictEqual(playedNotes(source).map(n => n.midi), [60], source);
});

test("转换不修改输入，标题保留，未支持字段不影响输出", () => {
    const input = midi([[note(0, 480, 60, 12)]], { name: "Title % A" });
    input.tracks[0].controlChanges = [{ ticks: 0, controller: 64, value: 127 }];
    const before = JSON.stringify(input);
    const source = midiJsonToJpFun(input);
    assert(JSON.stringify(input) === before, "转换器不得修改调用方的 MIDI JSON");
    assert(source.includes('H.title: @text("Title % A", size=2em, align=center)'),
        `含注释字符的标题应安全写入 head：${source}`);
    const imported = midiJsonToJpFun(input, { title: "Imported File" });
    assert(imported.includes("H.title: Imported File") && !imported.includes("Title % A"),
        `显式文件标题应覆盖 MIDI header 名：${imported}`);
    playbackOf(source);

    const plain = midi([[note(0, 480, 60, 99)]], { name: input.header.name });
    deepStrictEqual(midiJsonToJpFun(plain), source, "intensity 和 controlChanges 暂不改变转换结果");
    assert(midiJsonToJpFun(midi([], { name: "Empty" })).includes("H.title: Empty"), "没有音符时也应保留 MIDI 标题");
});

test("输入校验拒绝无效 PPQ、选项、拍号和音符", () => {
    const tracks = [[note(0, 480, 60)]];
    const valid = midi(tracks);
    const invalidProgram = midi(tracks);
    invalidProgram.tracks[0].instruments = [{ ticks: 0, number: 128 }];
    for (const [name, run] of [
        ["PPQ", () => midiJsonToJpFun(midi(tracks, { tick: 0 }))],
        ["alignRate", () => midiJsonToJpFun(valid, { alignRate: 1 })],
        ["barsPerLine", () => midiJsonToJpFun(valid, { barsPerLine: 1.5 })],
        ["title", () => midiJsonToJpFun(valid, { title: 1 as unknown as string })],
        ["pitchMode", () => midiJsonToJpFun(valid, { pitchMode: "other" as "relative" })],
        ["duration", () => convertTrack([note(0, 0, 60)])],
        ["pitch", () => convertTrack([note(0, 480, 128)])],
        ["program", () => midiJsonToJpFun(invalidProgram)],
        ["meter", () => midiJsonToJpFun(midi(tracks, {
            timeSignatures: [{ ticks: 0, timeSignature: [4, 3] }],
        }))],
    ] as const) {
        throws(run, `invalid ${name} must be rejected`);
    }
});
