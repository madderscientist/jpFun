import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { MERGE_KEY_ANCHOR, MERGE_KEY_DEFAULT } from "../src/functions/temporal.js";
import type { FoldTemporal } from "../src/functions/up/index.js";
import type { LayoutHost } from "../src/layout/types.js";
import {
    anchorX, assert, assertNear, astNodes, axisY, commandsOfKind, compileValid, expectCompileError, expectLoweringError,
    firstRegion, layoutOf, lower, nearly, notesOf, parse, pitchesOf, recordCommands,
} from "./helpers.js";

const chordOf = (source: string) => lower(source).columns[0][0] as FoldTemporal;
const memberHosts = (host: LayoutHost) => host.members!.map(member => member.host);

/** 先序遍历 AST，返回第一个满足条件的函数调用节点 */
function findFunction(source: string, match: (node: ASTFunctionNode) => boolean) {
    return astNodes(parse(source)).find((node): node is ASTFunctionNode => node instanceof ASTFunctionNode && match(node));
}

/** 谱面上从高到低的数字顺序；y 越小越靠上 */
const stackOrder = (source: string) => commandsOfKind(source, "text")
    .sort((a, b) => a.y - b.y)
    .map(command => command.text)
    .join("");

/** 逐位比较两份源码画出的文字位置 */
const glyphPositions = (source: string) => commandsOfKind(source, "text")
    .map(command => `${command.text}@${command.y.toFixed(4)}`)
    .join(" ");

test("up 成员不占全局列，共享和弦的时间位置与轨道", () => {
    const loweredUp = lower(`@up(1, #3', @text("上层")) 4`);
    const upTemporal = loweredUp.columns[0][0] as FoldTemporal;
    strictEqual(loweredUp.columns.length, 2);
    strictEqual(upTemporal.members.length, 3);
    assert(upTemporal.T.equals(1), "up duration must come from its first member");
    assert(loweredUp.columns[1][0].t.equals(1), "the event after up must start after the first member duration");
    assert(upTemporal.members.every(member => member.t.equals(upTemporal.t) && member.track === upTemporal.track),
        "up members must share the outer temporal time position and track");
});

test("折叠体随提供时值的成员合列，全为零时长时沿用宿主的合列键", () => {
    for (const note of ["2^|", '2 _ {"A" |}', "@up(|, 2)", "@up(@meter(2,4), 2)"]) {
        const { columns } = lower(`@stack({${note} 3}, {5 6})`);
        deepStrictEqual(columns.map(column => column.length), [2, 2], note);
    }
    strictEqual(chordOf('| ^ "A"').mergeKey, MERGE_KEY_ANCHOR);
    const tempo = chordOf("@tempo(90) ^ |");
    strictEqual(tempo.mergeKey, tempo.members[0].mergeKey);
});

test("折叠行校验内容和时值", () => {
    for (const row of ["{}", "{1 2}", "{3 @rest()}", "@program(1)", "@stack(@key(C),@tempo(90))", '{"A" @br() "B"}']) {
        expectLoweringError(`@meter(3,4) @up(1, ${row})`, "E_UP_INVALID_CHILD");
    }
    expectLoweringError("@head(center=@voice({},A)^2)", "E_HEAD_NONZERO_DURATION");
});

test("同行按有时值的元素或首项对齐，整行紧排，减时线跟随宿主音符", () => {
    const { layout, lowering } = compileValid('{"(" 1/ ")"} ^ { @tempo(42) " 向往" } _ 3 2/');
    const [base, top, bottom] = memberHosts(layout.hosts[0]);
    const [left, note, right] = memberHosts(base);
    const [tempo, text] = memberHosts(top);
    for (const item of [note, tempo, bottom]) assertNear(anchorX(item), anchorX(layout.hosts[0]));
    for (const [a, b] of [[left, note], [note, right], [tempo, text]]) {
        assertNear(axisY(a), axisY(b));
        assertNear(a.box.x + a.box.w, b.box.x);
    }
    assertNear(commandsOfKind(layout, "rect")[0].x, note.box.x);
    assert(layout.hosts[1].node.t.equals(1, 2));
    deepStrictEqual(notesOf(lowering).map(n => n.bpm), [42, 42, 42]);
    const framed = layoutOf('1 _ {"前" @box({"框" "字"},width=80px,padding=3px,stroke=2px) "后"}');
    const frame = firstRegion(framed, "box");
    assertNear(frame.w, 88);
    assertNear(commandsOfKind(framed, "text").find(c => c.text === "框")!.x, frame.x + 4, "定宽框把余宽分配到字间");
});

test("附属记号同行从左到右，先于和弦起音，纯记号宿主行最后生效", () => {
    deepStrictEqual(notesOf("@up({@tempo(90) 1}, 3)").map(n => n.bpm), [90, 90]);
    deepStrictEqual(notesOf("1 ^ {$p 3 $f} _ 5").map(n => n.velocity), [96, 96, 96]);
    deepStrictEqual(notesOf("1 ^ {3 $accent} _ 5 2").map(n => n.velocity), [100, 100, 100, 80]);
    deepStrictEqual(notesOf("@up({$p $f}, 1) 2").map(n => n.velocity), [80, 96]);
});

test("折叠小节线保留宿主的横向间距和防压缩规则", () => {
    const wrappers = [
        (bar: string) => `${bar}_$DC`,
        (bar: string) => `${bar}^$DC`,
        (bar: string) => `${bar}_"A"`,
        (bar: string) => `@down({@up(${bar}, "A")}, $DC)`,
    ];
    for (const page of ["", "@page(width=200px) "]) {
        const ending = layoutOf(page + "1 2 | 3 4 ||");
        const adjacent = layoutOf(page + "1 2 || | 3 4 ||");
        const compare = (expected: typeof ending, folded: string) => {
            const source = page + folded;
            const actual = layoutOf(source);
            strictEqual(actual.hosts.length, expected.hosts.length, source);
            actual.hosts.forEach(({ box }, index) => {
                const before = expected.hosts[index].box;
                assertNear(box.x, before.x, source);
                assertNear(box.w, before.w, source);
                assertNear(box.anchor, before.anchor, source);
            });
            const beforeBars = commandsOfKind(expected, "rect");
            const afterBars = commandsOfKind(actual, "rect");
            strictEqual(afterBars.length, beforeBars.length, source);
            afterBars.forEach((bar, index) => assertNear(bar.x, beforeBars[index].x, source));
        };
        for (const wrap of wrappers) {
            compare(ending, `1 2 | 3 4 ${wrap("||")}`);
            compare(adjacent, `1 2 ${wrap("||")} | 3 4 ||`);
            compare(adjacent, `1 2 || ${wrap("|")} 3 4 ||`);
            compare(adjacent, `1 2 ${wrap("||")} ${wrap("|")} 3 4 ||`);
        }
    }
});

test("up 成员标签与整体标签保持各自的 AST 承载者", () => {
    const labeled = (source: string) => findFunction(source, node => node.label === "x");
    strictEqual(labeled(`{1@x}^{@1(C4)}`)?.callName, "note");
    strictEqual(labeled(`{1^@1(C4)}@x`)?.callName, "up");
    strictEqual(labeled(`{@1(C4)^@tempo(94)}@x`), undefined);
});

test("堆叠成员共享第一个成员的时值，零时长成员保持 0", () => {
    // 后写的更长成员也要被拉回第一个成员的时值
    for (const [source, duration] of [[`@up(1., 3)`, 1.5], [`@up(1, 3.)`, 1]] as const) {
        const chord = chordOf(source);
        assert(chord.T.equals(duration) && chord.members.every(member => member.T.equals(duration)),
            `${source}: up members must adopt the first member duration`);
    }
    const [lead, mark] = chordOf(`@up(1., @text("cresc."))`).members;
    assert(lead.T.equals(3, 2) && mark.T.isZero(),
        "a zero-duration up member must stay at zero");
});

test("up 内外的减时与附点修饰都由提供时值的成员承担", () => {
    // 修饰语义留在折叠体上，由排版交还给提供时值的成员绘制
    const dividedChord = chordOf(`@div(@up(@div(1, 1), 3), 1)`);
    assert(dividedChord.T.equals(1, 4) && dividedChord.addon?.["@div"] === 2
        && dividedChord.members.every(member => member.addon === undefined),
    "modifiers inside and outside up must accumulate on the chord itself");
    for (const source of [`{1^2}.`, `{1_2}.`, `{1.^2}`]) {
        const chord = chordOf(source);
        assert(chord.T.equals(3, 2) && chord.addon?.["@dot"] === 1,
            `${source} must apply one dot to the folded event`);
        assert(chord.members.every(member => member.T.equals(3, 2)),
            `${source} must synchronize the dotted duration to every rhythmic member`);
    }
    strictEqual(commandsOfKind(`{1^2}.`, "circle").length, 1);
    expectLoweringError(`{1 2}.`, "E_DOT_INVALID_CONTENT");
});

test("首行只含文字时，基线跟随文字，附点和减时线跟随音符", () => {
    const { layout, lowering } = compileValid('@down("A", 1/.). 2');
    const chord = layout.hosts[0];
    const [text, note] = memberHosts(chord);
    assertNear(axisY(chord), axisY(text));
    assert(lowering.columns[1].t.equals(7, 8));
    const dots = commandsOfKind(layout, "circle");
    strictEqual(dots.length, 2);
    for (const dot of dots) assertNear(dot.cy, note.box.y + note.ports["dot"].y);

    const [line] = commandsOfKind(layout, "rect");
    assertNear(line.x, note.box.x);
    assert(line.y > axisY(note));
});

test("和弦的减时线交还给代表成员，落在数字与下八度点之间", () => {
    const commands = recordCommands(`1,,,/^3`);
    const dots = commands.filter(command => command.kind === "circle");
    const lines = commands.filter(command => command.kind === "rect");
    strictEqual(dots.length, 3);
    strictEqual(lines.length, 1);
    const [line] = lines;
    assert(line.y + line.h / 2 < Math.min(...dots.map(dot => dot.cy)), "减时线应落在数字与下八度点之间");
});

test("up 自己完成成员的堆叠定位与绘制", () => {
    const chord = layoutOf(`1 @up(3, 5) 2`);
    const [chordLow, chordHigh] = memberHosts(chord.hosts[1]);
    strictEqual(chord.hosts.length, 3);
    assertNear(axisY(chordLow), axisY(chord.hosts[0]), "the first up member must sit on the track baseline");
    assert(chordHigh.box.y + chordHigh.box.h <= chordLow.box.y, "later up members must stack above the previous one");
    assertNear(anchorX(chordLow), anchorX(chordHigh), "up members must share one horizontal anchor");
    strictEqual(commandsOfKind(chord, "text").length, 4);
});

test("大括号阻断展平，内层 up 整体折叠成外层的一个成员", () => {
    const nested = memberHosts(layoutOf("@up({@up(1,3)}, 5)").hosts[0]);
    strictEqual(nested.length, 2);
    strictEqual(memberHosts(nested[0]).length, 2);
    assert(glyphPositions(`@up({@up(1,3)}, 5)`) === glyphPositions(`@up(1,3,5)`),
        "a nested up must render exactly like the flattened chord");
    assert(glyphPositions(`@up(@up(1,3), 5)`) === glyphPositions(`1^3^5`),
        "an unbraced inner up must flatten just like the ^ sugar");
});

test("叠在音符上方的状态标记传出和弦，但不撑宽横向占位", () => {
    const markedTempo = layoutOf(`1 ^ @tempo(150) 1`);
    const markedChord = markedTempo.hosts[0];
    const [markedLead] = memberHosts(markedChord);
    assert(notesOf(`1 ^ @tempo(150) 1`).every(note => note.bpm === 150),
        "a tempo stacked by ^ must reach the following notes");
    assert(markedChord.node.mergeKey === MERGE_KEY_DEFAULT, "a folded member's own merge group must not leak to the chord");
    assert(nearly(markedChord.box.w, markedLead.box.w)
        && nearly(markedTempo.hosts[1].box.x, layoutOf(`1 1`).hosts[1].box.x),
    "only the lead member decides the chord's horizontal footprint, so a wide upper mark must not push the next note away");

    deepStrictEqual(pitchesOf("1 ^ @1(F#) 1"), [66, 66]);

    assert(notesOf(`@tempo(60) @tempo(150) > 1 1`).every(note => note.bpm === 150),
        "a tempo written inside a grace must escape the composite too");
});

test("_ 把成员叠到宿主下方，^ 叠到上方", () => {
    assert(stackOrder(`1 ^ 3`) === "31", "^ 必须把后写的成员放在宿主上方");
    assert(stackOrder(`1 _ 3`) === "13", "_ 必须把后写的成员放在宿主下方");
    assert(glyphPositions(`1 _ 3`) === glyphPositions(`@down(1, 3)`),
        "_ 语法糖必须与 @down 显式调用逐位一致");
    // 宿主留在轨道基线上，所以只向下堆叠时视觉轴不会被抬高
    const upward = layoutOf(`1 ^ 3`).hosts[0];
    const downward = layoutOf(`1 _ 3`).hosts[0];
    assertNear(upward.box.h, downward.box.h, "两个方向撑开的总高度必须相同");
    assert(downward.box.visualAxis < upward.box.visualAxis,
        "向下堆叠不得抬高视觉轴，否则宿主会离开轨道基线");
});

test("^ 与 _ 混写时全部绑到同一个宿主，像 LaTeX 上下标", () => {
    // 1 是基，2 和 4 是上标，3 和 5 是下标；写成嵌套或链式必须完全一致
    assert(stackOrder(`1^2_3^4_5`) === "42135",
        "混写的上下标必须全部绑到第一个宿主，而不是逐层嵌套");
    assert(glyphPositions(`1^2_3^4_5`) === glyphPositions(`@down(@up(1, 2, 4), 3, 5)`),
        "链式混写必须等价于按方向分组的显式调用");
    // 方向不会串：反过来写只是交换上下标
    assert(stackOrder(`1 _ 3 ^ 5`) === "513", "先写下标再写上标必须仍然绑到同一个宿主");
});

test("混写折叠体的 toString 是可解析的等价写法", () => {
    const foldNode = (source: string) => findFunction(source, node => node.callName === "up" || node.callName === "down");
    // hover 的「替换」按钮直接用这段文本改写源码，写不出来就会生成非法代码
    const source = `1^2_3^4_5`;
    const desugared = foldNode(source)!.toString(source);
    assert(desugared.startsWith("@down(@up("), `混写必须输出嵌套形式，实际是 ${desugared}`);
    assert(glyphPositions(desugared) === glyphPositions(source),
        "替换成去糖写法之后谱面必须逐位不变");
    assert(foldNode(`1 ^ 3`)!.toString(`1 ^ 3`).startsWith("@up("),
        "纯向上的折叠体仍然输出 @up(...)");
});

test("up 和 down 支持 gap 参数与 @set 设置，并校验非负长度", () => {
    const gapsOf = (source: string) => {
        const members = memberHosts(layoutOf(source).hosts[0]);
        return members.slice(1).map((m, i) => {
            const ref = members[i].box.y < members[0].box.y && m.box.y > members[0].box.y ? members[0] : members[i];
            return ref.box.y >= m.box.y ? ref.box.y - (m.box.y + m.box.h) : m.box.y - (ref.box.y + ref.box.h);
        });
    };
    for (const [source, expected] of [
        [`1 ^ 3`, [18 * 0.12]],
        [`@up(1, 3, gap=10px)`, [10]],
        [`@down(1, 3, gap=8px)`, [8]],
        [`@set(up.gap=12px) 1 ^ 3`, [12]],
        [`@set(down.gap=9px) 1 _ 3 _ 5`, [9, 9]],
        [`@set(up.gap=12px, down.gap=9px) 1 ^ 3 _ 5`, [12, 9]],
        [`@set(up.gap=12px, down.gap=9px) 1 _ 5 ^ 3`, [12, 9]],
        [`@down(@up(1, 3, gap=12px), 5, gap=9px)`, [12, 9]],
        [`@up(@down(1, 5, gap=9px), 3, gap=12px)`, [12, 9]],
        [`@up(1, @up(3, 5, gap=20px), gap=10px)`, [10, 20]],
        [`@up(@up(1, 3, gap=10px), 5, gap=20px)`, [10, 20]],
    ] as const) {
        const actual = gapsOf(source);
        assert(actual.every((v, i) => nearly(v, expected[i])), `${source}: ${actual} vs ${expected}`);
        const roundtrip = parse(source).content.at(-1)!.toString(source);
        assert(glyphPositions(roundtrip) === glyphPositions(source), `${source} -> ${roundtrip}`);
    }
    expectCompileError(`@up(1, 3, gap=-1px)`, "E_INVALID_FOLD_GAP");
    expectCompileError(`@down(1, 3, gap=-1px)`, "E_INVALID_FOLD_GAP");
});

test("折叠体先播附属成员、最后播宿主，与画在上下哪一侧无关", () => {
    for (const [source, velocity] of [
        ["1 _ $accent", 100], ["$accent ^ 1", 80],
        ["1 _ $p", 49], ["$p _ 1", 80],
        ["1 _ $p ^ $f", 96],
    ] as const) {
        strictEqual(notesOf(source)[0].velocity, velocity, source);
    }
});

test("和弦的记号与设置作用到上下两侧所有音，与成员写在哪一侧无关", () => {
    for (const source of ["1 _ 5, ^ $p", "1 ^ $p _ 5,", "1 ^ 3 _ $p", "1 _ $p ^ 5"]) {
        const notes = notesOf(source);
        assert(notes.length > 0 && notes.every(note => note.velocity === 49), source);
    }
    for (const source of ["3 ^ 5 _ 1 ^ $accent", "3 ^ 5 ^ 1 ^ $accent"]) {
        const notes = notesOf(source);
        deepStrictEqual(notes.map(note => note.midi).sort((a, b) => a - b), [60, 64, 67], source);
        assert(notes.every(note => note.velocity === 100), source);
    }
    // @key 在下方音之前固化，D 调的 5, 是 A3
    strictEqual(Math.min(...pitchesOf("1 _ 5, ^ @key(D4) 1")), 57);
});
