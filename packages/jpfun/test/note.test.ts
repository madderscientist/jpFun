import { test } from "node:test";
import { deepEqual, doesNotMatch, equal, match, throws } from "node:assert/strict";

import { ASTTextNode, type SourceSpan } from "../src/functions/ASTtypes.js";
import type { KeyNode } from "../src/functions/key/index.js";
import { NoteNode, transformNotes, type NoteTemporalNode, type NoteTransform } from "../src/functions/note/index.js";
import { applySourceEdits } from "../src/functions/note/source-transform.js";
import { pathBounds } from "../src/layout/path.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    anchorX, assert, assertNear, axisY, commandsOfKind, compileValid, expectCompileError, expectDiagnostic, expectDiagnostics,
    layoutOf, lower, nearly, parse, recordCommands,
} from "./helpers.js";

function transformed(source: string, operation: NoteTransform, ranges?: readonly SourceSpan[]) {
    return applySourceEdits(source, transformNotes(lowerScore(source), operation, ranges, lower));
}

/** 按源码顺序读取记谱音高，包括折叠成员与不发声的音符。 */
function writtenNotes(source: string) {
    return [...lower(source).astToTemporal.values()].flat()
        .filter((node): node is NoteTemporalNode => node.ast instanceof NoteNode)
        .sort((left, right) => left.ast.sourceSpan.start - right.ast.sourceSpan.start);
}

const noteFacts = (source: string) => writtenNotes(source).map(note => ({
    midi: note.resolvedMidi, time: note.t.toString(), duration: note.T.toString(),
}));
const carry = "@set(note.carry=true) ";
const midis = (source: string) => writtenNotes(source).map(note => note.resolvedMidi);

function expectMidis(cases: [string, number[]][], prefix = "") {
    for (const [source, expected] of cases) deepEqual(midis(prefix + source), expected, source);
}

test("note source transformations preserve pitches, timing and selections", () => {
    deepEqual(midis('@set(note.acc=#) 1 C4 #1 C#4 b1 Cb4 n1 Cn4 @n(1) @n(C4)'),
        [60, 60, 61, 61, 59, 59, 60, 60, 61, 61]);
    equal(transformed("123", "to-absolute", [{ start: 1, end: 2 }]), "1D4 3");
    equal(transformed('@set(f=@note,p="1") @f(@p)', "to-absolute"), '@set(f=@note,p="1") @f("C4")');
    equal(transformed("@note(1 % keep\n)", "to-absolute"), "@note(C4 % keep\n)");
    equal(transformed("3 7 B4 E4", "semitone-up"), "4 1' C5 F4");
    equal(transformed("1 4 C4 F4", "semitone-down"), "7, 3 B3 E4");
    equal(transformed("1^@up(C3,D3)", "to-relative"), "1^@up({1,},{2,})");
    equal(transformed("@set(m={C3}) @m()", "to-relative"), "@set(m={1,}) @m()");
    equal(transformed("@set(f=@box) @f({C3})", "to-relative"), "@set(f=@box) @f({1,})");

    for (const sample of [
        "1234567 #1 b3 7' 1,, 0 Z 8 9 X C0 C-1 F#4 Bb3",
        "@key(D3) 1 #2 b7 C#4 {C3 D3}>E3",
        "1^@up(C3,D3) 1 & @stack(C3,D3)",
        'N: C4 D4 | E4 F4\nL: "C4 D4"\nN: G3 A3 | B3 C4',
    ]) {
        const facts = noteFacts(sample);
        for (const [operation, delta] of [
            ["to-absolute", 0], ["to-relative", 0], ["semitone-up", 1], ["semitone-down", -1],
        ] as const) {
            const result = transformed(sample, operation);
            const expected = facts.map(note => ({ ...note, midi: note.midi === null ? null : note.midi + delta }));
            deepEqual(noteFacts(result), expected, `${operation}: ${sample}`);
        }
    }

    for (const invalid of ["1 @note(C, octave=bad)", "@note(C, octave=0.5)", "1 @note()"]) {
        throws(() => transformNotes(compileScore(invalid), "semitone-up"), invalid);
    }
});

test("rhythm suffixes skip ignored text nodes", () => {
    const expected = [
        { midi: 60, time: "0", duration: "1/2" },
        { midi: 62, time: "1/2", duration: "3/2" },
    ];
    deepEqual(noteFacts("1 text/ 2 text."), expected);
    deepEqual(noteFacts("1\n/ 2\n."), expected);
    deepEqual(parse("1 text/").children?.map(node => node instanceof ASTTextNode ? "text" : "function"),
        ["function", "text"]);
});

test("音名的绝对八度完整传入，后置升降号只在无歧义时兼容", () => {
    expectMidis([
        [`C0 @note("C2")`, [12, 36]],
        [`@note("C2#")`, [37]],
        [`A3# A3#2`, [58, 57, 63]],   // A3# -> A#3，A3#2 -> A3 和 #2
        [`2#3`, [62, 65]],            // 2 和 #3，而不是 #2 和 3
        [`2'#3`, [74, 65]],
        [`6#,, #6#`, [46, 70]],       // 6#,, -> #6,,，#6# 不能合并成 ##6
    ]);
    expectCompileError(`@note("#6#")`, "E_WRONG_NOTE_NAME");
});

test("升降号贴在数字左上角，与附点一起悬在节奏范围之外", () => {
    const result = layoutOf(`#2.//`);
    const commands = recordCommands(result);
    const number = commands.find(command => command.kind === "text");
    const path = commands.find(command => command.kind === "path");
    const lines = commands.filter(command => command.kind === "rect");
    const dot = commands.find(command => command.kind === "circle");
    assert(number?.kind === "text" && path?.kind === "path" && dot?.kind === "circle" && lines.length === 2,
        "decorated note must emit number, accidental, dot and two div lines");

    const fontSize = number.style.fontSize;
    const numberLeft = number.x - fontSize * 0.31;
    const numberRight = number.x + fontSize * 0.31;
    const bounds = pathBounds(path.commands);
    const gap = numberLeft - (bounds.x + bounds.w);
    assert(lines.every(line => nearly(line.x, numberLeft) && nearly(line.x + line.w, numberRight)),
        "div lines must span exactly the number width");
    assert(gap >= -1e-6 && gap < fontSize * 0.06, "accidental must hang just left of the number cell");
    assert(bounds.y < number.y - fontSize * 0.6, "accidental must be raised to the number upper-left area");
    assert(dot.cx > numberRight, "augmentation dot must stay outside the rhythm range");
    assert(result.bounds.x <= bounds.x, "document bounds must include the complete accidental path");
});

test("升降号不移动对齐中心，也不改变核心范围", () => {
    const [plain, sharp] = layoutOf("@stack({1}, {#1})").hosts;
    const coreLeft = ({ box, ports }: typeof plain) => box.anchor - (ports["body.left"]?.x ?? 0);
    const coreRight = ({ box, ports }: typeof plain) => (ports["body.right"]?.x ?? box.w) - box.anchor;
    assertNear(anchorX(sharp), anchorX(plain));
    assertNear(sharp.box.w - sharp.box.anchor, plain.box.w - plain.box.anchor);
    assert(sharp.box.w > plain.box.w, "升降号应向左撑开记谱盒");
    assertNear(coreLeft(sharp), coreLeft(plain));
    assertNear(coreRight(sharp), coreRight(plain));
});

test("附点优先使用宿主端口，缺失时才退回右边界", () => {
    const commands = recordCommands("1.");
    const number = commands.find(command => command.kind === "text");
    const dot = commands.find(command => command.kind === "circle");
    assert(number && dot, "附点音符应绘制数字与附点");
    assertNear(dot.cy, number.y - number.style.fontSize * 0.16);

    const layout = layoutOf('@dot(@text("x"), 1)');
    const [fallback] = commandsOfKind(layout, "circle");
    const { box, ports } = layout.hosts[0];
    assert(fallback, "没有端口时仍应绘制附点");
    equal(ports.dot, undefined);
    assertNear(fallback.cy, box.y + box.visualAxis);
});

test("X 与数字 9、Z 与数字 0 分别使用相同的记号语义", () => {
    for (const [alias, digit, glyph] of [["X", "9", "X"], ["Z", "0", "0"]]) {
        const source = `${alias} @note(${alias}) ${digit}`;
        const result = layoutOf(source);
        const glyphs = commandsOfKind(result, "text").map(command => command.text);
        const notes = result.hosts;
        const nodes = notes.map(note => note.node as NoteTemporalNode);

        deepEqual(glyphs, [glyph, glyph, glyph], source);
        assert(nodes.every(note => note.resolvedMidi === null), `${alias} 和 ${digit} 都不具有旋律音高`);
        assert(nodes.every(note => note.ast.toString().startsWith(`@n("${digit}",`)),
            `${alias}、@note(${alias}) 和 ${digit} 的去糖写法必须归一为 ${digit}`);
        assert(nearly(notes[0].box.w, notes[2].box.w) && nearly(notes[0].box.h, notes[2].box.h),
            `${alias} 和 ${digit} 必须使用相同的记谱盒`);
    }
});

test("numberweight controls note, meter and rest with default 700 and lexical scope", () => {
    const source = [
        `@meter(2, 4) 1 | @rest(2) |`,
        `{ @set(numberweight=400) @meter(3, 4) 2 3 4 | @rest(1) | { @set(numberweight=0) 5 } }`,
        `6`,
    ].join(" ");
    const weights = commandsOfKind(source, "text").map(command => command.style.fontWeight);
    deepEqual(weights, [700, 700, 700, 700, 400, 400, 400, 400, 400, 400, 700, 700]);

    const annotations = `@set(numberweight=400) @key(C) @tuplet({1@a 2@b 3}, 2) @volta(a, b, 1) @ottava(a, b, 1)`;
    const annotationWeights = commandsOfKind(annotations, "text")
        .filter(command => !["1", "2", "3"].includes(command.text))
        .map(command => [command.text, command.style.fontWeight]);
    deepEqual(annotationWeights, [
        ["1=", undefined],
        ["C", undefined],
        ["1.", undefined],
        ["8", undefined],
    ]);
});

test("小节线与音符共享视觉中心轴，并加强附近的弹簧", () => {
    const layout = layoutOf("1 | 2/ 3, |");
    const visualAxes = layout.hosts.map(axisY);
    assert(visualAxes.every(axis => nearly(axis, visualAxes[0])), "bar and note-like objects must share one visual center axis");
    const [before, bar, after] = layout.hosts.map(host => host.springConfig);
    // 朝向小节线的两侧弹簧用 4 倍 mu，背离一侧保持基础值
    deepEqual([before.mu_L, before.mu_R, bar.mu_L, bar.mu_R, after.mu_L], [16, 64, 64, 64, 64]);

    const commands = recordCommands(layout);
    const numbers = commands
        .filter(command => command.kind === "text")
        .filter(command => /^[0-9]$/.test(command.text))
        .map(command => command.y - command.style.fontSize * 0.3);
    const bars = commands
        .filter(command => command.kind === "rect")
        .filter(command => command.style?.fill === "#000" && command.h > command.w)
        .map(command => command.y + command.h / 2);

    equal(numbers.length, 3);
    equal(bars.length, 2);
    for (const center of [...numbers, ...bars]) assertNear(center, numbers[0]);
});

test("反复线落在指定线条的 anchor 上，adjust 扩位不移动墨迹", () => {
    const geometry = (source: string) => {
        const result = layoutOf(source);
        const anchor = anchorX(result.hosts[0]);
        const commands = recordCommands(result);
        return {
            lines: commands.filter(c => c.kind === "rect").map(c => ({ x: c.x - anchor, size: c.w })),
            dots: commands.filter(c => c.kind === "circle").map(c => ({ x: c.cx - anchor, size: c.r })),
        };
    };

    let radius: number | undefined;
    for (const type of [3, 4, 5]) {
        const source = `@bar(${type})`;
        const base = geometry(source);
        const wider = geometry(`@adjust(${source}, dl=10px, dr=10px)`);
        assert(base.dots.length > 0, source);
        radius ??= base.dots[0].size;
        for (const dot of base.dots) assertNear(dot.size, radius, source);

        // 第 3 类锚定粗线，其余锚定细线。
        const widths = base.lines.map(line => line.size);
        const width = type === 3 ? Math.max(...widths) : Math.min(...widths);
        const line = base.lines[widths.lastIndexOf(width)];
        assertNear(line.x + width / 2, 0, source);
        for (const kind of ["lines", "dots"] as const) {
            equal(wider[kind].length, base[kind].length, source);
            for (const [i, mark] of base[kind].entries()) {
                assertNear(wider[kind][i].x, mark.x, source);
                assertNear(wider[kind][i].size, mark.size, source);
            }
        }
    }
});

test("双竖线使用两条细线，三竖线使用原终止线样式", () => {
    const double = commandsOfKind("||", "rect");
    const layout = layoutOf("|||");
    const final = commandsOfKind(layout, "rect");
    equal(double.length, 2);
    assertNear(double[0].w, double[1].w);
    equal(final.length, 2);
    assert(final[1].w > final[0].w);
    equal(layout.hosts.length, 1);
});

test("不规范的调性先按音高归一化，读不懂才退回 C4，严格模式一律报错", () => {
    // 以数字 1 的实际音高验证重升、重降、跨八度和无法识别的调性。
    for (const [tonality, midi] of [
        ["C##", 62], ["Cbb", 58], ["B#4", 72], ["Cn", 60], ["c", 60],
        ["5", 67], ["5'", 79], ["X", 60], ["H4", 60], ["C4junk", 60], ["C4#", 61],
    ] as const) {
        const source = `@1(${tonality}) 1`;
        const { layout } = expectDiagnostics(source, "W_KEY_TONALITY");
        equal((layout.hosts[1].node as NoteTemporalNode).resolvedMidi, midi, source);
        expectCompileError(`@set(strict=true) ${source}`, "E_KEY_TONALITY");
    }

    for (const [tonality, expected] of [["C4", "C4"], ["C#4", "C#4"], ["F#3", "F#3"], ["C", "C4"], ["Bb", "Bb4"]]) {
        const { layout } = compileValid(`@key(${tonality}) 1`);
        equal((layout.hosts[0].node.ast as KeyNode).tonality, expected, tonality);
    }
});

test("tempo 与 key 自己上谱，set 纯词法，不可见事件不分配布局资源", () => {
    const { lowering, layout } = compileValid("@tempo(90) @1(D4) @program(1) @set(note.color=#f00) 1 @br()");
    const hidden = lowering.columns.flat().filter(event => !event.visual);
    const [tempo] = compilePlayback(lowering).score.timeline().bpm;
    equal(layout.hosts.length, 3);
    const note = layout.hosts[2].node as NoteTemporalNode;
    assert(tempo.at.equals(note.t));
    equal(tempo.value, 90);
    equal(note.resolvedMidi, 62);
    equal(note.ast.color, "#f00");
    assert(hidden.every(event => layout.hostOf(event) === undefined));
    deepEqual(hidden.map(event => event.addon), [undefined, { breakBefore: { gap: 18, minGap: 7.2 } }]);
});

test("carry：数字音名按本小节前文读谱，同列互不影响，八度、小节线、转调与声部各自独立", () => {
    expectMidis([
        ["#1 1 1' 1 | 1", [61, 61, 72, 61, 60]],
        ["#1 1 n1 1", [61, 61, 60, 60]],
        ["1 ^ #1 1", [60, 61, 61]],
        ["#4 4 @key(F4) 4", [66, 66, 70]],
        ["\nN: #1 1 |\nN: 1 1 |", [61, 61, 60, 60]],
    ], carry);
    deepEqual(midis("#1 1"), [61, 60], "默认关闭，与现状一致");
    deepEqual(midis("#1 @n(1, carry=true) 1! @n(1, carry=true)"), [61, 61, 60, 60], "局部启用 carry 时前面 carry=false 的显式记号和 force 仍写入记忆");
});

test("carry：倚音主线与宿主共享记忆，额外声部隔离，按时间先后生效", () => {
    expectMidis([
        ["{#1 1}>2 1", [61, 61, 62, 61]],
        ["#1 1>2", [61, 61, 62]],
        ["2<{#1} 1", [62, 61, 61]],
        ["#1<{1}", [61, 61]],
        ["{1 & #1}>2 1", [60, 61, 62, 60]],
        ["#1>1>2 1", [61, 61, 62, 61]],
        ["{2>1} ^ #1", [62, 60, 61]],
        ["1 ^ {#1>2} 1", [61, 61, 62, 61]], // 前倚音早于同列的和弦音
        ["1 ^ {2<#1} 1", [60, 62, 61, 61]], // 后倚音晚于同列的和弦音
        ["#1 ^ {2<1} 1", [61, 62, 61, 61]], // 后倚音读得到同列和弦音的写入
        ["{#1 @key(C) 1}>2 1", [61, 60, 62, 60]], // 倚音内的转调只影响之后的成员
    ], carry);
});

test("carry：字母音名按记忆省略或补记显示记号，转相对后音高不变", () => {
    equal(transformed(`${carry}C#4 C#4 C4 C#4`, "to-relative"), `${carry}#1 1 n1 #1`);
    equal(transformed(`${carry}C#4 | C#4@tie() C4`, "to-relative"), `${carry}#1 | #1@tie() n1`);
    const absolute = transformed(`${carry}#1 1 n1 1`, "to-absolute");
    deepEqual(midis(absolute), [61, 61, 60, 60]);
    equal(transformed(absolute, "to-relative"), `${carry}#1 1 n1 1`);
    equal(transformed("C#4 C#4", "to-relative"), "#1 #1", "默认关闭，与现状一致");
});

test("carry：升降半音为保持其他音高不变做最少补记", () => {
    const at = (start: number, end = start + 1) => [{ start: carry.length + start, end: carry.length + end }];
    for (const [source, operation, ranges, expected] of [
        ["1 1", "semitone-up", at(0), "#1 n1"],
        ["#1 1", "semitone-down", at(3), "#1 n1"],
        ["#1 1 1", "semitone-down", at(0, 2), "1 #1 1"],
        ["2 #1 1", "semitone-up", undefined, "#2 n2 2"],
        ["#1 {1 ^ #1} 1", "semitone-down", at(4), "#1 {n1 ^ #1} #1"],
        ["{n1 ^ 1} 1", "semitone-up", at(6), "{n1 ^ #1} 1"],
        ["@grace(1, {1 1}, side=pre)", "semitone-up", at(11), "@grace(1, {#1 n1}, side=pre)"],
    ] as const) {
        const before = midis(carry + source);
        const result = transformed(carry + source, operation, ranges);
        equal(result, carry + expected, source);
        const after = midis(result);
        const changed = before.filter((midi, index) => after[index] !== midi);
        equal(changed.length, ranges ? 1 : before.length, `${source} 只改变选中音`);
    }
    const apply = (source: string, ranges?: SourceSpan[]) =>
        applySourceEdits(source, transformNotes(lowerScore(source), "semitone-up", ranges));
    expectDiagnostic(() => apply(`${carry}1 1`), "E_NOTE_TRANSFORM");
    equal(apply(`${carry}C4 C4`, at(0, 2)), `${carry}C#4 C4`, "只有字母音名时不需要 relower");
    equal(apply("1 1"), "#1 #1", "默认关闭时不需要 relower");
});

test("carry、force 为 false 时去糖后显式保留，避免继承外层的 true", () => {
    const note = (source: string) => compileScore(source).ast.content.find(node => node instanceof NoteNode)!;
    for (const flag of ["carry", "force"] as const) {
        const set = `@set(note.${flag}=true) `;
        const text = note(`${set}@n(1, ${flag}=false)`).toString();
        match(text, new RegExp(`${flag}=false`));
        equal(note(set + text)[flag], false);
    }
    doesNotMatch(note("@n(1)").toString(), /carry|force/);
    equal(note(note("C4!").toString()).force, true, "! 去糖为 force=true");
});

test("force / !：强制显示实际生效的变音号，不改变音高", () => {
    const shown = (source: string) => writtenNotes(source)
        .map(note => `${note.displayAcc ?? note.acc}${note.name}:${note.resolvedMidi}`);
    deepEqual(shown("C4! C#4! #1! 1! 0! 8! 9!"), ["n1:60", "#1:61", "#1:61", "n1:60", "0:null", "8:null", "9:null"]);
    deepEqual(shown(`${carry}C#4 C#4! C4! C4`), ["#1:61", "#1:61", "n1:60", "1:60"]);
    deepEqual(shown(`${carry}#1 1! 1 | 1!`), ["#1:61", "#1:61", "1:61", "n1:60"]);
    deepEqual(shown("1#,! 6#!3 C!4"), ["#1:49", "#6:70", "3:64", "n1:60", "4:65"], "! 只能写在音名末尾");
    deepEqual(shown('@n("C#4!") @n(C!, #, 4) @n(1, #, 0, #000, true) {@set(note.force=true) C4 @n(1, force=false)} C4'),
        ["#1:61", "#1:61", "#1:61", "n1:60", "1:60", "1:60"]);
    expectCompileError("@n(C!, force=false)", "E_NOTE_FORCE_CONFLICT");
    expectCompileError('@n(C!, "", 4, #000, false)', "E_NOTE_FORCE_CONFLICT");

    equal(transformed("C#4 C4! D4!", "to-relative"), "#1 n1! n2!");
    equal(transformed(`${carry}1 1!`, "semitone-up", [{ start: carry.length, end: carry.length + 1 }]), `${carry}#1 n1!`);
    equal(transformed('@n("1!") @n(1!, #)', "semitone-up"), '@n("#1!") @n(2!, "")');
    equal(transformed("@n(C, force=true) {@set(note.force=true) C4}", "to-relative"),
        "@n(n1, force=true) {@set(note.force=true) n1}", "force 实参和 @set 不改写");
    // 具名空值 reset 作为胜出槽位参与改写，不误改先前已被覆盖的同名实参
    const rewritten = transformed("@note(C, octave=5, octave=)", "semitone-down");
    equal(rewritten, "@note(B, octave=5, octave=3)");
    deepEqual(shown(rewritten), ["7:59"]);
});
