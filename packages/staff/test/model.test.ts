import { deepStrictEqual, ok } from "node:assert/strict";
import { test } from "node:test";

import { compileScore, RestNode } from "jpfun";

import { staff } from "../src/index.js";
import { buildModel, type Body, type Chord } from "../src/model.js";

function compile(source: string) {
    const { lowering, layout } = compileScore(source, { notation: staff });
    deepStrictEqual(layout.diagnostics, [], source);
    return { lowering, model: buildModel(lowering, layout.lineOf) };
}

/** 列上节点的刻印内容，按时间顺序 */
function bodiesOf(source: string): Body[] {
    const { lowering, model } = compile(source);
    return lowering.columns.flat().flatMap(node => model.items.get(node)?.body ?? []);
}
const chordsOf = (source: string) => bodiesOf(source).filter((body): body is Chord => body.kind === "chord");
/** 每个和弦的 [谱面位置, 升降, 写出的升降] */
const spelled = (source: string) => chordsOf(source).map(chord => chord.heads.map(head => [head.position, head.alter, head.accidental]));
const durations = (bodies: Body[]) => bodies.map(body => body.kind === "chord" || body.kind === "rest" ? body.duration : body.kind);

test("数字音名按调号拼写，字母音名保留原字母", () => {
    deepStrictEqual(spelled("#4 Gb4"), [[[-3, 1, 1]], [[-2, -1, -1]]]);
});

test("超过七个升降号的调换成等音调，数字音名随之换字母", () => {
    deepStrictEqual(compile("@key(A#) 1").model.prefixes.get(0)?.fifths, -2);
    deepStrictEqual(spelled("@key(A#) 1"), [[[0, -1, undefined]]]);
});

test("各声部的调号变更各自写出，谱表之外的拍号变更从下一行行首生效", () => {
    const { model } = compile("@voices(@voice({1 2 | @key(G) 3 4}), @voice({5 6 | @key(G) 7 1}))");
    deepStrictEqual([...model.items.values()].flatMap(item => item.change ?? []), Array(2).fill({ key: { from: 0, to: 1 } }));
    const { prefixes } = compile("@voices(@voice({1 2}), @voice({3 4})) @meter(3,4) @br() @voices(@voice({1 2 3}), @voice({3 4 5}))").model;
    deepStrictEqual(prefixes.get(1)?.meter, { numerator: 3, denominator: 4 });
    // 行首同一列里各声部的拍号只进行首记号
    const same = compile("@voices(@voice(1 ^ @meter(1,4)), @voice(2 ^ @meter(1,4)))").model;
    deepStrictEqual([same.prefixes.get(0)?.meter, [...same.items.values()].some(item => item.change)], [{ numerator: 1, denominator: 4 }, false]);
    // 尚未写出的调号不影响升降号
    const shown = spelled("@voices(@voice({1 2}), @voice({3 4})) @key(G) @voices(@voice({7 1'}), @voice({7 1'}))");
    deepStrictEqual(shown.slice(4).map(([[, , accidental]]) => accidental), [1, 1, undefined, undefined]);
});

test("临时记号作用到小节末，被改变的音要写还原号，force 总是写出", () => {
    const shown = spelled("#1 1 n1 1! | 1").map(([[, , accidental]]) => accidental);
    deepStrictEqual(shown, [1, 0, undefined, 0, undefined]);
    // 没有写出的调号变更不清除临时记号；延音线的后继也照样写出 force
    deepStrictEqual(spelled("#1 @key(C) 1").map(([[, , accidental]]) => accidental), [1, 0]);
    deepStrictEqual(spelled("1 | 1! @tie()").map(([[, , accidental]]) => accidental), [undefined, 0]);
    // 超过两个的升降照实记录，非整数八度不画音高
    deepStrictEqual(spelled("@key(G) ##7 @note(1, octave=1/7)"), [[[4, 3, 3]], [[0, undefined, undefined]]]);
});

test("增时线并入附点音符，跨行的部分拆开并以延音线相连", () => {
    deepStrictEqual(durations(chordsOf("1 - - 2")), [{ log: 1, dots: 1 }, { log: 0, dots: 0 }]);
    deepStrictEqual(compile("1 - @br() - -").model.ties.get(null)?.length, 1);
    deepStrictEqual(durations(chordsOf("1 - @br() - -")), [{ log: 1, dots: 0 }, { log: 1, dots: 0 }]);
    // 隔着空白的增时线不延续前一个音；换拍也切断合并
    deepStrictEqual(durations(chordsOf("@voices(@voice({1}, A), @voice({2 3}, B)) @voices(@voice({-}, A), @voice({4}, B))")),
        Array(4).fill({ log: 0, dots: 0 }));
    deepStrictEqual(durations(chordsOf("@meter(1,4) 1 @meter(2,4) - -")), [{ log: 0, dots: 0 }, { log: 1, dots: 0 }]);
});

test("整小节休止不写时值，多小节休止保留小节数", () => {
    deepStrictEqual(durations(bodiesOf("@meter(3,4) 0 - - | 0 0 0")), [
        undefined, "bar", { log: 0, dots: 0 }, { log: 0, dots: 0 }, { log: 0, dots: 0 },
    ]);
    const rest = bodiesOf("@meter(4,4) 1 - - - | @rest(4) | 1 - - -").find(body => body.kind === "multirest");
    deepStrictEqual(rest?.kind === "multirest" && rest.count, 4);
    // 书写时值写满一小节的连音休止实际只占两拍；写不成单个音符的整小节休止仍是全休止
    deepStrictEqual(durations(bodiesOf("@meter(3,4) @tuplet({0 - -}, 2) 1"))[0], { log: 1, dots: 1 });
    deepStrictEqual(durations(bodiesOf("@meter(5,4) 0 - - - -")), [undefined]);
    // 跨小节线的休止逐小节判定
    deepStrictEqual(durations(bodiesOf("@meter(2,4) 0 - | - - |")), [undefined, "bar", undefined, "bar"]);
});

test("连音只缩放实际时值，书写时值与连梁照旧", () => {
    deepStrictEqual(durations(chordsOf("@tuplet({1/ 2/ 3/}, 2)")), Array(3).fill({ log: -1, dots: 0 }));
    deepStrictEqual([...compile("@tuplet({1/ 2/ 3/}, 2)").model.beams.values()].flat().map(group => group.length), [3]);
    // 连音内外、相邻两个连音之间的书写时值不合并
    deepStrictEqual(durations(chordsOf("1/ @tuplet({-/ 2/ 3/}, 2)")), Array(4).fill({ log: -1, dots: 0 }));
    deepStrictEqual(durations(chordsOf("@tuplet({1/ 2/ 3/}, 2) @tuplet({-/ 4/ 5/}, 2)")), Array(6).fill({ log: -1, dots: 0 }));
});

test("连梁沿用简谱分组，组内符干同向；低音符干朝上，高音朝下", () => {
    const { model } = compile("1/ 2/ 3/ 4/ 1''/ 2''/");
    const down = (node: Parameters<typeof model.items.get>[0]) => (model.items.get(node)!.body as Chord).down;
    deepStrictEqual([...model.beams.values()].flat().map(group => group.map(down)), [[false, false], [false, false], [true, true]]);
    // 并入前一个音的增时线不打断连梁
    deepStrictEqual([...compile("1// -// 2// 3//").model.beams.values()].flat().map(group => group.length), [3]);
});

test("同音的连音线是延音线，不同音的是圆滑线", () => {
    const { model } = compile("1@a 1@b @tie(a,b) 2@c 3@d @tie(c,d)");
    const count = (map: ReadonlyMap<unknown, readonly unknown[]>) => [...map.values()].flat().length;
    deepStrictEqual([count(model.ties), count(model.slurs), model.ties.has(null)], [1, 1, false]);
    // 同音但不相接的是圆滑线；倒写端点的圆滑线按时间排序
    const apart = compile("@voices(@voice({1@a}, A), @voice({2 3}, B)) @voices(@voice({1@b}, A), @voice({4}, B)) @tie(a,b)").model;
    deepStrictEqual([count(apart.ties), count(apart.slurs)], [0, 1]);
    const reversed = compile("1@a 2@b 3@c @tie(c,b,a)").model;
    deepStrictEqual([...reversed.slurs.values()].flat().map(({ from, to }) => [from.t.toNumber(), to.t.toNumber()]), [[0, 2]]);
    deepStrictEqual(count(compile("1@a 1@b 1@c @tie(c,b,a)").model.ties), 2);
});

test("连音线逐段判定：增时线端点、和弦里的单个音、共用端点的延音线与圆滑线互不干扰", () => {
    const tied = (source: string) => {
        const { model } = compile(source);
        return [[...model.ties.values()].flat().map(tie => tie.heads), [...model.slurs.values()].flat().length];
    };
    deepStrictEqual(tied("1 - | 1 @tie()"), [[[0]], 0]);
    deepStrictEqual(tied("1@a ^ 3 1@b ^ 3 @tie(a, b)"), [[[0]], 0]);
    deepStrictEqual(tied("1@a ^ 3@c 1@b ^ 5@d @tie(a, b) @tie(c, d)"), [[[0]], 1]);
    deepStrictEqual(spelled("#1 - | #1 @tie()").map(([[, , accidental]]) => accidental), [1, undefined]);
});

test("@voices 的成员各成谱表，@stack 的分支画进宿主的谱表；低声部用低音谱号", () => {
    const { lowering, model: { staffOf } } = compile("@voices(@voice({1 2 & 5 6}), @voice({1,, 5,,}))");
    const staves = new Set(lowering.columns.flat().flatMap(node => staffOf(node.track) ?? []));
    deepStrictEqual([...staves].map(({ clef, voices }) => [clef, voices.length]), [["treble", 2], ["bass", 1]]);
    const rest = compile("@meter(4,4) @rest(1)");
    deepStrictEqual(rest.model.staffOf(rest.lowering.columns.flat().find(node => node.ast instanceof RestNode)!.track)?.clef, "treble");
    // 没有声音的分支不画五线谱，它的调号变更不改本谱表上写出的调号
    deepStrictEqual(spelled("1 @stack({1 2}, {@key(G)}) 7").at(-1), [[4, 1, 1]]);
});

test("同一谱表的声部同时发声时才分声部：与序号更小的声部同时发声的在下方，同时起音的上下两方互相记下", () => {
    const voiced = (source: string) => chordsOf(source).map(({ voice, down, beside }) => [voice, down, !!beside]);
    deepStrictEqual(voiced("@stack({1' 2' 3' 4'}, {5 6})"),
        [[0, false, true], [1, true, true], [0, false, true], [1, true, true], [undefined, true, false], [undefined, true, false]]);
    // 角色看同时发声的对方：中间的声部先在下方，后在上方；角色改变处断开连梁
    deepStrictEqual(voiced("@stack({5}, {1 @stack({4}, {3})})").map(([voice]) => voice), [0, 1, 0, 1]);
    deepStrictEqual(voiced("@stack({5/}, {1/ @stack({4/}, {3/})})").map(([voice, down]) => [voice, down]), [[0, false], [1, true], [0, false], [1, true]]);
    // 同时发声的声部各自对照此前的临时记号
    deepStrictEqual(["@stack({4}, {#4})", "@stack({#4}, {#4}) 4"].map(source => spelled(source).map(([[, , accidental]]) => accidental)),
        [[undefined, 1], [1, 1, 0]]);
    // 几个声部同时的多小节休止只写一个
    deepStrictEqual(bodiesOf("@meter(4,4) | @stack({@rest(3)}, {@rest(2)}) |").filter(body => body.kind === "multirest").length, 1);
    // 休止符按声部上下错开，并记下要让开的符头
    deepStrictEqual(bodiesOf("@stack({0 1}, {5 0})").map(body => body.kind === "rest" ? [body.voice, body.avoid] : body.kind),
        [[0, -2], "chord", "chord", [1, -6]]);
    // 各声部的小节线合成一条，反复记号取并；倚音内的小节线不合并
    const bars = (source: string) => [...compile(source).model.items.values()].flatMap(({ body }) => body?.kind === "bar" ? [body.type] : []);
    deepStrictEqual([bars("{1 2 | 3} & {5 6 | 7}"), bars("@stack({1 2 |:}, {3 4 :|})"), bars("@grace(1, {2 | 3 | 4})")], [[0], [5], [0, 0]]);
});

test("倚音随宿主归入谱表，按字号缩小，符干朝上并自成连梁", () => {
    const gracesOf = (source: string) => [...compile(source).model.items.values()].flatMap(({ body }) => body?.kind === "chord" && body.grace ? [body] : []);
    deepStrictEqual(gracesOf("@grace(1''', {2'''/ 3'''/})").map(chord => [chord.scale, chord.down, !!chord.beam]), [[0.7, false, true], [0.7, false, true]]);
    // 倚音的宿主自己带倚音时仍是倚音；倚音里的声部也随宿主
    deepStrictEqual([gracesOf("@grace(1, @grace(2, 3))").length, gracesOf("{@voices(@voice({1 2}), @voice({3 4}))}>5").length], [2, 4]);
    // 倚音之间按局部时间相接：增时线合并，同音的连音线是延音线，倒写的端点按书写先后
    deepStrictEqual(gracesOf("@grace(1, {2 -})").map(chord => chord.duration), [{ log: 0, dots: 0 }]);
    const tied = compile("@grace(1, {2 2 @tie()})").model;
    deepStrictEqual([[...tied.ties.values()].flat().length, tied.slurs.size], [1, 0]);
    const { model } = compile("@grace(1, {2@a 3@b @tie(b, a)})");
    const [slur] = [...model.slurs.values()].flat();
    deepStrictEqual([slur.from, slur.to].map(node => (model.items.get(node)!.body as Chord).heads[0].position), [-5, -4]);
});

test("折叠体包住的倚音、琶音与和弦照常刻印，折叠体自己的音并入其中的和弦", () => {
    const heads = (source: string) => [...compile(source).model.items.values()].flatMap(({ body }) => body?.kind === "chord" ? [body.heads.length] : []);
    deepStrictEqual(heads("@grace(2, 3) _ $p"), [1, 1]);
    deepStrictEqual(heads("@arp({1 ^ 3 ^ 5}) _ $f"), [3]);
    deepStrictEqual(heads("{1 ^ 3} _ $p"), [2]);
    deepStrictEqual(heads("1 ^ @grace(2, 3)"), [1, 2]);
    deepStrictEqual(heads("1 ^ @arp({2 ^ 3})"), [3]);
});

test("宿主承载不了和弦（如文字）的倚音照常刻出倚音，和弦归折叠体", () => {
    for (const source of ['@grace("T",1)^2', '2^@grace("T",1)', '@up(@grace(@text(X),1),3)']) {
        const { lowering, model } = compile(source);
        const owners = [...model.items].flatMap(([node, { body }]) => body?.kind === "chord" ? [[node.ast.constructor.name, body.heads.length]] : []);
        // 倚音一个音，外层和弦一个音，各有能画它的主人
        deepStrictEqual(owners.map(([, heads]) => heads), [1, 1], source);
        ok(owners.every(([kind]) => kind !== "TextNode"), `${source}: ${JSON.stringify(owners)}`);
        ok(lowering.columns.length > 0);
    }
});
