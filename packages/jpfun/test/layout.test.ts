import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { GraceTemporal } from "../src/functions/grace/index.js";
import { NoteNode } from "../src/functions/note/index.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds, placeMembers } from "../src/layout/host.js";
import { chooseLineBreaks } from "../src/layout/lineBreak.js";
import { Fraction } from "../src/fraction.js";
import { layoutElement, layoutHorizontal, solveSpring } from "../src/layout/model.js";
import { widenSpan } from "../src/layout/horizontal.js";
import { Track } from "../src/lowering/track.js";
import type { LoweringResult } from "../src/lowering/types.js";
import {
    isLayoutAttachment, type AttachmentLayoutContext, type AttachmentRead, type HorizontalLayoutHook,
    type HorizontalSolver, type LayoutAttachment, type LayoutRegion, type LineView, type Rect,
} from "../src/layout/types.js";
import type { AttachmentPainter, NotationFactory } from "../src/layout/notation.js";
import { MERGE_KEY_ANCHOR, sizeOf, type TemporalNodeBase } from "../src/functions/temporal.js";
import { compileScore } from "../src/pipeline.js";
import {
    anchorX, assert, assertNear, attachmentCommands, axisY, countMeasurements, emptyGeometry, expectCompileError, firstRegion,
    layoutContext, layoutOf, lower, nearly, probe, proportionalSolver, recordCommands, regionsOf,
} from "./helpers.js";

const visibleNodes = (lowering: LoweringResult) => lowering.columns.flat().filter(node => node.visual);
const noteAt = (node: TemporalNodeBase, source: string, digit: string) =>
    node.ast instanceof NoteNode && source[node.ast.sourceSpan.start] === digit;
const regionsOnLine = (layout: DocumentLayoutResult, kind: string, line: number) =>
    regionsOf(layout, kind).filter(region => region.line === line);
const disjoint = (a: Rect, b: Rect) => a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6
    || a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6;

function layoutWithAttachments(source: string, make: (...args: Parameters<NotationFactory>) => LayoutAttachment[]) {
    return compileScore(source, { notation: (...args) => ({ attachments: make(...args) }) }).layout;
}

test("horizontalOnly 保留横向约束与子域尺寸，横排后同步复合体成员，跳过纵向放置、附件测量与分页", () => {
    const run = (horizontalOnly: boolean) => {
        const lowered = lower("@grace(1/@a,{@box({2/ 3/},padding=8px)}) 1/@b | @tie(a,b) @br() @stack({2/ 3/},{4})");
        const first = visibleNodes(lowered)[0];
        const subdomainCalls = countMeasurements(lowered);
        let prepared = 0, docMeasured = 0;
        lowered.attachments.push(probe({
            prepareHorizontal(_lines, { hostOf }) {
                prepared++;
                hostOf(first).springConfig.alpha_R! *= 0.5;
            },
            reads(lines) {
                assert(!horizontalOnly, "仅横排时不应读取正文附件的纵向依赖");
                return [lines[0]];
            },
        }, () => docMeasured++));
        const layout = layoutDocument(lowered, layoutContext, { horizontalOnly });
        return { layout, subdomainMeasured: subdomainCalls(), prepared, docMeasured };
    };
    const complete = run(false);
    const { layout, subdomainMeasured, prepared, docMeasured } = run(true);
    const geometry = (result: DocumentLayoutResult) => result.hosts.map(({ node, box }) =>
        [result.lineOf(node), box.x, box.w, box.h, box.anchor]);
    deepStrictEqual(geometry(layout), geometry(complete.layout));
    strictEqual(layout.lineCount, complete.layout.lineCount);
    assert(subdomainMeasured > 0, "子域内部附件仍须参与复合体尺寸计算");
    strictEqual(prepared, 1);
    strictEqual(docMeasured, 0);
    assert(complete.docMeasured > 0, "默认布局必须继续执行附件测量");
    assert(layout.hosts.some(({ members }) => members?.length));
    for (const { box, members } of layout.hosts) {
        for (const member of members ?? []) assertNear(member.host.box.x, box.x + member.x);
    }
    deepStrictEqual(layout.attachments, []);
    deepStrictEqual(layout.pages, []);
    deepStrictEqual(layout.bounds, { x: 0, y: 0, w: 0, h: 0 });
    deepStrictEqual(layout.diagnostics, complete.layout.diagnostics);
});

test("区间 hook 按末列由内向外执行，跨入锁定区间的推迟到它之后，单列 hook 写入它之前的间隔，求解后不能再登记", () => {
    const lowered = lower("1 2 3 4");
    const [first, second, third, last] = visibleNodes(lowered);
    const order: string[] = [];
    let seen: unknown[] = [];
    const spaced = (gap: number): HorizontalLayoutHook => ({ separate, start }) => separate(start, gap);
    lowered.attachments.push(probe({
        prepareHorizontal([line]) {
            const register = line.registerHorizontalLayoutHook.bind(line);
            register([first, third], ({ gap, mode }) => {
                order.push("cross");
                seen = [gap(1), mode(0), mode(1), mode(2)];
            });
            register([second, last], () => { order.push("same"); });
            register([second, last], ({ lock }) => { order.push("lock"); lock(Infinity); }, true);
            register([third, last], () => { order.push("inner"); });
            register([first, first], () => { order.push("single"); });
            register([first, first], spaced(15));
            register([second, second], spaced(40));
            register([second, second], spaced(20));
        },
        reads: lines => [lines[0]],
    }, ({ lines: [line] }) => {
        throws(() => line.registerHorizontalLayoutHook([first, first], () => {}), Error);
        order.push("late");
    }));
    const layout = layoutDocument(lowered, layoutContext);
    const base = layoutOf("1 2 3 4");
    deepStrictEqual(order, ["single", "inner", "same", "lock", "cross", "late"]);
    deepStrictEqual(seen, [40, "free", "locked", "locked"]);
    const [a, b] = layout.hosts.filter(host => host.node.visual).map(host => getLayoutBounds(host));
    assertNear(a.x, getLayoutBounds(base.hosts.find(host => host.node.visual)!).x + 15, "左墙间隔把首列右移");
    assert(b.x - (a.x + a.w) >= 40 - 1e-6, "列间隔取多次登记的最大值");
});

test("附件按框架由内向外只测一次：交叉归属、跨行与嵌套框都能直接排出，读取框架外的行时报错", () => {
    for (const source of [
        "@stack({1@a 2},{3 4@b}) @box(@tie(a,b))",
        "1@a 2@b @volta(a,b,1,2,3,4) @stack(3,@slide(4))",
        "1@a @br() @tuplet({2@b 3 4 @tie(a,b)},2) @adjust(5,dx=1px)",
        "@grace(1,{@stack(2@a,3@b) @box(@tie(a,b))})",
        "@box(@stack(1,@head())) 2",
        "@voices(@voice(1@a),@voice(2),@voice(3)) @voices(@voice(@up(4,5)@b),@voice(6)) @box(@tie(a,b),padding=2em)",
        "@grace(1,{2@a 3@b @volta(a,b,1)})",
        "@grace(1,{2@a 3@b @tie(a,b)}) 4@c @dyn(a,c,12)",
    ]) deepStrictEqual(layoutOf(`@page(height=280px) ${source}`).diagnostics, [], source);

    // 块认领的附件只在块内测量一次，外层（含整体平移）只取它随块平移后的几何
    for (const source of ["@grace(1,{2@a 3@b}) @tie(a,b)", "@adjust(@grace(1,{2@a 3@b}),dy=3px) @tie(a,b)", "@grace(1,{@box({2@a 3@b}) @tie(a,b)})"]) {
        const lowered = lower(source);
        const calls = countMeasurements(lowered, "tie");
        layoutDocument(lowered, layoutContext);
        strictEqual(calls(), 1, source);
    }

    const stacked = lower("@stack(2,3)");
    const [host, branch] = visibleNodes(stacked);
    stacked.attachments.push(probe({ endPoints: [host] }, context => context.getVisualAxis(branch.track)));
    throws(() => layoutDocument(stacked, layoutContext), /outside its declared reads/);

    // 依赖在本行框架更大的附件而不在 reads 里声明时报错：它要等外层框架测量
    const boxed = lower("@stack(2,3) @box(@stack(2,3))");
    const box = boxed.attachments.filter(isLayoutAttachment).find(attachment => attachment.kind === "box")!;
    boxed.attachments.unshift(probe({ endPoints: [visibleNodes(boxed)[0]] }, context => context.geometryOf(box)));
    throws(() => layoutDocument(boxed, layoutContext), /outside its frame/);
});

test("贯穿登记在被贯穿的行上，框架上提不撤销让位；按轨查询只认框架里的行，空槽读到自己的轴", () => {
    const note = (lowering: LoweringResult, source: string, digit: string) =>
        lowering.columns.flat().find(node => noteAt(node, source, digit))!;
    const band = (reads: LayoutAttachment["reads"], track: Track): LayoutAttachment => ({
        kind: "band",
        layer: "background",
        reads,
        createGeometry: context => ({ regions: [{ x: 0, y: context.getVisualAxis(track) - 9, w: 500, h: 18 }], paint() {} }),
    });

    const nested = "@voices(@voice({1 @voices(@voice(2),@voice(3))}), @voice(4))";
    const offsets = (extra: "none" | "line" | "node" | "through") => {
        const lowered = lower(nested);
        const [one, two, three, four] = ["1", "2", "3", "4"].map(digit => note(lowered, nested, digit));
        const more = (lines: readonly LineView[]): AttachmentRead[] =>
            extra === "line" ? [lines[0]] : extra === "node" ? [four] : extra === "through" ? [{ line: 0, track: four.track, through: true }] : [];
        lowered.attachments.push(band(lines => [{ line: 0, track: one.track, through: true }, ...more(lines)], one.track));
        const layout = layoutDocument(lowered, layoutContext);
        const axis = (node: TemporalNodeBase) => axisY(layout.hostOf(node)!);
        return [axis(two) - axis(one), axis(three) - axis(one)];
    };
    const yielded = offsets("none");
    for (const extra of ["line", "node", "through"] as const) deepStrictEqual(offsets(extra), yielded, `多读${extra}不撤销对第一行的让位`);

    const slotted = "@voices(@voice({1 @br() 2}), @voice(4))";
    const slotOffset = (read: "through" | "line" | "root") => {
        const lowered = lower(slotted);
        const slot = note(lowered, slotted, "4").track;
        const track = read === "root" ? lowered.rootTrack : slot;
        lowered.attachments.push(band(lines => [read === "line" ? lines[1] : { line: 1, track, through: true }], slot));
        const layout = layoutDocument(lowered, layoutContext);
        const host = layout.hostOf(note(lowered, slotted, "2"))!;
        const { y, h } = firstRegion(layout, "band");
        return y + h / 2 - axisY(host);
    };
    assert(slotOffset("through") > 0 && slotOffset("line") > 0, "缺席声部在这一行的空槽在上方声部之下，贯穿它或读整行都画在槽上");
    throws(() => slotOffset("root"), /outside its declared reads/);
});

test("缺席的轨落在这一行代表它的行上：跨行附件经过声部缺席的行不唤醒分组，按轨查询读到在场的行", () => {
    const plain = "@voices(@voice(1@a), @voice(2@c)) @br() 3 @br() @voices(@voice(4@b), @voice(5@d))";
    const tied = `${plain} @tie(c, d)`;
    const layout = layoutOf(tied);
    assertNear(layout.bounds.h, layoutOf(plain).bounds.h, "中间行没有声部，连音线不给它撑出空槽");
    const three = layout.hosts.find(host => layout.lineOf(host.node) === 1)!;
    const [tie] = regionsOnLine(layout, "tie", 1);
    assert(tie.y + tie.h <= getLayoutBounds(three).y + 1e-6, "中间行的水平段避让这一行在场的主体");
});

test("兄弟子域无论先后都要声明依赖，声明后读者归外层", () => {
    for (const reverse of [false, true]) {
        const lowered = lower("@grace(1,2) @grace(3,{4 5})");
        const blocks = lowered.columns.flat().filter(node => node instanceof GraceTemporal);
        const [from, to] = reverse ? blocks.reverse() : blocks;
        const dot: LayoutAttachment = {
            layer: "foreground", endPoints: from.graces,
            createGeometry: ctx => ({ regions: [getLayoutBounds(ctx.hostOf(from.graces[0]))], paint() {} }),
        };
        const copy: LayoutAttachment = {
            layer: "foreground", endPoints: to.graces,
            createGeometry: ctx => ctx.geometryOf(dot)!,
        };
        lowered.attachments.push(dot, copy);
        throws(() => layoutDocument(lowered, layoutContext), /outside its frame/);
        copy.reads = () => [...to.graces, dot];
        const [original, copied] = layoutDocument(lowered, layoutContext).attachments.slice(-2);
        deepStrictEqual(copied.regions, original.regions);
    }
});

test("派生几何跟随它读到的内容：平移只施加一次，括线包住作用域内平移过的内容，跨行关系不改变行内避让", () => {
    const plain = layoutOf("1@a 2@b @box(@tie(a,b))");
    const moved = layoutOf("1@a 2@b @adjust(@box(@tie(a,b)),dx=10px,dy=-6px)");
    for (const kind of ["tie", "box"]) {
        const before = firstRegion(plain, kind);
        const after = firstRegion(moved, kind);
        assertNear(after.x - before.x, 10, kind);
        assertNear(after.y - before.y, -6, kind);
    }

    const above = (source: string, kind: string) => {
        const layout = layoutOf(source);
        const bracket = firstRegion(layout, "tuplet");
        const tops = [
            ...layout.hosts.filter(host => host.node.kind === kind).map(host => host.box.y),
            ...regionsOf(layout, kind).map(region => region.y),
        ];
        assert(tops.length > 0 && tops.every(top => bracket.y + bracket.h <= top + 1e-6), source);
    };
    above("@tuplet({1 2 3 @adjust(|,dx=-30px,dy=-18px)},2)", "bar");
    above("@stack(1,2@a) @tuplet({3 4 5@b @gliss(a,b)},2)", "gliss");

    const gap = (source: string) => {
        const layout = layoutOf(source);
        return layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("1@a"))!.box.y
            - firstRegion(layout, "dyn").y;
    };
    const stack = "@stack({1@a 2@c},{3 4@b})";
    assertNear(gap(`${stack} @tie(a,b) @dyn(a,c,10,side=up)`), gap(`${stack} @adjust(@tie(a,b),dy=-18px) @dyn(a,c,10,side=up)`),
        "the hairpin keeps its place regardless of the cross-row tie's offset");
});

test("房子、八度号与力度只避让先写的连音线", () => {
    const tie = "@tie(x,y,height=2.1em)", house = "@volta(x,y,1)";
    for (const [notes, mark] of [
        ["| 1@x 2@y", house],
        ["| @adjust(1@x,dx=1px) 2@y", "@ottava(x,y,1)"],
        ["| 1@x 2@y", "@dyn(x,y,24,side=up)"],
        ["@down(1@x,3) @down(2@y,4)", house],
        ["@down(@slide(1@x),3) 2@y 4", house],
        ["@grace(1,2@x) @grace(3,4@y)", house],
        ["@grace(1,5&2@x) @grace(3,6&4@y)", house],
    ]) {
        const measure = (suffix: string) => {
            const { hosts, attachments } = layoutOf(`${notes} ${suffix} |||`);
            const note = hosts.find(host => !host.node.T.isZero())!;
            const axis = axisY(note);
            const [first, second] = attachments.filter(a => a.kind !== "slide").map(a => axis - a.regions[0].y);
            return { first, second, pad: getLayoutBounds(note, true).y - getLayoutBounds(note).y };
        };
        const early = measure(`${mark} ${tie}`), late = measure(`${tie} ${mark}`);
        assert(nearly(early.first, measure(mark).first) && late.second > late.first, `${notes} ${mark}`);
        assert(nearly(early.second, late.first) && early.pad > 0 && nearly(early.pad, late.pad), notes);
    }
});

test("正文和倚音里的力度逐条避让，独立的倚音块各自计算占用", () => {
    const notes = "2@a 3@b @tie(a,b) @dyn(a,b,24,side=up) @dyn(a,b,24,side=up)";
    const group = `@grace(1,{${notes}})`;
    for (const source of [notes, group]) {
        const [tie, first, second] = layoutOf(source).attachments.map(a => a.regions[0]);
        assert(first.y + first.h <= tie.y && second.y + second.h <= first.y, source);
    }
    assertNear(layoutOf(group).bounds.h, layoutOf(Array(30).fill(group).join(" ")).bounds.h,
        "endpoint attachment buckets must not leak into adjacent grace groups under compression");
});

test("document ranges across a multi-voice grace avoid every voice", () => {
    const source = "1@a {3 & 5}>2 4@b @dyn(a,b,24,side=up)";
    const layout = layoutOf(source);
    const grace = layout.hosts.find(({ node }) => node instanceof GraceTemporal)?.node;
    const hairpin = layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@dyn"));
    assert(grace instanceof GraceTemporal && hairpin, "expected a grace and a hairpin");
    const [region] = hairpin.regions;
    const top = Math.min(...grace.graces.map(member => layout.hostOf(member)!.box.y));
    assert(region.y + region.h <= top + 1e-6, source);
});

test("repeated placement synchronization and painting do not accumulate offsets", () => {
    for (const source of [
        "@adjust(@up(1,3), dx=3px, dy=-4px) 2",
        "@adjust(@grace(@box(1,padding=5px),{@box({2 3},padding=8px)}),dx=7px,dy=-4px) 2",
        "@adjust({1@a}, dx=5px) 2@b @tie(a,b,height=60px)",
        "@head(left={@text(L)}, center={@box(@text(C))}, right={@text(R)}) @br() 1",
    ]) {
        const layout = layoutOf(source);
        const boxes = layout.hosts.map(object => ({ ...object.box }));
        const commands = recordCommands(layout);
        for (let repeat = 0; repeat < 2; repeat++) {
            for (const host of layout.hosts) placeMembers(host);
            deepStrictEqual(recordCommands(layout), commands);
            deepStrictEqual(layout.hosts.map(host => host.box), boxes);
        }
    }
});

test("综合样例的每个 LayoutBox 都有效且保持横向顺序", () => {
    // 数字、升降号、减时线、小节线、延音与文本
    const result = layoutOf(`1 #2'./ | - @text("进入")`);
    strictEqual(result.hosts.length, 5);

    let previousX = -Infinity;
    for (const { box } of result.hosts) {
        assert([box.x, box.y, box.w, box.h, box.anchor, box.visualAxis].every(Number.isFinite), "Every LayoutBox field must be finite");
        assert(box.w > 0 && box.h > 0, "Visible objects must have positive size");
        assert(box.anchor >= 0 && box.anchor <= box.w && box.visualAxis >= 0 && box.visualAxis <= box.h,
            "anchor and visualAxis must stay inside the box");
        assert(box.x >= previousX, "Single-track objects must keep horizontal order");
        previousX = box.x;
    }

    const decoratedNote = result.hosts[1];
    assert(decoratedNote.decorations.length === 3, "octave dots, dot and div must create independent decorations");
    assert(decoratedNote.box.w > sizeOf(decoratedNote.node) * 0.62, "dot must extend the note width");
    assert(getLayoutBounds(decoratedNote).h > sizeOf(decoratedNote.node), "div or octave dots must extend occupied height");
});

test("增时线与附点之间保留细小间隙", () => {
    const commands = recordCommands("1 -.");
    const dash = commands.find(command => command.kind === "rect");
    const dot = commands.find(command => command.kind === "circle");
    assert(dash && dot, "应绘制一根增时线和一个附点");

    const gap = dot.cx - dot.r - (dash.x + dash.w);
    assert(gap > 0 && gap < 22 * 0.2, `增时线与附点应留一丁点间隙，实际为 ${gap}px`);
});

test("solver 替换正文行、hook 子区间与子域的求解算法", () => {
    // 次数 = 正文行 + 各内层排版：@box 定宽区间、@head 三槽、@grace 倚音子域；复合体的单个成员直接按占用放置，不经求解
    for (const [source, expected] of [
        ["@box({1 2}, width=100px) 3", 2],
        ["@head(left={@text(L)}, center={@text(C)}, right={@text(R)})", 4],
        ["@up(1,3,5) 2", 1],
        ["@grace(3,{1 2})", 2],
    ] as const) {
        let calls = 0;
        const counted = compileScore(source, { solver: (...args) => (calls++, solveSpring(...args)) }).layout;
        strictEqual(calls, expected, source);
        deepStrictEqual(recordCommands(counted), recordCommands(source), source);
    }
});

/** 简单的单音时间列，默认居中、零间隙。 */
function cell(track: Track, t: number, options: { w?: number; T?: Fraction; alpha?: number; alpha_R?: number } = {}) {
    const { w = 10, T = Fraction.ONE, alpha = 0, alpha_R = alpha } = options;
    return layoutElement({ alpha_L: alpha, alpha_R }, { x: 0, w, anchor: w / 2 }, { t: new Fraction(t), T, track });
}

test("同一行的轨像一条轨一样互相避让：占位不重复计宽，钩子读写的仍是各元素自己的占用", () => {
    const [a, b] = [new Track(), new Track()];
    const row = [0, 1, 2].map(t => cell(a, t));
    let seen: number[] = [];
    layoutHorizontal([[row[0]], [row[1], cell(b, 1, { w: 30 })], [row[2]]], Infinity, {
        rowOf: () => a,
        hooks: [{ start: 1, end: 1, hook: ({ edge }) => { seen = [edge(1, "L", a), edge(1, "L", b)]; } }],
    });
    deepStrictEqual(row.map(anchorX), [5, 25, 45]);
    deepStrictEqual(seen, [5, 15]);
    // 不同轨的相邻元素之间也留出两侧的自然间隙
    const left = cell(a, 0, { alpha: 2 });
    const right = cell(b, 1, { w: 30, alpha: 2 });
    layoutHorizontal([[left], [right]], Infinity, { rowOf: () => a });
    strictEqual(right.box.x - (left.box.x + left.box.w), 4);
});

test("同列同轨溢出元素按节点可查，且无锁乱序 hook 仍按末列与内层顺序执行", () => {
    const [a, b, other] = [new Track(), new Track(), new Track()];
    // 单轨与多轨下，同列同轨较短元素落在溢出槽，按节点查询仍能各自命中
    for (const extra of [[], [cell(b, 0, { w: 40 })]]) {
        const long = cell(a, 0, { w: 20 });
        const short = cell(a, 0, { T: new Fraction(1, 2), w: 6 });
        const alien = cell(other, 0);
        let seen: number[] = [];
        const hook: HorizontalLayoutHook = ({ edge }) => {
            seen = [long, short, alien].map(item => edge(0, "L", item.time as TemporalNodeBase));
        };
        layoutHorizontal([[short, long, ...extra]], Infinity, { hooks: [{ start: 0, end: 0, hook }] });
        deepStrictEqual(seen, [10, 3, 0]);
    }
    // 无锁 hook 乱序登记时，仍按末列升序、同末列首列降序、同区间保持登记顺序
    const order: string[] = [];
    const cols = [0, 1, 2].map(t => [cell(a, t)]);
    const hooks = [[0, 2, "0-2a"], [1, 2, "1-2"], [0, 2, "0-2b"], [0, 0, "0-0"]] as const;
    layoutHorizontal(cols, Infinity, {
        hooks: hooks.map(([start, end, label]) => ({ start, end, hook() { order.push(label); } })),
    });
    deepStrictEqual(order, ["0-0", "1-2", "0-2a", "0-2b"]);
});

test("居中分组的成员附件伸到宿主内容上方时分组让位，宿主与成员的附件不重叠", () => {
    const lowered = lower("1 @voices(@voice(2))");
    const [host, member] = lowered.columns.flat().filter(node => node.ast instanceof NoteNode);
    const band = (node: TemporalNodeBase): LayoutAttachment => ({
        layer: "foreground",
        endPoints: [node],
        createGeometry({ hostOf, getVisualAxis }) {
            // 宿主的带只在宿主音符上方，成员的带从左边一直伸到成员音符。
            const { x, w } = hostOf(node).box;
            const span = node === host ? { x, w } : { x: -1000, w: x + 1000 };
            return { regions: [{ ...span, y: getVisualAxis(node.track) - 30, h: 10 }], paint() {} };
        },
    });
    lowered.attachments.push(band(host), band(member));
    const [a, b] = layoutDocument(lowered, layoutContext).attachments.slice(-2).map(({ regions: [r] }) => r);
    assert(a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6, "member attachments must make the centered group yield");
});

test("列间隔是硬间隔：挤压只压缩弹性部分，列序不反转", () => {
    const track = new Track();
    for (const limit of [50, 30, 5]) {
        const cells = [cell(track, 0), cell(track, 1)];
        layoutHorizontal(cells.map(item => [item]), limit, {
            hooks: [{ start: 1, end: 1, hook: ({ separate }) => separate(1, 40) }],
            fillMinRatio: 0,
        });
        const [a, b] = cells.map(anchorX);
        assert(b - a >= 40 - 1e-6, `${limit}: 间隔不得被压缩`);
        if (limit === 50) assert(nearly(a, 5) && nearly(b, 45), "放得下间隔时首尾仍贴墙");
    }
    // 刚性组的跨度同样不可压缩：页宽放不下定宽框时溢出，后一音不能退到框里
    for (const width of [220, 190, 175]) {
        const anchors = layoutOf(`@page(width=${width}px,left=20px,right=20px) @box({1 2},width=150px,padding=0px,stroke=0px) 3`).hosts
            .filter(host => host.node.kind === "note").map(anchorX);
        assert(anchors.every((x, i) => i === 0 || x >= anchors[i - 1] - 1e-6), `${width}: 列序不得反转 ${anchors}`);
    }
});

test("段距：紧排的段不分走弹性，与已解区间部分交叉的求解报错", () => {
    const track = new Track();
    const cells = (count = 3) => Array.from({ length: count }, (_, t) => [cell(track, t, { alpha: 8 })]);
    const anchors = (columns: ReturnType<typeof cells>) => columns.map(([item]) => anchorX(item));
    // 有自由段时紧排段贴着占用，跨度的自然距离全由自由段承担
    let columns = cells();
    layoutHorizontal(columns, Infinity, { hooks: [{ start: 0, end: 2, hook: context => { context.snug(0); widenSpan(context, 0, 2, 0, 100); } }] });
    const [a, b, c] = anchors(columns);
    assert(nearly(b - a, 10) && nearly(c - a, 100), `${b - a} ${c - a}`);
    throws(() => layoutHorizontal(cells(), Infinity, { hooks: [
        { start: 1, end: 2, hook: ({ lock }) => void lock(Infinity), locks: true },
        { start: 0, end: 1, hook: ({ lock }) => void lock(120, 0), locks: true },
    ] }), /nest or be disjoint/);
    throws(() => layoutHorizontal(cells(), Infinity, { hooks: [{ start: 0, end: 1, hook: ({ lock }) => void lock(Infinity) }] }), /Only locking/);
    // 跨入内锁而推迟的约束仍先于同首列、包住它的外锁，与登记顺序无关
    const nest: { start: number; end: number; hook: HorizontalLayoutHook; locks?: boolean }[] = [
        { start: 0, end: 3, hook: ({ lock }) => void lock(200, 0), locks: true },
        { start: 2, end: 3, hook: ({ lock }) => void lock(50, 0), locks: true },
        { start: 0, end: 2, hook: ({ widen }) => widen(0, 105) },
    ];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        columns = cells(4);
        layoutHorizontal(columns, 400, { hooks: order.map(i => nest[i]) });
        const [x0, x1, , x3] = anchors(columns);
        assert(x1 - x0 >= 105 - 1e-6 && nearly(x3 - x0, 190), `${order}: ${anchors(columns)}`);
    }
    // 墙外没有弹性余量：自然布局恰好放得下的区间撑满时不被挤压，与不撑满时的间距相同
    columns = [8, 20, 8].map((alpha_R, t) => [cell(track, t, { alpha: 8, alpha_R })]);
    layoutHorizontal(columns, 74, { fillMinRatio: 0 });
    deepStrictEqual(anchors(columns), [5, 31, 69]);
});

test("占位元素只继承同列内容的自然间隙，不继承关系或微调留出的空白", () => {
    const source = "@stack({1/ @slide(2/) 3}, {4. 5/})";
    const slide = lower(source).attachments.filter(isLayoutAttachment).find(item => item.kind === "slide")!;
    let column: Parameters<HorizontalSolver>[0][number] | undefined;
    compileScore(source, {
        solver: (columns, ...rest) => {
            column ??= columns.find(col => col.some(({ time, WL, box }) =>
                time.t.equals(slide.endPoints![0].t) && "kind" in time && WL > box.anchor));
            return solveSpring(columns, ...rest);
        },
    });
    const [spaced] = column!.filter(element => "kind" in element.time);
    const placeholders = column!.filter(element => !("kind" in element.time));
    assert(placeholders.length > 0 && placeholders.every(element => element.margin_L < spaced.WL),
        "滑音的留白是该元素的刚性约束，不能变成其他轨占位的弹簧余量");
});

test("自定义求解算法按时值等比排列，@box 定宽仍由框架保证", () => {
    const anchors = compileScore("@key(C) @meter(4,4) 1 - 2 3", { solver: proportionalSolver, horizontalOnly: "natural" })
        .layout.hosts.slice(-4).map(anchorX);
    anchors.slice(1).forEach((x, i) => assertNear(x - anchors[i], 24, "每拍应相距 24px"));
    const { layout } = compileScore("@box({1 2 | 3 4}, padding=0px, stroke=0px, width=200px) 5", { solver: proportionalSolver });
    const [first, , , , last] = layout.hosts;
    assertNear(last.box.x + last.box.w - first.box.x, 200, "定宽 @box 的成员跨度由框架撑满，不依赖算法");
});

test("所有行超过半页时横向撑满，短行保持自然宽度", () => {
    const ends = (body: string, options = "") => {
        const layout = layoutOf(`@page(width=200px,left=10px,right=10px${options}) ${body}`);
        const line = layout.hosts.filter(host => layout.lineOf(host.node) === 0);
        const { x, w } = line.at(-1)!.box;
        return { left: line[0].box.x, right: x + w };
    };
    for (const body of ["1 2 3 4 @br() 5", "1 2 3 4 5 6 7 1 2 3 @br() 4", "1 2 3 4"]) {
        const { left, right } = ends(body);
        assertNear(left, 10, body);
        assertNear(right, 190, body);
    }
    for (const body of ["1 2 @br() 3", "1 2"]) assert(ends(body).right < 100, body);
    assert(ends("1 2 3 4 @br() 5", ",fillRatio=1").right < 190, "fillRatio controls expansion");
});

test("可见附件保留最终区域与源码范围", () => {
    for (const source of [
        `@box({1/@a 2/@b @tie(a,b) @beam(a,b)}, 2px, 1px) @tuplet({3 4}, 3)`,
        `@voices(@voice({1 2}, A, "你 好"), @voice({3 4}, B))`,
    ]) {
        const layout = layoutOf(source);
        const visibleAttachments = layout.attachments.filter(attachment => attachment.regions.length > 0);
        assert(visibleAttachments.length > 0, "the source mapping sample must create visible attachments");
        for (const { sourceSpan } of visibleAttachments) {
            assert(sourceSpan && sourceSpan.start >= 0 && sourceSpan.end <= source.length, source);
        }
    }

    const autoSource = `1/ 2/`;
    const autoBeam = layoutOf(autoSource).attachments.find(attachment => attachment.regions.length > 0);
    assert(autoBeam?.sourceSpan?.start === 0 && autoBeam.sourceSpan.end === autoSource.length,
        "an automatic attachment must map to the source range covered by its endpoints");
});

test("字号选项与解析期字号驱动所有几何缩放", () => {
    const small = layoutOf(`1.// |`, 20).hosts;
    const large = layoutOf(`2.// |`, 40).hosts;
    strictEqual(sizeOf(small[0].node), 20);
    for (let i = 0; i < 2; i++) {
        assert(nearly(large[i].box.w, small[i].box.w * 2) && nearly(large[i].box.h, small[i].box.h * 2),
            "dot, div and bar geometry must scale with the parse-time font size");
    }
});

test("重复调用 layoutDocument 重置 springConfig，不累乘连梁、小节线与谱头弹簧参数", () => {
    const lowered = lower(`@head(center={@text(标题)}, right={@text(作者)}) @br() 1/ 2/ | @up(3/, 5) 2>4 @arp({1^3})`);
    const snapshot = () => {
        const layout = layoutDocument(lowered, layoutContext);
        const hosts = layout.hosts.map(({ box, springConfig }) => ({ box: { ...box }, springConfig: { ...springConfig } }));
        return { hosts, commands: recordCommands(layout) };
    };
    const expected = snapshot();
    for (let pass = 0; pass < 2; pass++) deepStrictEqual(snapshot(), expected, `pass ${pass + 1}`);
});

const denseStart = "1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - |";
const denseMiddle = "1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |";

function barAnchors(page: string, ...rows: string[]) {
    const layout = layoutOf(`${page} ${rows.join(" @br() ")}`);
    return Array.from({ length: layout.lineCount }, (_, line) => layout.hosts
        .filter(host => layout.lineOf(host.node) === line && host.node.mergeKey === MERGE_KEY_ANCHOR)
        .map(anchorX));
}

function expectAligned(actual: number[], expected: number[], message?: string) {
    strictEqual(actual.length, expected.length, message);
    actual.forEach((x, i) => assertNear(x, expected[i], message));
}

test("相邻同小节数的无挤压撑满行通过注水投影对齐内部小节线，并兼容行首尾记号与定宽休止", () => {
    const page = "@page(width=900px)";
    // 行首调号、拍号与反复线不同，内部小节线仍对齐。
    const [first, second] = barAnchors(page,
        "@key(G) @meter(4,4) |: 1 2 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 5 4 3 | 2 - - - |",
        `${denseMiddle}||`);
    strictEqual(first.slice(1, -1).length, 3);
    expectAligned(first.slice(1, -1), second.slice(0, -1));

    // 两行单独有余量，但包络总宽超限时优先对齐首末内部小节线。
    const tight = "@page(width=620px,left=10px,right=10px,fillRatio=0)";
    const lineA = "1 2 | 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 7 | 1' 2' |";
    const lineB = "1 2 | 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ 6'/ 7'/ | 1' 2' |";
    const [a, b] = barAnchors(tight, lineA, lineB);
    const [singleA] = barAnchors(tight, lineA);
    const [singleB] = barAnchors(tight, lineB);
    for (const index of [0, 2]) assertNear(a[index], b[index]);
    assert(Math.abs(a[1] - b[1]) < Math.abs(singleA[1] - singleB[1]), "中间小节线应消耗可用余白向邻行靠拢");

    const regular = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 - - - |";
    const four = barAnchors(page, denseStart, regular, regular, "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 1'/ 7/ 6/ 5/ 4/ 3/ 2/ 1/ |");
    for (let i = 1; i < 4; i++) expectAligned(four[i].slice(0, -1), four[0].slice(0, -1), `第 ${i} 行对齐首行`);

    // 4 → 2 → 4 小节共用细网格，中间行的中分线与上下行的第二根小节线对齐。
    const two = "1 2 3 4 5/ 6/ 7/ 1'/ | 2/ 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3' 4' |";
    const [top, mid, bottom] = barAnchors(page, denseStart, two, denseMiddle).map(bars => bars.slice(0, -1));
    deepStrictEqual([top.length, mid.length, bottom.length], [3, 1, 3]);
    assertNear(mid[0], top[1]);
    assertNear(mid[0], bottom[1]);
    expectAligned(top, bottom);

    const [rest, notes] = barAnchors("@page(fillRatio=0.3) @meter(4,4)",
        "| 1 2 3 4 | @rest(1,width=100px) | 5 6 7 1' |", "| 1 2 3 4 | 5 6 | 7 1' 2' 3' |");
    strictEqual(rest.slice(1, -1).length, 2);
    expectAligned(rest.slice(1, -1), notes.slice(1, -1), "含定宽休止的邻行对齐");
});

test("段内各行须整除最大小节数：2、6、4 小节相邻时 2 小节行的段不并入 4 小节行", () => {
    const page = "@page(width=1000px, fillRatio=0)";
    const two = "1 2 3 4 | 5 6 7 1' |";
    const six = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 2 3 4 5 | 1 - - - |";
    // 首小节加密，使 4 小节行一旦误入段就会可观测地拉动 2 小节行的小节线
    const four = "1// 2// 3// 4// 5// 6// 7// 1'// 1// 2// 3// 4// 5// 6// 7// 1'// | 5 6 7 1' | 2 3 4 5 | 1 - - - |";
    // 末行 5 小节与其余行都不成倍数，只用来让被比较的行都不是末行
    const five = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 1 - - - |";
    const mixed = barAnchors(page, two, six, four, five);
    const pair = barAnchors(page, two, six, five);
    const tail = barAnchors(page, six, four, five);
    expectAligned(mixed[0], pair[0]);
    expectAligned(mixed[1], pair[1]);
    expectAligned(mixed[2], tail[1]);
});

test("整段超宽退回邻行对齐时，相邻的相同行共用对齐窗口", () => {
    const bar = (n: number) => Array.from({ length: n }, (_, i) => i % 7 + 1).join(" ");
    const row = (a: number, b: number) => `${bar(a)} | ${bar(b)} |`;
    const bars = barAnchors("@page(width=640px, fillRatio=0)", row(18, 3), row(7, 7), row(7, 7), row(3, 18));
    expectAligned(bars[1], bars[2]);
});

test("向邻行对齐时守住本行的版心：公共可调的小节退到底线仍容不下时，放开本行其余可调的小节", () => {
    const layout = layoutOf("@page(width=620px,left=10px,right=10px,fillRatio=0) @meter(1,4) "
        + "@box(1,width=130px) | 2 | @box(3,width=130px) @br() | 1 | @rest(1,width=400px) | 3");
    const right = Math.max(...layout.hosts.map(host => host.box.x + host.box.w),
        ...layout.attachments.flatMap(item => item.regions.map(region => region.x + region.w)));
    assert(right <= 610 + 1e-6, `${right}`);
});

test("chooseLineBreaks 按全局失衡最小选择断点，并处理超宽单段、空段、首行起点与续行前缀", () => {
    const segs = (widths: number[], x = 0) => widths.map(w => w < 0 ? { left: Infinity, right: -Infinity } : { left: x, right: x += w });
    for (const [widths, breaks] of [
        [[], []], [[200], []], [[200, 200, 200, 200], [1]], [[200, 600, -1, 200], [0, 1]],
    ]) deepStrictEqual(chooseLineBreaks(segs(widths), 400), breaks, widths.join(" "));
    deepStrictEqual(chooseLineBreaks(segs([100, 100, 100, 100]), 1000, { maxSegments: 2 }), [1]);
    deepStrictEqual(chooseLineBreaks(segs([200, 200, 200], 120), 400, { originLeft: 0, continuationPrefix: 120 }), [0, 1]);
});

test("强制换页两侧的行不参与彼此的小节线对齐", () => {
    const page = "@page(width=900px, fillRatio=0)";
    const [first, second] = barAnchors(page, denseStart, denseMiddle);
    expectAligned(first, second, "同页相邻行应对齐");
    const [before, after] = barAnchors(page, `${denseStart} @page() ${denseMiddle}`);
    expectAligned(before, barAnchors(page, denseStart)[0], "换页前的行保持单行排版");
    expectAligned(after, barAnchors(page, denseMiddle)[0], "换页后的行保持单行排版");
});

test("附件依赖：互相读取或读取后测的附件抛错，声明后按依赖顺序测量；整行查询不按版心裁剪", () => {
    for (const reversed of [false, true]) {
        const lowering = lower("1");
        const node = visibleNodes(lowering)[0];
        const a: LayoutAttachment = probe({ kind: "a", reads: () => reversed ? [b, node] : [node, b] });
        const b: LayoutAttachment = probe({ kind: "b", reads: () => [node, a] });
        lowering.attachments.push(a, b);
        throws(() => layoutDocument(lowering, layoutContext), /read each other/);
    }
    for (const wholeLine of [false, true]) {
        const lowering = lower("1@a 2@b @tie(a,b)");
        const tie = lowering.attachments.find(isLayoutAttachment)!;
        Object.assign(tie, { line: 0 }); // 带 line 字段的附件仍按身份解析
        const proxy: LayoutAttachment = {
            layer: "foreground",
            reads: lines => [wholeLine ? lines[0] : tie.endPoints![0]],
            createGeometry: context => context.geometryOf(tie)!,
        };
        lowering.attachments.unshift(proxy);
        const run = () => layoutDocument(lowering, layoutContext);
        throws(run, /declare it in reads/);
        proxy.reads = lines => wholeLine ? [lines[0], tie] : [tie];
        const [copy, original] = run().attachments;
        deepStrictEqual(copy.regions, original.regions);
    }

    const lowering = lower("1 @br() 2");
    const [note] = visibleNodes(lowering);
    let offset = NaN;
    const high: LayoutAttachment = {
        kind: "high", layer: "foreground", reads: () => [note],
        createGeometry: context => ({
            ...emptyGeometry(), occupancy: [{ x: 5, y: context.hostOf(note).box.y - 100, w: 5, h: 5 }],
        }),
    };
    lowering.attachments.push(high, probe({ kind: "probe", reads: () => [note, high] }, context => {
        offset = context.getRangeExtents()!.top - context.hostOf(note).box.y;
    }));
    layoutDocument(lowering, layoutContext);
    assertNear(offset, -100, "整行查询要计入版心外单独申报的占用");
});

test("geometryOf 复用绘制区域和画法，副本按自己的区域占位", () => {
    const layout = layoutWithAttachments("1", lowering => {
        const original: LayoutAttachment = {
            layer: "foreground", endPoints: visibleNodes(lowering),
            createGeometry: () => ({
                regions: [{ x: 40, y: -100, w: 5, h: 5 }], occupancy: [],
                paint(painter) { painter.drawRect(40, -100, 5, 5); },
            }),
        };
        return [original, { layer: "foreground", reads: () => [original], createGeometry: ctx => ctx.geometryOf(original)! }];
    });
    const [original, copy] = layout.attachments;
    deepStrictEqual(copy.regions, original.regions);
    deepStrictEqual(attachmentCommands(copy), attachmentCommands(original));
    assertNear(copy.regions[0].y, layout.pages[0].config.marginTop);
});

test("行结构取自定尺寸时的主体：空槽从所在分组开始", () => {
    const source = "@voices(@voice(1@a), @voice(2@c)) @br() 3,, @voices(@voice({4 5 6}), @voice({})) @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)";
    const layout = layoutOf(source);
    const three = layout.hosts.find(host => layout.lineOf(host.node) === 1 && host.node.ast instanceof NoteNode)!;
    const [tie] = regionsOnLine(layout, "tie", 1);
    const { x, w } = getLayoutBounds(three);
    assert(tie.x >= x + w, "中间行的空槽从声部分组的首个主体开始，不压住分组前的音符与括线");
});

test("分组的附件越过宿主行的主体时分组排到宿主之外；只有声部名的空槽从声部名之后开始", () => {
    for (const [source, kind, line] of [
        ["@voices(@voice({4 5}), @voice({6@c})) 3,, @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)", "tie", 0],
        ["@voices(@voice({4 5}), @voice({6@c 7})) 3,, @br() @voices(@voice(1), @voice(2@d)) @ottava(c, d, 1)", "ottava", 0],
        ["@voices(@voice(1@a), @voice(2@c)) @br() 3,, @voices(@voice({}), @voice({})) @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)", "tie", 1],
    ] as const) {
        const layout = layoutOf(source);
        const regions = regionsOnLine(layout, kind, line);
        const notes = layout.hosts.filter(({ node }) => layout.lineOf(node) === line && node.ast instanceof NoteNode)
            .map(host => getLayoutBounds(host, true));
        assert(regions.length > 0 && regions.every(region => notes.every(note => disjoint(region, note))), source);
    }
});

test("分部内的临时声部缺席时落在宿主上，行与轴一致", () => {
    const lowered = lower("@stack(1, 2, 3) @br() @stack(4, 5) @br() 6");
    const [, third] = lowered.rootTrack.groups[0].members;
    let measured = false;
    lowered.attachments.push(probe({ reads: lines => [lines[1]] }, context => {
        strictEqual(context.rowOf(third), lowered.rootTrack);
        strictEqual(context.getVisualAxis(third), context.getVisualAxis(lowered.rootTrack));
        measured = true;
    }));
    layoutDocument(lowered, layoutContext);
    assert(measured, "第三个分支这一行缺席，不占槽");
});

test("只靠贯穿在场的声部照样有槽：分开、合在一起或多读整行，各声部的轴都相同", () => {
    const centers = (variant: "split" | "joint" | "view") => {
        const lowered = lower("@voices(@voice(1),@voice(2)) @br() 3");
        const [a, b] = lowered.rootTrack.groups[0].members;
        const band = (tracks: Track[], view: boolean): LayoutAttachment => ({
            kind: "band",
            layer: "background",
            reads: lines => [...tracks.map(track => ({ line: 1, track, through: true })), ...view ? [lines[1]] : []],
            // 横向避开这一行的主体：与宿主行的主体相交的行内容会让分组排到宿主之外
            createGeometry: context => ({ regions: tracks.map(track => ({ x: 300, y: context.getVisualAxis(track), w: 20, h: 0 })), paint() {} }),
        });
        lowered.attachments.push(...variant === "split" ? [band([a], false), band([b], false)] : [band([a, b], variant === "view")]);
        return regionsOf(layoutDocument(lowered, layoutContext), "band").map(region => region.y);
    };
    const split = centers("split");
    assert(split[1] > split[0], "两个声部各有自己的槽");
    deepStrictEqual(centers("joint"), split);
    deepStrictEqual(centers("view"), split);
});

test("横向约束跟随端点：倚音里的定宽框在里面的连音线被隐藏或跨出块时照样定宽", () => {
    const source = "4@b @grace(1,{@box({2@a 3 @tie(a,b)},width=60px,padding=8px)})";
    const width = (notation?: NotationFactory) => firstRegion(compileScore(source, { notation }).layout, "box").w;
    const expected = 60 + 2 * 8 + 1;
    assertNear(width(), expected, "跨出块的连音线不带走框的横向约束");
    assertNear(width(() => ({ relation: attachment => attachment.kind === "tie" ? {} : undefined })), expected, "不画的关系不影响框的归属");
});

test("力度渐变逐行判断本轨所在的行有没有主体", () => {
    const lines = (source: string) => [...new Set(regionsOf(source, "dyn").map(region => region.line))];
    deepStrictEqual(lines("1@a @br() @voices(@voice(2),@voice(3)) @br() 4@b @dyn(a,b,24)"), [0, 2]);
    deepStrictEqual(lines("@voices(@voice(1@a),@voice(2)) @br() 3 @br() @voices(@voice(4@b),@voice(5)) @dyn(a,b,24)"), [0, 1, 2]);
});

test("定宽框首末列的内容越出另一端时，框外的邻居照样让开", () => {
    const check = (source: string, digit: string, side: "left" | "right") => {
        const layout = layoutOf(source);
        const bounds = layout.hosts.filter(host => host.node.visual).map(host => ({ host, ...getLayoutBounds(host) }));
        const text = bounds.reduce((a, b) => b.w > a.w ? b : a);
        const neighbor = bounds.find(({ host }) => noteAt(host.node, source, digit))!;
        if (side === "right") assert(neighbor.x >= text.x + text.w - 1e-6, source);
        else assert(neighbor.x + neighbor.w <= text.x + 1e-6, source);
    };
    check("1 @box({@text(XXXXXXXXXXXX) 3},width=48px,padding=0px,stroke=0px) 4", "4", "right");
    check("1 @box({3 @text(XXXXXXXXXXXX,align=right)},width=48px,padding=0px,stroke=0px) 4", "1", "left");
});

test("省略的尾行上的控制事件没有视图，读到它的附件在那里不成段", () => {
    const lowered = lower("1 @br()");
    lowered.attachments.push(probe({ endPoints: [lowered.columns.flat().at(-1)!] }));
    layoutDocument(lowered, layoutContext);
});

test("排版结果的空几何不跨轮共享", () => {
    const lowered = lower("1");
    lowered.attachments.push(probe({ kind: "empty", reads: () => [] }));
    const empty = () => layoutDocument(lowered, layoutContext).attachments.find(item => item.kind === "empty")!;
    (empty().regions as LayoutRegion[]).push({ x: 0, y: 0, w: 1, h: 1 });
    deepStrictEqual(empty().regions, []);
});

const pointGeometry = () => ({ regions: [{ x: 0, y: -2, w: 1, h: 1 }], paint() {} });

test("声明的读环不论登记顺序、读项顺序与在哪个域都报错，环里有一项读到外层也一样", () => {
    for (const order of ["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"]) for (const first of [true, false]) {
        for (const far of ["attachment", "node", "edge"] as const) for (const split of [false, true]) {
            const run = () => layoutWithAttachments("@grace(1,{2}) 3", lowering => {
                const [grace, outside] = lowering.columns.flat();
                assert(grace instanceof GraceTemporal);
                const [inner] = grace.graces;
                const make = (node: TemporalNodeBase, reads: LayoutAttachment["reads"]): LayoutAttachment =>
                    ({ layer: "foreground", endPoints: [node], reads, createGeometry: pointGeometry });
                const C = make(outside, () => [outside]);
                const away = { attachment: C, node: outside, edge: { line: 0, track: outside.track } }[far];
                const A = make(inner, lines => {
                    // split 时只有块里的声明成环，正文里 A 只读外层的 C。
                    if (split && lines[0].columnOf(inner) < 0) return [inner, C];
                    return first ? [inner, B, away] : [inner, away, B];
                });
                const B = make(inner, () => [inner, A]);
                const named: Record<string, LayoutAttachment> = { A, B, C };
                return [...order].map(key => named[key]);
            });
            throws(run, /read each other/, `${order} ${first} ${far} ${split}`);
        }
    }
});

test("跨域读取只按实段投影：读到的附件在这一行没有段，读者也不在这一行成段", () => {
    for (const source of ["2@a 3@b @tie(a,b)", "@grace(1,{2@a 3@b}) @tie(a,b)"]) {
        for (const [mode, expected] of [["hide", []], ["zero", []], ["empty", [0]], ["ink", [1]]] as const) {
            const seen: (number | undefined)[] = [];
            const notation: NotationFactory = lowering => {
                const tie = lowering.attachments.filter(isLayoutAttachment).find(item => item.kind === "tie")!;
                const reader: LayoutAttachment = {
                    layer: "foreground", reads: () => [tie],
                    createGeometry(context) {
                        seen.push(context.geometryOf(tie)?.regions.length);
                        return pointGeometry();
                    },
                };
                const painter: AttachmentPainter = mode === "hide" ? {} : {
                    reads: () => mode === "zero" ? [] : tie.endPoints!,
                    createGeometry: mode === "empty" ? emptyGeometry : pointGeometry,
                };
                return { relation: attachment => attachment === tie ? painter : undefined, attachments: [reader] };
            };
            compileScore(source, { notation });
            deepStrictEqual(seen, expected, `${source} ${mode}`);
        }
    }
});

test("跨行附件的中间行依托端点真正所在的轨：逆序多端点连音线在本行框架里测量，先于叠在本行之上的附件", () => {
    for (const tie of ["@tie(a,c,b)", "@tie(b,c,a)", "@tie(a,c)"]) {
        const source = `1@a @br() 2@b 3 @br() 4@c ${tie}`;
        const log: string[] = [];
        const notation: NotationFactory = lowering => {
            const two = lowering.columns.flat().find(node => noteAt(node, source, "2"))!;
            return {
                relation: attachment => attachment.kind !== "tie" ? undefined : {
                    reserve: attachment.reserve?.bind(attachment),
                    reads: attachment.reads?.bind(attachment),
                    createGeometry(context) {
                        log.push(`tie${context.line}`);
                        return attachment.createGeometry(context);
                    },
                },
                overlays: [probe({ reads: () => [two] }, () => log.push("probe"))],
            };
        };
        compileScore(source, { notation });
        assert(log.indexOf("tie1") >= 0 && log.indexOf("tie1") < log.indexOf("probe"), `${tie}：${log.join(" ")}`);
    }
});

test("居中分组的附件横跨宿主或兄弟分组的主体时让位，彼此错开时照旧居中", () => {
    const head = "@voices(@voice(1),@voice(2@a)) @br() ";
    const tail = " @br() @voices(@voice(1),@voice(2@b))";
    for (const middle of [
        "@voices(@voice(3),@voice(5)) 4",
        "@voices(@voice(3),@voice({})) 4",
        "@voices(@voice({3 6}),@voice({})) 4 @voices(@voice(7),@voice({}))",
        "@voices(@voice(3),@voice(5)) @voices(@voice(4))",
        "@voices(@voice(3),@voice(5)) @voices(@voice(6),@voice(4),@voice(7))",
    ]) for (const relation of ["@tie(a,b)", "@ottava(a,b,1)", "@dyn(a,b,24)"]) {
        const source = head + middle + tail + " " + relation;
        const layout = layoutOf(source);
        const four = layout.hosts.find(({ node }) => noteAt(node, source, "4"))!;
        const note = getLayoutBounds(four, true);
        const kind = relation.slice(1, relation.indexOf("("));
        for (const region of regionsOnLine(layout, kind, 1)) assert(disjoint(region, note), source);
    }
    const source = "@voices(@voice(3),@voice(5)) 4 @voices(@voice(7),@voice(1))";
    const layout = layoutOf(source);
    const axis = (digit: string) => axisY(layout.hosts.find(({ node }) => noteAt(node, source, digit))!);
    assertNear(axis("4") - axis("3"), axis("5") - axis("4"), "没有附件横跨时分组仍以宿主为中心，中间的空隙不算内容");
});

test("没有成员的分组调用不算注册：排列策略与分部归属同随首批成员", () => {
    const root = new Track();
    const spec = (samePart: boolean) => ({ laneKey: "same", samePart, measure: () => [] });
    const empty = spec(true), first = spec(false);
    root.group(empty, 0);
    const group = root.group(first, 2);
    assert(group.measure === first.measure && root.groups.length === 1, "首批成员的策略生效");
    assert(group.members.every(member => member.part === member), "分部归属也来自首批成员");
});

test("单主体框在作用域内容画出的墨迹外留出内边距，关系画出、隐藏、只预留或替换都与画出的框一致", () => {
    const inners = [
        "1", "@tremolo(1)", "@slide(1)", "@slide(1,side=pre,direction=down)", "@box(@tremolo(1),padding=2px)",
        "@box(@slide(1),padding=2px)", "{@set(fontsize=36px) @slide(1)}",
        // 墨迹按画出的形状：箭翼高出杆，斜线越出缩小的字身或小字号的成员
        "@slide(@symbol(tenuto,size=72px),direction=down)", "@adjust(@tremolo(1),db=-9px)", "@tremolo(@up({@set(fontsize=6px) 1},2))",
        // 复合体内部的关系不在框的作用域里
        "@down(@slide(1),3)", "@arp(@down(@slide(1),3))",
    ];
    type Painter = (attachment: LayoutAttachment) => AttachmentPainter;
    const painters: Record<string, Painter | undefined> = {
        draw: undefined,
        hide: () => ({}),
        reserve: item => ({ reserve: item.reserve!.bind(item) }),
        copy: item => ({ reserve: item.reserve!.bind(item), createGeometry: item.createGeometry.bind(item) }),
    };
    const compile = (source: string, painter?: Painter) => compileScore(source, {
        notation: () => ({ relation: item => item.kind === "slide" || item.kind === "tremolo" ? painter?.(item) : undefined }),
    }).layout;
    const frameOf = (layout: DocumentLayoutResult) => {
        const frames = regionsOf(layout, "box");
        return {
            left: Math.min(...frames.map(frame => frame.x)),
            right: Math.max(...frames.map(frame => frame.x + frame.w)),
            top: Math.min(...frames.map(frame => frame.y)),
            bottom: Math.max(...frames.map(frame => frame.y + frame.h)),
        };
    };
    for (const inner of inners) for (const [mode, painter] of Object.entries(painters)) {
        if (inner === "1" && painter) continue; // 普通音符没有可替换的滑音或震音附件。
        for (const side of ["up", "down"]) for (const gap of [6, 0]) {
            const layout = compile(`@${side}(@box(${inner},padding=10px),2,gap=${gap}px)`, painter);
            const [, other] = layout.hosts[0].members!.map(member => member.host);
            const frame = frameOf(layout);
            const clearance = side === "up" ? frame.top - other.box.y - other.box.h : other.box.y - frame.bottom;
            assertNear(clearance, gap, `${inner} ${side} ${mode}`);
        }
        // 无框时按主体与内框的并集留白，有框时邻居只须让开实际的框线。
        const gaps = (framed: boolean) => {
            const content = framed ? `@box(${inner},padding=10px)` : inner;
            const source = `0 ${content} 2`;
            const layout = compile(source, painter);
            const before = getLayoutBounds(layout.hosts[0]);
            const after = getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.lastIndexOf("2"))!);
            const frame = frameOf(layout);
            const { x, w } = getLayoutBounds(layout.hosts[1]);
            const left = framed ? frame.left : Math.min(frame.left, x);
            const right = framed ? frame.right : Math.max(frame.right, x + w);
            return [left - before.x - before.w, after.x - right];
        };
        const natural = gaps(false);
        gaps(true).forEach((gap, i) => {
            const delta = gap - natural[i];
            assert(mode === "reserve" ? delta > -1e-6 : nearly(delta, 0), `${inner} ${mode}: ${delta}`);
        });
    }
    // 内容没有墨迹时与绘制一样没有框，也不为框预留
    const empty = "@adjust(1,dl=-50px,dr=-50px,dt=-50px,db=-50px)";
    const boxed = compile(`0 @box(${empty},padding=10px) 2`);
    deepStrictEqual(regionsOf(boxed, "box"), []);
    deepStrictEqual(getLayoutBounds(boxed.hosts[1]), getLayoutBounds(compile(`0 ${empty} 2`).hosts[1]));
    // 定宽框让画出的内容居中，宽度只须容下它
    for (const inner of ["1", "@slide(1)", "@tremolo(1)", "@box(@slide(1),padding=2px)"]) {
        const free = frameOf(compile(`@box(${inner},padding=0px,stroke=0px)`));
        for (const extra of [0.01, 6]) {
            const layout = compile(`0 @box(${inner},width=${free.right - free.left + extra}px,padding=0px,stroke=0px) 2`);
            const frame = regionsOf(layout, "box").at(-1)!;
            const ink = layout.attachments.flatMap(item => item.regions).filter(region => region !== frame);
            ink.push(getLayoutBounds(layout.hosts[1], true));
            assertNear(Math.min(...ink.map(box => box.x)) - frame.x, extra / 2, inner);
            assertNear(frame.x + frame.w - Math.max(...ink.map(box => box.x + box.w)), extra / 2, inner);
        }
    }
});

test("读到语义附件、没登记的附件、别处的行结构或认不出的对象时报错", () => {
    for (const kind of ["semantic", "unregistered", "line", "track"] as const) {
        const lowered = lower("1");
        const [host] = lowered.columns.flat();
        const semantic = { sourceSpan: { start: 0, end: 1 } };
        const invalid = {
            semantic: semantic as unknown as AttachmentRead,
            unregistered: probe({ endPoints: [host] }),
            line: { line: -1, track: host.track },
            track: { line: 0, track: new Track() },
        };
        lowered.attachments.push(semantic, probe({ reads: () => [host, invalid[kind]] }));
        throws(() => layoutDocument(lowered, layoutContext), /outside the layout/, kind);
    }
});

test("查询没有视图的谱面行、读没登记的附件或框架外的轨报错，同一个附件登记两次报错", () => {
    const queries: Record<string, (ctx: AttachmentLayoutContext, track: Track, line: number) => unknown> = {
        rowOf: (ctx, track, line) => ctx.rowOf(track, line),
        lineSpan: (ctx, track, line) => ctx.lineSpan(line, track),
        pageOfLine: (ctx, _track, line) => ctx.pageOfLine(line),
        geometryOf: ctx => ctx.geometryOf(probe({})),
        getRangeExtents: ctx => ctx.getRangeExtents({ left: 1, right: 1 }, new Track()),
    };
    for (const [name, query] of Object.entries(queries)) {
        let failures = 0;
        layoutWithAttachments("1 @br() @program(5)", (lowering, { lineOf }) => {
            const nodes = lowering.columns.flat();
            const tail = nodes.at(-1)!;
            return [probe({ endPoints: [nodes[0]] }, context => {
                const line = lineOf(tail);
                // 失败的查询不留下半成品，再问一次照样报错。
                for (let i = 0; i < 2; i++) {
                    throws(() => query(context, tail.track, line), name);
                    failures++;
                }
            })];
        });
        strictEqual(failures, 2, name);
    }
    const twice: NotationFactory = lowering => {
        const item = probe({ endPoints: lowering.columns.flat() });
        return { attachments: [item], overlays: [item] };
    };
    throws(() => compileScore("1", { notation: twice }), /registered twice/);
});

test("让位只比横向：压在别的主体之下的连音线与零高的连谱号占位照样让居中分组让开", () => {
    for (const source of [
        "@voices(@voice(1),@voice({@up(3,7) 2@a})) 4 @br() @voices(@voice(1),@voice(2@b)) @tie(a,b)",
        "@voices(@voice(1),@voice({3''' 2@a})) 4 @br() @voices(@voice(1),@voice(2@b)) @tie(a,b)",
        "@up(1,5) 6@a @voices(@voice({4 5}),@voice({6 7})) @br() 5@b @tie(a,b)",
        "1@a @voices(@voice({}),@voice({})) @br() 2@b @tie(a,b)",
    ]) {
        const layout = layoutOf(source);
        const inks = [
            ...layout.hosts.filter(host => layout.lineOf(host.node) === 0).map(host => getLayoutBounds(host, true)),
            ...regionsOnLine(layout, "voices", 0),
        ].filter(rect => rect.w > 0 && rect.h > 0);
        const ties = regionsOnLine(layout, "tie", 0);
        assert(ties.length > 0 && ties.every(tie => inks.every(ink => disjoint(tie, ink))), source);
    }
});

test("被贯穿的空分支只靠贯穿在场时，轴不随它上方的占用移到宿主下面", () => {
    const gaps = [undefined, -14, -60].map(y => {
        let gap = NaN;
        layoutWithAttachments("@stack(1,2) @br() 3", ({ rootTrack }) => {
            const [track] = rootTrack.groups[0].members;
            const band: LayoutAttachment = {
                layer: "foreground",
                reads: () => [{ line: 1, track, through: true }],
                createGeometry: () => ({ regions: y === undefined ? [] : [{ x: 80, y, w: 8, h: 1 }], paint() {} }),
            };
            const reader = probe({ reads: lines => [lines[1]] }, context => {
                gap = context.getVisualAxis(track) - context.getVisualAxis(rootTrack);
            });
            return [band, reader];
        });
        return gap;
    });
    assert(gaps.every(gap => nearly(gap, gaps[0])) && gaps[0] < 0, gaps.join(" "));
});

test("横向查询只接触边缘时不含那个主体，初测与重测一致", () => {
    for (const dx of [16.0159, 16.016, 16.0161]) {
        const seen: boolean[][] = [];
        layoutWithAttachments(`@adjust(1,dx=${dx}px) @adjust(2,dx=17px)`, lowering => {
            const endPoints = lowering.columns.flat();
            return [probe({ endPoints }, context => {
                const { x, w } = context.hostOf(endPoints[0]).box;
                const hit = (left: number) => !!context.getRangeExtents({ left, right: x + w + 1 });
                seen.push([hit(x + w), hit(x + w - 0.01)]);
            })];
        });
        deepStrictEqual(seen, [[false, true], [false, true]], String(dx));
    }
});

test("横向查询里横坐标相同的主体与附件同进同出，不随坐标的量级变化", () => {
    for (const margin of [40, 1100, 3000]) {
        const hits: number[][] = [];
        layoutWithAttachments(`@page(width=5000px,left=${margin}px) 1`, lowering => {
            const note = lowering.columns.flat().find(node => node.kind === "note")!;
            const twin: LayoutAttachment = {
                layer: "foreground", endPoints: [note],
                createGeometry({ hostOf }) {
                    const { x, w } = hostOf(note).box;
                    return { regions: [{ x, y: -50, w, h: 1 }], paint() {} };
                },
            };
            const reader = probe({ endPoints: [note] }, ({ hostOf, getRangeExtents }) => {
                const { x, w } = hostOf(note).box;
                for (const touch of [0, 0.999e-6, 1e-6, 1.001e-6]) {
                    const extent = getRangeExtents({ left: x + w - touch, right: x + w + 1 });
                    if (extent) hits.push([extent.top, extent.bottom]);
                }
            });
            return [twin, reader];
        });
        strictEqual(hits[0]?.[0], -50, String(margin));
        for (const hit of hits) deepStrictEqual(hit, hits[0], String(margin));
    }
});

test("横排时已知在这一行没有段的附件不记墨迹：什么也不读的画法不撑框", () => {
    const source = `@box(@voices(@voice(1),@voice(2),connect="{1-2:LongGroup}"),width=80px,stroke=0px)`;
    expectCompileError(source, "E_BOX_WIDTH_TOO_SMALL"); // 画在框里的组名撑框
    const { layout } = compileScore(source, {
        notation: () => ({
            relation: attachment => attachment.kind !== "voices" ? undefined : {
                prepareHorizontal: attachment.prepareHorizontal!.bind(attachment),
                createGeometry: attachment.createGeometry.bind(attachment),
                reads: () => [],
            },
        }),
    });
    deepStrictEqual(layout.diagnostics, []);
});

test("跨槽词与双音震音按整列的实际间距让位：别的声部已撑开的段不再给词尾留位，震音只为画它的声部让位", () => {
    const anchors = (source: string) => {
        const xs = layoutOf(source).hosts.map(host => Number(anchorX(host).toFixed(6)));
        return [...new Set(xs)].sort((a, b) => a - b);
    };
    const lyrics = (word: string) => anchors(`@voices(@voice({1 2 3},,"{${word}@} next"),@voice({1 @adjust(2,dl=80px) 3}))`);
    expectAligned(lyrics("SuperLongWord"), lyrics("a"));
    const alone = anchors("@tremolo({1 2})");
    const stacked = anchors("@stack(@tremolo({1 2}),{1 #2})");
    assertNear(stacked[1] - stacked[0], alone[1] - alone[0]);
});

test("仅跨行默认延续边升入子树框架：显式按行读取与整行按轨查询保持原语义", () => {
    const source = "@voices(@voice(4),@voice(5),@voice(6))";
    const layout = layoutWithAttachments(source, ({ rootTrack }) => [{
        kind: "marker", layer: "foreground", reads: () => [{ line: 0, track: rootTrack }],
        createGeometry(context) {
            throws(() => context.getVisualAxis(rootTrack.groups[0].members[1]));
            return { regions: [{ x: 60, y: context.getVisualAxis(rootTrack) - 1, w: 30, h: 2 }], paint() {} };
        },
    }]);
    let lineExtent: unknown = "unset";
    layoutWithAttachments(source, ({ columns, rootTrack }) => [
        probe({ reads: lines => [lines[0]] }, context => {
            const note = columns.flat().find(node => node.ast instanceof NoteNode)!;
            lineExtent = context.getRangeExtents([note, note], rootTrack);
        }),
    ]);
    strictEqual(lineExtent, undefined);
    const marker = firstRegion(layout, "marker");
    const five = layout.hosts.find(({ node }) => noteAt(node, source, "5"))!.box;
    assert(marker.y + marker.h <= five.y + 1e-6 || five.y + five.h <= marker.y + 1e-6, "显式读容器行保留间距");
});
