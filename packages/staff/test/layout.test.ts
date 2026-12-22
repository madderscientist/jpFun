import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { compilePlayback, compileScore, getLayoutBounds, NoteNode, paintLayout, RecordingPainter, VoiceNameTemporal, type DocumentLayoutResult, type LayoutAttachment, type LoweringResult } from "jpfun";

import { ENGRAVING } from "../src/bravura.js";
import { engrave, engravePrefix, type Ink } from "../src/engrave.js";
import { glyphPath } from "../src/glyph.js";
import { staff, staffOverJianpu } from "../src/index.js";
import { buildModel, findStaves, type Item } from "../src/model.js";
import { inkOf, type Engraved } from "../src/painters.js";

function compile(source: string) {
    const result = compileScore(source, { notation: staff });
    deepStrictEqual(result.layout.diagnostics, [], source);
    return result;
}

const notesOf = (lowering: LoweringResult) => lowering.columns.flat().filter(node => node.ast instanceof NoteNode);

const texts = (layout: DocumentLayoutResult) => {
    const painter = new RecordingPainter();
    paintLayout(layout, painter);
    return painter.commands.flatMap(command => command.kind === "text" ? [command.text] : []);
};

test("只改画谱面元素：曲头原样保留，音符、倚音与琶音不再画简谱数字", () => {
    const header = "H.signature: 1=Eb4 3/4\nH.tempo: 90\n";
    const expected = texts(compileScore(header).layout);
    ok(expected.length);
    deepStrictEqual(texts(compile(`${header}N: 1 2 3 | @grace(1, {2/ 3/}) @arp({1 ^ 3 ^ 5}) -`).layout), expected);
});

test("行首谱号、调号与拍号不与谱表上首个有内容的主体重叠，也不算进行首的框", () => {
    // 框里并入记号的调号不占列，框从首个占列的成员开始
    for (const source of ["@key(C#) @meter(4,4) #1 2 3 4", "@key(Db) @voices(@voice({b1 2}, \"S\"))", "@text(Hello) 1 2", "@box({1 2}, width=25px)", "@box({@key(C#) 1 2}, width=100px)", "@box({@key(D) @meter(3,4) 1 2}, padding=10px) 3"]) {
        const { lowering, layout } = compile(source);
        const [note] = notesOf(lowering);
        const { staffOf, prefixes } = buildModel(lowering, layout.lineOf);
        const { clef, space } = staffOf(note.track)!;
        const { fifths, meter } = prefixes.get(0)!;
        const start = layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x;
        const end = start + engravePrefix(clef, fifths, meter).right * space;
        const first = lowering.columns.flat().map(node => layout.hostOf(node)!)
            .find(host => host.box.w > 0 && staffOf(host.node.track) && !(host.node instanceof VoiceNameTemporal))!;
        ok(end <= first.box.x + 1e-6, source);
        const frame = layout.attachments.find(attachment => attachment.kind === "box")?.regions[0];
        ok(!frame || end <= frame.x + 1e-6, source);
    }
});

test("并入行首记号的调号与拍号没有自己的主体：不画、不占列也不占行，去掉它们排版完全相同", () => {
    const placed = (source: string) => {
        const { lowering, layout } = compile(source);
        const hosts = lowering.columns.flat().filter(node => node.visual && node.kind !== "key" && node.kind !== "meter").map(node => layout.hostOf(node)!.box);
        const regions = layout.attachments.map(({ kind, regions }) => [kind, regions.map(({ x, y, w, h, line }) => [x, y, w, h, line])]);
        return { hosts: hosts.map(({ x, y }) => [x, y]), regions, texts: texts(layout) };
    };
    const body = "1 2 3 | 4 5 6 | 1 2 3 | 4 5 6 |";
    const fill = "@page(width=650px, fillratio=0.3) ";
    for (const [plain, keyed] of [
        // 写在声部名之后与写在声部外的同处；撑满、受压时其余各列也不变
        [`@key(Db) @meter(3,4) @voice({${body}}, S)`, `@voice({@key(Db) @meter(3,4) ${body}}, S)`],
        [`${fill}@key(Db) @meter(3,4) @voice({${body}}, S)`, `${fill}@voice({@key(Db) @meter(3,4) ${body}}, S)`],
        ["@page(width=180px) \"Intro\" 1 2 3 4 5 6", "@page(width=180px) \"Intro\" @key(C) 1 2 3 4 5 6"],
        // 两声部各轨的占用照常错开；定宽框只按占列的成员居中
        ["@voices(@voice({@text(XX) 1}),@voice({@text(X) #4}))", "@voices(@voice({@text(XX) @key(C) 1}),@voice({@text(X) #4}))"],
        ["@box({@text(A)},width=75px,padding=0px,stroke=0px) 1", "@box({@text(A) @key(C)},width=75px,padding=0px,stroke=0px) 1"],
        // 只剩并入记号的轨不多画一套谱表，行首小节号仍以连谱号为准
        ["1 @br() @voices(@voice(2))", "1 @br() @key(C) @voices(@voice(2))"],
        ["@page(barNumbering=\"1\") @voices(@voice({1 |}),@voice({4 |})) @br() @voices(@voice(2),@voice(3))", "@page(barNumbering=\"1\") @voices(@voice({1 |}),@voice({4 |})) @br() @key(C) @voices(@voice(2),@voice(3))"],
    ]) deepStrictEqual(placed(keyed), placed(plain), keyed);
    // 行首记号变宽只推后谱上的内容，声部名不动，调号拍号也不画成文字
    for (const voices of [`@voice({${body}}, S)`, `@voices(@voice({${body}}, S))`, `${fill}@voice({${body}}, S)`]) {
        const plain = placed(voices), keyed = placed(voices.startsWith("@page") ? voices.replace(fill, `${fill}@key(Db) @meter(3,4) `) : `@key(Db) @meter(3,4) ${voices}`);
        deepStrictEqual(keyed.hosts[0], plain.hosts[0], voices);
        deepStrictEqual(keyed.texts, plain.texts, voices);
    }
});

test("行首记号只扣确定已付的距离：之前各列交错伸出、受压或与声部名同在框里时，首个谱上内容仍在记号之后", () => {
    const cases: [string, typeof staff][] = [
        "@stack({@text(MMMM) @text(M)},{@text(M) @text(MMMM,align=right)}) 4 2",
        "@stack({@text(MMM,align=left) 4},{@text(M) ##4}) 2",
        "@box({@text(M) @text(M) @text(M) @text(M) @text(M) @text(M) @text(M) @text(M)},width=32px,padding=0px,stroke=0px) @voices(@voice({1 2}))",
        // 止于记号缝的内框锁定的距离不再算进跨缝外框的间隔
        "@box({@box({@text(MM) @text(MM) @text(MM)},width=60px,padding=0px,stroke=0px) @voices(@voice(4))},width=100px,padding=0px,stroke=0px)",
    ].flatMap(body => [[body, staff], [body, staffOverJianpu]]);
    cases.push(["@box(@voice({@text(MMMMMMMM) @text(M)},S),width=26px,padding=0px,stroke=0px) 4 2", staffOverJianpu]);
    for (const [body, notation] of cases) {
        const source = `@key(C#) @br() ${body}`;
        const { layout } = compileScore(source, { notation });
        deepStrictEqual(layout.diagnostics, [], source);
        const [, prefix, ...inks] = layout.attachments.filter(attachment => attachment.kind === "staff").flatMap(attachment => attachment.regions.filter(region => region.line === 1));
        const notes = layout.hosts.filter(host => host.node.ast instanceof NoteNode && layout.lineOf(host.node) === 1);
        ok(prefix.x + prefix.w <= Math.min(...notes.map(host => host.box.x), ...inks.map(ink => ink.x)) + 1e-6, source);
        const widths = [...source.matchAll(/width=(\d+)px/g)].map(match => Number(match[1])).sort();
        deepStrictEqual(layout.attachments.filter(attachment => attachment.kind === "box").map(attachment => Math.round(attachment.regions[0].w)).sort(), widths, source);
    }
});

test("跨过行首记号所在空隙的定宽框把记号算进去，音符仍在记号之后", () => {
    for (const source of ["@box(@voice({1 2}, S), width=66px)"]) {
        const { lowering, layout } = compile(source);
        const [note] = notesOf(lowering);
        const { staffOf, prefixes } = buildModel(lowering, layout.lineOf);
        const { clef, space } = staffOf(note.track)!;
        const { fifths, meter } = prefixes.get(0)!;
        const start = layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x;
        const end = start + engravePrefix(clef, fifths, meter).right * space;
        const frame = layout.attachments.find(attachment => attachment.kind === "box")!.regions[0];
        ok(end <= layout.hostOf(note)!.box.x + 1e-6 && frame.x <= start + 1 && end <= frame.x + frame.w, source);
    }
});

test("止于行首记号所在空隙或从它开始的定宽框不把记号算进去", () => {
    for (const source of ["@key(C#) @br() @box({@text(A) @text(B)},width=25px) @voices(@voice({1 2}))", "@box(@voice(@key(C#),S),width=40px) 1 2"]) {
        deepStrictEqual(compile(source).layout.diagnostics, [], source);
    }
    const source = "@box({@key(C#) @meter(4,4)},width=50px) 1 2";
    const { lowering, layout } = compileScore(source, { notation: staffOverJianpu });
    const [note] = notesOf(lowering);
    const { staffOf, prefixes } = buildModel(lowering, layout.lineOf);
    const { clef, space } = staffOf(note.track)!;
    const { fifths, meter } = prefixes.get(0)!;
    const start = layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x;
    const frame = layout.attachments.find(attachment => attachment.kind === "box")!.regions[0];
    ok(Math.abs(frame.w - 51) < 1e-6 && start + engravePrefix(clef, fifths, meter).right * space <= layout.hostOf(note)!.box.x + 1e-6, source);
});

test("和弦的音符落在各自的符头上，含折叠体并入其中倚音、琶音与和弦的音", () => {
    const placed = (source: string) => {
        const { lowering, layout } = compile(source);
        const { staffOf, items } = buildModel(lowering, layout.lineOf);
        let count = 0;
        for (const [owner, { body }] of items) {
            if (body?.kind !== "chord" || body.grace) continue;
            const { box } = layout.hostOf(owner)!;
            const { space } = staffOf(owner.track)!;
            for (const { note, position } of body.heads) {
                if (note === owner) continue;
                const head = layout.hostOf(note)!.box;
                ok(head.w > 0 && Math.abs(head.y + head.h / 2 - (box.y + box.visualAxis - position / 2 * space)) < 1e-6, source);
                count++;
            }
        }
        return count;
    };
    deepStrictEqual(["1 ^ 3", "1 ^ @grace(2, 3)", "1 ^ @arp({2 ^ 3})", "{1 ^ 3} _ $p"].map(placed), [2, 1, 3, 2]);
    // 琶音隔着以和弦为主体的折叠体，也画在这个和弦上
    const paths = (source: string) => {
        const painter = new RecordingPainter();
        paintLayout(compile(source).layout, painter);
        return painter.commands.filter(command => command.kind === "path").length;
    };
    deepStrictEqual(paths("@arp({{1 ^ 3} _ $p})") - paths("{1 ^ 3} _ $p"), paths("@arp({1 ^ 3})") - paths("1 ^ 3"));
});

test("超过两个的升降接在单升降之后，128 与 256 分音符有自己的符尾与休止符", () => {
    const chord = (accidental?: number, log = 0): Item => ({
        body: { kind: "chord", heads: [{ note: undefined!, position: 0, alter: accidental ?? 0, accidental }], duration: { log, dots: 0 }, scale: 1, grace: false, down: false },
    });
    const rest = (log: number): Item => ({ body: { kind: "rest", duration: { log, dots: 0 }, hidden: false } });
    const left = (accidental: number) => engrave(chord(accidental), "treble").left;
    ok(left(3) < left(2) && left(-4) < left(-3));
    const height = (item: Item) => {
        const { top, bottom } = engrave(item, "treble");
        return bottom - top;
    };
    for (const log of [-5, -6]) ok(height(chord(undefined, log)) > height(chord(undefined, log + 1)) && height(rest(log)) > height(rest(log + 1)));
});

test("多小节休止与两侧小节线的间隙相同", () => {
    const { lowering, layout } = compile("@meter(4,4) | @rest(2) |");
    const [before, rest, after] = lowering.columns.flat().flatMap(node => layout.hostOf(node) ?? []).filter(host => host.box.w > 0).map(host => {
        const { box } = host;
        const { ink, space } = host.data as Engraved;
        return [box.x + box.anchor + ink.left * space, box.x + box.anchor + ink.right * space];
    });
    ok(Math.abs((rest[0] - before[1]) - (after[0] - rest[1])) < 1e-6);
});

test("倚音内容不能换行，与简谱相同", () => {
    throws(() => compileScore("{1 @br() 2}>3", { notation: staff }), { code: "E_GRACE_INVALID_CONTENT" });
});

test("只有声部名时谱表从名称右侧起", () => {
    const { lowering, layout } = compile("@voices(@voice({1 2}, \"Soprano\"))");
    const { box } = layout.hostOf(lowering.columns[0][0])!;
    deepStrictEqual(layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x, box.x + box.w);
});

test("多声部的连谱号细线贯通首末谱表的外侧谱线，方括号向外伸出，大括号与谱表同高", () => {
    const connectors = (connect: string) => {
        const { lowering, layout } = compile(`@voices(@voice({1 2 3 4}, "S"), @voice({1,, 5,, 1, 5,,}, "B")${connect})`);
        const staffOf = findStaves(lowering);
        const edges = notesOf(lowering).flatMap(note => {
            const { box } = layout.hostOf(note)!;
            const half = (2 + ENGRAVING.staffLineThickness / 2) * staffOf(note.track)!.space;
            return [box.y + box.visualAxis - half, box.y + box.visualAxis + half];
        });
        const [stroke, connector] = layout.attachments.find(attachment => attachment.kind === "voices")!.regions;
        return { top: Math.min(...edges), bottom: Math.max(...edges), stroke, connector };
    };
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
    const bracketed = connectors("");
    ok(near(bracketed.stroke.y, bracketed.top) && near(bracketed.stroke.y + bracketed.stroke.h, bracketed.bottom));
    ok(bracketed.connector.y < bracketed.top && bracketed.connector.y + bracketed.connector.h > bracketed.bottom);
    const braced = connectors(`, connect="{-}"`);
    ok(near(braced.connector.y, braced.top) && near(braced.connector.y + braced.connector.h, braced.bottom));
});

test("同一谱表的声部共用基线与左右占用，只有文字的分支照旧另起一行，并入的分支里的谱表排在宿主谱表之外", () => {
    const hostsOf = (source: string) => {
        const { lowering, layout } = compile(source);
        return lowering.columns.flat().flatMap(node => layout.hostOf(node) ?? []).filter(host => host.box.w > 0);
    };
    const axes = (source: string) => new Set(hostsOf(source).map(({ box }) => (box.y + box.visualAxis).toFixed(6))).size;
    deepStrictEqual([axes("{1 2} & {3 4}"), axes("1 2 & @text(t) 3 4")], [1, 2]);
    // 宿主只有文字时，分支的声部自成一套五线，谱线落在它自己的行上
    const { lowering, layout } = compile("{1 2} & {@text(t) & {3 4}}");
    const lines = layout.attachments.filter(attachment => attachment.kind === "staff").flatMap(attachment => attachment.regions);
    for (const note of notesOf(lowering).map(note => layout.hostOf(note)!)) {
        ok(lines.some(({ y, h }) => Math.abs(y + h / 2 - note.box.y - note.box.visualAxis) < 1e-6));
    }
    // 另一声部的符头与下一列之间也留出间隙
    const [, lower, next] = hostsOf("@stack({6//// #5////}, {5//// 2////})");
    ok(next.box.x - (lower.box.x + lower.box.w) > 1);
    const [, , a, b] = hostsOf("@stack({5 @br() 6}, {1 @br() @voices(@voice({1,,}))})").map(host => getLayoutBounds(host));
    ok(a.y + a.h <= b.y || b.y + b.h <= a.y);
    // 谱表贯穿整行：宿主谱表在本行时，居中的 @voices 排在它下方，与宿主谱表的间距和声部之间的相同
    // 每套谱表一个附件，墨迹依次为各行的谱线与行首记号
    const staves = (source: string) => compile(source).layout.attachments.filter(attachment => attachment.kind === "staff").map(attachment => attachment.regions);
    for (const source of ["@stack({5 @br() @voices(@voice({6}))}, {1 @br() 2})", "1 @voices(@voice({1,,}))", "5 6 @voices(@voice({5}), @voice({6}))"]) {
        const groups = staves(source);
        ok(groups.every((own, i) => groups.every((other, j) => i === j
            || own.every(p => other.every(q => p.line !== q.line || p.y + p.h <= q.y || q.y + q.h <= p.y)))), source);
    }
    const [upper, middle, bottom] = staves("5 6 @voices(@voice({5}), @voice({6}))").map(([lines]) => lines).sort((p, q) => p.y - q.y);
    ok(Math.abs((middle.y - upper.y - upper.h) - (bottom.y - middle.y - middle.h)) < 1e-6);
    // 同一行的避让不改各元素自己的占用：框的留白与定宽只看框内的元素
    const frames = compile("@stack({@box(5, padding=30px) 6}, {2 @box(3, padding=30px)})").layout.attachments
        .filter(attachment => attachment.kind === "box").map(attachment => attachment.regions[0]);
    ok(frames[0].x + frames[0].w <= frames[1].x + 1e-6);
    compile("@stack({@box(5, width=10px)}, {#2})");
});

test("同时起音的下方声部：二度以内让到上方符头右侧、都只有一列时两根符干连成一线，升降号排在上方左侧；休止符上下错开", () => {
    const inks = (source: string) => {
        const { lowering, layout } = compile(source);
        const { staffOf, items } = buildModel(lowering, layout.lineOf);
        return lowering.columns.flat().flatMap(node => {
            const item = items.get(node);
            return item?.body ? [engrave(item, staffOf(node.track)!.clef)] : [];
        });
    };
    const [upper, lower] = inks("@stack({3}, {2})");
    ok(lower.head[0] > upper.head[0] && Math.abs(lower.stem!.x - upper.stem!.x) < 1e-6);
    // 上方错开的二度、附点都让开下方声部的符头
    const [second, beside] = inks("@stack({2 ^ 3}, {4})");
    ok(beside.head[0] >= second.head[1] - 1e-6);
    const [dotted, crossed] = inks("@stack({3.}, {4})");
    ok(dotted.right > crossed.head[1] + 0.3);
    // 两方的附点排在同一列，各占一个间
    const dots = (ink: Ink) => ink.shapes.filter(shape => shape.path === glyphPath("augmentationDot")).map(({ x, y }) => `${x},${y}`);
    const [upperDots, lowerDots] = inks("@stack({3.}, {4/.})").map(dots);
    ok(upperDots.length && lowerDots.length && !upperDots.some(dot => lowerDots.includes(dot)));
    const [sharp, flat] = inks("@stack({#4}, {b2})");
    ok(flat.left < sharp.left && flat.head[0] === sharp.head[0]);
    const [high, low] = inks("@stack({0}, {0})");
    ok(high.bottom < low.top);
    // 移出谱表的二分休止坐在加线上
    deepStrictEqual(inks("@stack({5 -}, {0 -})")[1].shapes.length, 2);
});

test("分声部时延音线看两端任一的声部", () => {
    const tieY = (source: string) => compile(source).layout.attachments.flatMap(attachment => attachment.kind === "tie" ? attachment.regions : [])[0].y;
    ok(tieY("6@a @stack({6@b}, {#4}) @tie(a,b)") < tieY("6@a 6@b @tie(a,b)"));
});

test("五线谱主体不画减时线与附点，节点上的修饰不变；端点不在同一行谱上或不连接音符的连音线仍画简谱", () => {
    const { lowering, layout } = compile("1/ 2.");
    for (const note of notesOf(lowering)) {
        const { addon, decorations } = layout.hostOf(note)!;
        ok(Object.keys(note.addon!).length && !Object.keys(addon!).length);
        // 谱表占的空间是纯留白，不是装饰
        deepStrictEqual(decorations.length, 0);
    }
    for (const source of ["@voices(@voice({1@a 2}), @voice({3 4@b})) @tie(a,b)", "1@a 0@b @tie(a,b)"]) {
        ok(compile(source).layout.attachments.some(attachment => attachment.kind === "tie" && attachment.regions.length), source);
    }
    // 多端点连音线只要有一段画不成五线谱，整条画简谱，不丢段
    // 中间的端点是休止时也一样，跳过休止的两端点连线照常画五线谱
    for (const [source, expected] of [
        ["1@a 1@b @br() 0@c @tie(a,b,c)", [0, 0, 1]],
        ["0@a @br() 1@b 1@c @tie(a,b,c)", [0, 1, 1]],
        ["1@a 0@b 3@c @tie(a,b,c)", [0, 0]],
        ["1@a 0@b 3@c @tie(c,b,a)", [0, 0]],
        ["1@a @br() 0@b 3@c @tie(a,b,c)", [0, 1, 1]],
        ["1@a 1@b 0@c 3@d @tie(a,b,c,d)", [0, 0, 0]],
        ["1@a 0@b 3@c @tie(a,c)", [0]],
    ] as const) {
        const lines = compile(source).layout.attachments.flatMap(attachment => attachment.kind === "tie" ? attachment.regions.map(region => region.line) : []);
        deepStrictEqual(lines.sort(), expected, source);
    }
});

test("倚音连到休止时，房子只避让先画的弧线", () => {
    const house = "@volta(x,y,1)", tie = "@tie(x,y,height=2.1em)";
    const [plain, early, late] = [house, `${house} ${tie}`, `${tie} ${house}`].map(marks => {
        const { hosts, attachments } = compile(`@grace(1,6'@x) @grace(3,0@y) ${marks}`).layout;
        const { y, visualAxis } = hosts[0].box;
        return attachments.find(a => a.kind === "volta")!.regions[0].y - y - visualAxis;
    });
    ok(Math.abs(early - plain) < 1e-6 && late < plain);
});

test("倚音块内与连音外的框照常绘制", () => {
    for (const source of ["@grace(1, {@box(2, padding=2px)})", "@box(@tuplet({1/ 2/ 3/}, 2))"]) {
        ok(compile(source).layout.attachments.some(attachment => attachment.kind === "box" && attachment.regions.length), source);
    }
});

test("五线谱只改画法，播放与简谱一致", () => {
    const source = "1@a 1@b @tie(a,b) 2/ 3/ @tuplet({4/ 5/ 6/}, 2) | 1 - @br() - -";
    const events = (lowering: LoweringResult) => compilePlayback(lowering).events.map(event => `${event.kind}@${event.at}`);
    deepStrictEqual(events(compile(source).lowering), events(compileScore(source).lowering));
});

test("简线谱对照：简谱照常排版，每个分部的五线谱叠在它最上方的简谱行之上，不与任何主体重叠", () => {
    for (const source of ["1 2 #4 5. 6/ | {1 ^ 3}>2 @arp({1 ^ 3 ^ 5}) 3,, -", "@stack({1 2 3 4}, {5,, - 3,, -})", "1 2 @voices(@voice({3 4 5}), @voice({1 7, 1}))"]) {
        const { layout } = compileScore(source, { notation: staffOverJianpu });
        deepStrictEqual(layout.diagnostics, [], source);
        deepStrictEqual(texts(layout), texts(compileScore(source).layout), source);
        const regions = layout.attachments.find(attachment => attachment.kind === "staff")!.regions;
        for (const box of layout.hosts.map(host => getLayoutBounds(host))) {
            ok(regions.every(r => r.x + r.w <= box.x + 1e-6 || box.x + box.w <= r.x + 1e-6 || r.y + r.h <= box.y + 1e-6 || box.y + box.h <= r.y + 1e-6), source);
        }
    }
});

test("简线谱对照：谱表也让开简谱的连音线，八度点抬高的弧线不会伸进谱表", () => {
    for (const source of ["3'@a 1 2 3'@b @tie(a,b)", "1''@a 2 3 4''@b @tie(a,b)"]) {
        const { layout } = compileScore(source, { notation: staffOverJianpu });
        const regions = layout.attachments.find(attachment => attachment.kind === "staff")!.regions;
        const [arc] = layout.attachments.find(attachment => attachment.kind === "tie")!.regions;
        ok(regions.every(r => r.x + r.w <= arc.x || arc.x + arc.w <= r.x || r.y + r.h <= arc.y + 1e-6), source);
    }
    // 本行没有音符的声部只有延续过来的连音线，谱表仍在它之上
    const { layout } = compileScore("@stack(1,2@a) @br() 3 4 @br() @stack(5,6@b) @tie(a,b)", { notation: staffOverJianpu });
    const staffBottom = Math.max(...layout.attachments.find(attachment => attachment.kind === "staff")!.regions.filter(r => r.line === 1).map(r => r.y + r.h));
    ok(layout.attachments.find(attachment => attachment.kind === "tie")!.regions.filter(r => r.line === 1).every(r => r.y >= staffBottom - 1e-6));
});

test("简线谱对照：分支在没有刻印音符的行上照样在场，谱表读到它", () => {
    for (const source of ["@stack(1,2) @br() @stack(3,@text(X))", "@stack(1,2) @br() @stack(3,@tempo(94))", "@stack({1 @br() 2},{3 @br() @text(X)})"]) {
        deepStrictEqual(compileScore(source, { notation: staffOverJianpu }).layout.diagnostics, compileScore(source).layout.diagnostics, source);
    }
});

test("简线谱对照：连谱号从首个分部叠在上方的五线谱括到末个分部的简谱，行首小节号在谱表之上", () => {
    const { lowering, layout } = compileScore(`@voices(@voice({1 2 3 4}, "S"), @voice({5 6 7 1'}, "A"), connect="{-}")`, { notation: staffOverJianpu });
    const [upper] = layout.attachments.filter(attachment => attachment.kind === "staff").map(attachment => attachment.regions[0]);
    const [, brace] = layout.attachments.find(attachment => attachment.kind === "voices")!.regions;
    const note = notesOf(lowering).at(-1)!;
    const { box } = layout.hostOf(note)!;
    ok(Math.abs(brace.y - upper.y) < 1e-6 && Math.abs(brace.y + brace.h - (box.y + box.visualAxis + (note.ast as NoteNode).size / 2)) < 1e-6);

    const numbered = compileScore(`@page(barNumbering="(1)") 1 2 3 4 | @br() 5 6 7 1'`, { notation: staffOverJianpu }).layout;
    const [number] = numbered.attachments.find(attachment => attachment.kind === "bar-number")!.regions;
    const lines = numbered.attachments.find(attachment => attachment.kind === "staff")!.regions.find(region => region.line === 1)!;
    ok(number.y + number.h <= lines.y + 1e-6);
});
test("谱表贯穿整行：后置平移只移动符头不移动谱线，嵌入的声部排在宿主谱表之外", () => {
    const lines = (source: string, notation: typeof staff) => compileScore(source, { notation }).layout.attachments
        .filter(attachment => attachment.kind === "staff").map(({ regions: [r] }) => [r.x, r.y, r.w]);
    for (const notation of [staff, staffOverJianpu]) {
        const moved = lines("@adjust(1,dx=20px) @voices(@voice(2),@voice(3))", notation);
        const plain = lines("1 @voices(@voice(2),@voice(3))", notation);
        ok(moved.length === 3 && moved.every((r, i) => r.every((v, j) => Math.abs(v - plain[i][j]) < 1e-6)));
        // 行首小节号与连谱号对齐画出的谱表，不随首音纵移
        const ink = (source: string) => compileScore(source, { notation }).layout.attachments
            .filter(attachment => attachment.kind === "bar-number" || attachment.kind === "voices").flatMap(attachment => attachment.regions.map(({ x, y, w, h }) => [x, y, w, h]));
        for (const [moved, still] of [
            [`@page(barNumbering="1") 1 | @br() @adjust(2,dy=12px) 3`, `@page(barNumbering="1") 1 | @br() 2 3`],
            [`1 @br() @adjust(@voices(@voice(2),@voice(4),connect="[2]"),dy=12px)`, `1 @br() @voices(@voice(2),@voice(4),connect="[2]")`],
        ]) {
            const [a, b] = [ink(moved), ink(still)];
            ok(a.length === b.length && a.every((r, i) => r.every((v, j) => Math.abs(v - b[i][j]) < 1e-6)), moved);
        }
    }
    const { layout } = compileScore("{1 2} & {3 4} @voices(@voice({5 6},A),@voice({7 8},B))", { notation: staffOverJianpu });
    const staves = layout.attachments.filter(attachment => attachment.kind === "staff").flatMap(attachment => attachment.regions);
    for (const box of layout.hosts.map(host => getLayoutBounds(host))) {
        ok(staves.every(r => r.x + r.w <= box.x + 1e-6 || box.x + box.w <= r.x + 1e-6 || r.y + r.h <= box.y + 1e-6 || box.y + box.h <= r.y + 1e-6));
    }
});
test("谱表按行贯穿：后置平移整组也不移动谱线；行里只有嵌入的声部时，每个声部的中线都在画出的谱表上", () => {
    const lines = (source: string, notation: typeof staff) => compileScore(source, { notation }).layout.attachments
        .filter(attachment => attachment.kind === "staff").flatMap(({ regions }) => regions.map(r => [r.x, r.y, r.w, r.h]));
    for (const notation of [staff, staffOverJianpu]) {
        const moved = lines("@adjust({1 2},dy=12px) 3", notation);
        const plain = lines("{1 2} 3", notation);
        ok(moved.length === plain.length && moved.every((r, i) => r.every((v, j) => Math.abs(v - plain[i][j]) < 1e-6)));
    }
    const { lowering, layout } = compile("@stack(1,2) @br() @stack({@voices(@voice(3),@voice(4))}, @text(X))");
    const staves = layout.attachments.filter(attachment => attachment.kind === "staff").flatMap(attachment => attachment.regions);
    for (const note of notesOf(lowering)) {
        const { box } = layout.hostOf(note)!;
        const middle = box.y + box.visualAxis;
        ok(staves.some(r => r.x <= box.x && box.x + box.w <= r.x + r.w + 1e-6 && r.y < middle && middle < r.y + r.h), `${note.ast} must sit on a drawn staff`);
    }
});

test("圆滑线声明它读到的同梁音与中间音：端点的微小平移不使弧形跳变", () => {
    const slur = (first: string) => compile(`@stack({${first} @adjust(2/@m,dy=-30px) 3/@b @beam(a,m,b) @tie(a,b)}, {5 - -})`).layout.attachments
        .filter(attachment => attachment.kind === "tie").flatMap(({ regions }) => regions);
    const plain = slur("1/@a");
    const nudged = slur("@adjust(1/@a,dx=0.001px)");
    ok(plain.length > 0 && plain.length === nudged.length);
    ok(plain.every((r, i) => Math.abs(r.y - nudged[i].y) < 0.01 && Math.abs(r.h - nudged[i].h) < 0.01), JSON.stringify([plain, nudged]));
});

test("连梁按端点所在的主体平移：倚音里平移过的端点读值连续，不因整组位移是否为零而跳变", () => {
    const beam = (dx: string) => compile(`@grace(@adjust(1,dx=10px),3)/@a @adjust(2/@b,dx=${dx}px) @beam(a,b)`).layout.attachments
        .filter(attachment => attachment.kind === "beam").flatMap(({ regions }) => regions);
    const still = beam("0"), moved = beam("0.001");
    ok(still.length > 0 && still.length === moved.length);
    ok(still.every((r, i) => Math.abs(r.x - moved[i].x) < 0.01 && Math.abs(r.w - moved[i].w) < 0.01), JSON.stringify([still, moved]));
});

test("有后置平移时，纵向占用仍收敛到不再增长再平移", () => {
    const bottom = (last: string) => {
        const { layout } = compileScore(`1 2 @br(0px)\n@stack({1@a 2@b},@text(A)) @tie(a,b) @volta(a,b,1)\n@br() ${last}`, { notation: staffOverJianpu });
        const [volta] = layout.attachments.find(attachment => attachment.kind === "volta")!.regions;
        return volta.y - Math.max(...layout.hosts.filter(host => layout.lineOf(host.node) === 0).map(host => host.box.y + host.box.h));
    };
    ok(bottom("@adjust(5,dx=1px)") >= -1e-6 && Math.abs(bottom("@adjust(5,dx=1px)") - bottom("5")) < 1e-6);
});

test("简线谱对照：符头对齐简谱数字，整小节休止对齐简谱的横杠，墨迹宽于简谱时撑开所在的列", () => {
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
    const { lowering, layout } = compileScore("@meter(4,4) #1 ^ #2 ^ #3 ^ #4 #1 ^ #2 ^ #3 ^ #4 1 2 | @rest(3) |", { notation: staffOverJianpu });
    const { staffOf, items } = buildModel(lowering, layout.lineOf);
    const regions = layout.attachments.find(attachment => attachment.kind === "staff")!.regions;
    for (const [node, item] of items) {
        const { box } = layout.hostOf(node)!;
        if (item.body?.kind === "multirest") {
            ok(regions.some(r => near(r.x + r.w / 2, box.x + box.w / 2)));
            continue;
        }
        const { clef, space } = staffOf(node.track)!;
        const ink = inkOf(node, item, clef);
        ok(regions.some(r => near(r.x, box.x + box.anchor + ink.left * space) && near(r.w, (ink.right - ink.left) * space)));
    }
    const distance = (notation?: typeof staff) => {
        const { lowering, layout } = compileScore("#1 ^ #2 ^ #3 ^ #4 #1 ^ #2 ^ #3 ^ #4", { notation });
        const [a, b] = lowering.columns.map(([node]) => layout.hostOf(node)!.box);
        return b.x + b.anchor - a.x - a.anchor;
    };
    ok(distance(staffOverJianpu) > distance() + 1);
});

test("示例曲谱排成五线谱或简线谱对照都不产生额外诊断", () => {
    const dir = new URL("../../../apps/docs/src/data/", import.meta.url);
    for (const file of readdirSync(dir).filter(name => name.endsWith(".jpfun"))) {
        const source = readFileSync(new URL(file, dir), "utf8");
        const expected = compileScore(source).layout.diagnostics;
        for (const notation of [staff, staffOverJianpu]) deepStrictEqual(compileScore(source, { notation }).layout.diagnostics, expected, file);
    }
});

test("简线谱对照在只有文字的行上不画谱表，那里的框不让它越界读取", () => {
    for (const source of ['1&2 @br() @box("X")&"Y"', '1&2 @br() "X"&@box("Y")']) {
        const { layout } = compileScore(source, { notation: staffOverJianpu });
        deepStrictEqual(layout.diagnostics, [], source);
        ok(!layout.attachments.some(item => item.kind === "staff" && item.regions.some(region => region.line === 1)), source);
    }
});

test("叠谱时逆序多端点的连音线中间行在本部之内测量，谱表排在它之上", () => {
    for (const tail of ["@tie(a,c,b,height=20px)", "@tie(b,c,a,height=20px)", "@tie(a,c,height=20px) @tie(c,b,height=20px)"]) {
        const { layout } = compileScore(`1@a @br() 2@b 3 @br() 4@c ${tail}`, { notation: staffOverJianpu });
        const on = (kind: string) => layout.attachments.filter(item => item.kind === kind).flatMap(item => item.regions.filter(region => region.line === 1));
        const [staffBand] = on("staff");
        for (const tie of on("tie")) ok(tie.y >= staffBand.y + staffBand.h - 1e-6, `${tail}：连音线不穿过谱线`);
    }
});

test("读整行的附件及其读者都等叠谱定位，首测与重测的谱身相对高度一致", () => {
    for (const [source, calls] of [["@adjust(1,dx=0.0001px) 2", 4], ["@stack(1,2) 3", 2]] as const) {
        const ys: number[] = [];
        const run = (whole: boolean) => compileScore(source, {
            notation: (lowering, context) => {
                const base = staffOverJianpu(lowering, context);
                const nodes = lowering.columns.flat();
                const probe: LayoutAttachment = {
                    layer: "foreground",
                    reads: lines => whole ? [...nodes, lines[0]] : nodes,
                    createGeometry(ctx) {
                        const track = nodes[0].track;
                        ys.push(ctx.staffExtent(track)!.top - ctx.getVisualAxis(track));
                        return { regions: [], paint() {} };
                    },
                };
                // reader 登记在前，显式依赖会提前 probe
                const reader: LayoutAttachment = { ...probe, reads: () => [...nodes, probe] };
                return { ...base, attachments: [reader], overlays: [...base.overlays!, probe] };
            },
        });
        throws(() => run(false), /before its staff is measured|outside its declared reads/, source);
        run(true);
        ok(ys.length === calls && ys.every(y => Math.abs(y - ys[0]) < 1e-6), source);
    }
});

test("跨列括线不重复申报各行实宽已撑开的锚距；右端的小节线算上半个线宽", () => {
    const anchorGap = (source: string) => {
        const { layout } = compile(source);
        const all = (hosts: readonly DocumentLayoutResult["hosts"][number][]): DocumentLayoutResult["hosts"][number][] =>
            hosts.flatMap(host => [host, ...all(host.members?.map(member => member.host) ?? [])]);
        const x = (digit: string) => {
            const host = all(layout.hosts).find(host => host.node.ast instanceof NoteNode && source[host.node.ast.sourceSpan.start] === digit)!;
            return host.box.x + host.box.anchor;
        };
        return x("2") - x("1");
    };
    for (const inner of ["@stack({1@a 2@b},{@adjust(3,dr=20px) 4})", "@stack({1@a 2@b},{@box(3,width=50px) 4})"]) {
        const plain = anchorGap(`@grace(5,{${inner}})`);
        const marked = anchorGap(`@grace(5,{${inner} @volta(a,b,1,2)})`);
        ok(Math.abs(marked - plain) < 1e-6, `${inner}: ${marked} ${plain}`);
    }
    // 同一谱表的两个声部互相避让：两轨各自的实宽之和不够，合起来的包络已够
    const lane = (p: number) => `@stack({@adjust(1@a,dr=${p}px) 2@b},{3 @adjust(4,dl=${p}px)})`;
    ok(Math.abs(anchorGap(`@grace(6,{${lane(15)} @volta(a,b,1,2,3,4)})`) - anchorGap(`@grace(6,{${lane(15)}})`)) < 1e-6, lane(15));
    // 包络刚好不够时只撑到标签所需的锚距，阈值两侧连续
    const gaps = [14.72, 14.72739, 14.72741].map(p => anchorGap(`@grace(6,{${lane(p)} @volta(a,b,1,2,3,4)})`));
    ok(gaps.every(gap => Math.abs(gap - gaps[2]) < 1e-3), `${gaps}`);
    // 标签的最小锚距只抬高硬距，不吃掉包络的自然余量：自然锚距已够时不变
    for (const p of [15.82899, 15.829, 22.525]) {
        const plain = anchorGap(lane(p)), marked = anchorGap(`${lane(p)} @volta(a,b,1,2,3)`);
        ok(Math.abs(marked - plain) < 1e-6, `${p}: ${marked} ${plain}`);
    }
    const { layout } = compile("0 @box({1@a 2@b | @volta(a,b,1)}, width=95px, stroke=0px) 3");
    const frame = layout.attachments.find(attachment => attachment.kind === "box")!.regions[0];
    const house = layout.attachments.find(attachment => attachment.kind === "volta")!.regions[0];
    ok(house.x + house.w <= frame.x + frame.w + 1e-6, `${house.x + house.w} ${frame.x + frame.w}`);
});

test("同一谱表上不同声部的框与休止互相避让；零宽增时线上的八度号包括末端钩的左半笔", () => {
    const frames = (layout: DocumentLayoutResult) => layout.attachments.filter(attachment => attachment.kind === "box").map(attachment => attachment.regions[0]);
    for (const padding of [36, 40, 60]) {
        const [a, b] = frames(compile(`@meter(4,4) @stack({@box(|,padding=${padding}px) @rest(1) |},{| @box(@rest(1),padding=${padding}px) |})`).layout).sort((p, q) => p.x - q.x);
        ok(a.x + a.w <= b.x + 1e-6 || a.y + a.h <= b.y || b.y + b.h <= a.y, `${padding}: ${a.x + a.w} ${b.x}`);
    }
    for (const shift of [2, -2]) {
        const { layout } = compile(`1 @box({-@d @ottava(d,d,${shift})},stroke=0px) 3`);
        const [frame] = frames(layout);
        const mark = layout.attachments.find(attachment => attachment.kind === "ottava")!.regions[0];
        ok(mark.x >= frame.x - 1e-6 && mark.x + mark.w <= frame.x + frame.w + 1e-6, `${shift}: ${mark.x} ${frame.x}`);
    }
    throws(() => compileScore("1 @box({-@d @ottava(d,d,2)},width=13.5px,stroke=0px) 3", { notation: staff }), (error: { code?: string }) => error.code === "E_BOX_WIDTH_TOO_SMALL");
});

test("同一行的几个声部为跨列括线让位时写在对面余量最小的槽上，锚距只撑到括线所需", () => {
    const anchorsOf = (source: string) => [...new Set(compile(source).layout.hosts.map(host => +(host.box.x + host.box.anchor).toFixed(6)))].sort((a, b) => a - b);
    const [a, b] = anchorsOf("@stack({1@a 1@b},{1 1//}) @volta(a,b,1,2,3)");
    const [c, d] = anchorsOf("{1@a 1@b} @volta(a,b,1,2,3)");
    ok(Math.abs(b - a - (d - c)) < 1e-6, `${b - a} ${d - c}`);
});

test("简线谱对照：有五线谱的主轨声部名上移到五线谱垂直居中，无谱行与子轨名称留在原行", () => {
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
    const render = (source: string) => {
        const result = compileScore(source, { notation: staffOverJianpu });
        const painter = new RecordingPainter();
        paintLayout(result.layout, painter);
        const byKind = (kind: string) => result.layout.attachments.filter(a => a.kind === kind).map(a => a.regions[0]);
        return { ...result, byKind, texts: painter.commands.flatMap(c => c.kind === "text" ? [c] : []) };
    };

    const multi = render(`@voices(@voice({1 2 3 4}, "女高", 词="你 好 世 界"), @voice({5 6 7 1'}, "男低"), connect="{-:合唱}")`);
    const staves = multi.byKind("staff"), voices = multi.byKind("voice");
    const boxes = multi.lowering.columns.flat().filter(n => n instanceof VoiceNameTemporal).map(n => multi.layout.hostOf(n)!.box);
    ok(staves.length === 2 && voices.length === 2);
    for (const [i, label] of ["女高", "男低"].entries()) {
        const hits = multi.texts.filter(c => c.text === label);
        const anchor = boxes[i].x + boxes[i].anchor;
        ok(hits.length === 1 && near(voices[i].y + voices[i].h / 2, staves[i].y + staves[i].h / 2));
        ok(near(voices[i].x + voices[i].w, anchor) && near(hits[0].x, anchor) && hits[0].y > staves[i].y && hits[0].y < staves[i].y + staves[i].h);
    }
    const lyricName = multi.layout.attachments.find(a => a.kind === "lyrics")!.regions.at(-1)!;
    ok(near(lyricName.x + lyricName.w, boxes[0].x + boxes[0].anchor) && lyricName.y > boxes[0].y);

    for (const [source, moved, labels] of [
        [`@voice({@text(序言) @br() 1 2}, "S")`, 0, ["S"]],
        [`@voices(@voice({@text(台词)}, "旁白"), @voice({1 2}, "主"))`, 1, ["旁白", "主"]],
    ] as const) {
        const res = render(source);
        ok(res.byKind("voice").length === moved && labels.every(l => res.texts.filter(c => c.text === l).length === 1), source);
    }

    const nested = render(`@voice({@stack(1, @voice({2}, "副"))}, "主")`);
    const [shared] = nested.byKind("staff"), [main] = nested.byKind("voice");
    ok(nested.byKind("voice").length === 1 && near(main.y + main.h / 2, shared.y + shared.h / 2) && nested.texts.find(c => c.text === "副")!.y > shared.y + shared.h);

    const plain = render(`@voice({1 2 @br() 3 4}, "S")`);
    const shifted = render(`@adjust(@voice({1 2 @br() 3 4}, "S"), dx=20px, dy=12px)`);
    const [moved] = shifted.byKind("voice"), [line] = shifted.byKind("staff");
    ok(plain.texts.filter(c => c.text === "S").length === 1 && near(moved.x, plain.byKind("voice")[0].x + 20) && near(moved.y + moved.h / 2, line.y + line.h / 2));
});

test("简线谱对照：跨行连音线经过多声部中间行时悬在上方谱表之上，不穿谱线", () => {
    const { layout } = compileScore(`N: 1 2 3@a\n\nN: 4\nN: 5\n\nN: 4@b @tie(a,b)`, { notation: staffOverJianpu });
    const tie = layout.attachments.find(item => item.kind === "tie")!.regions.find(r => r.line === 1)!;
    const staves = layout.attachments.filter(item => item.kind === "staff")
        .flatMap(item => item.regions.filter(r => r.line === 1 && r.x < tie.x + tie.w && tie.x < r.x + r.w));
    ok(staves.length > 0 && staves.every(r => tie.y + tie.h <= r.y + 1e-6));
});