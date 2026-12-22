import { deepStrictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { GraceTemporal } from "../src/functions/grace/index.js";
import { NoteNode } from "../src/functions/note/index.js";
import { layoutDocument } from "../src/layout/engine.js";
import { getLayoutBounds, placeMembers } from "../src/layout/host.js";
import { chooseLineBreaks } from "../src/layout/lineBreak.js";
import { Fraction } from "../src/fraction.js";
import { layoutElement, layoutHorizontal, solveSpring } from "../src/layout/model.js";
import { widenSpan } from "../src/layout/horizontal.js";
import { Track } from "../src/lowering/track.js";
import { isLayoutAttachment, type AttachmentLayoutContext, type AttachmentRead, type HorizontalLayoutHook, type HorizontalSolver, type LayoutAttachment, type LayoutRegion, type LineView } from "../src/layout/types.js";
import type { AttachmentPainter, NotationFactory } from "../src/layout/notation.js";
import type { TemporalNodeBase } from "../src/functions/temporal.js";
import { MERGE_KEY_ANCHOR, sizeOf } from "../src/functions/temporal.js";
import { compileScore } from "../src/pipeline.js";
import { assert, layoutContext, layoutOf, lower, nearly, recordCommands } from "./helpers.js";

/** 指定行内各小节线锚点的横坐标 */
const barAnchors = (layout: ReturnType<typeof layoutOf>, line: number) => layout.hosts
    .filter(host => layout.lineOf(host.node) === line && host.node.mergeKey === MERGE_KEY_ANCHOR)
    .map(host => host.box.x + host.box.anchor);
const sameXs = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => nearly(x, b[i]));

test("horizontalOnly 保留横向约束与子域尺寸，横排后同步复合体成员，跳过纵向放置、附件测量与分页", () => {
    const run = (horizontalOnly: boolean) => {
        const lowered = lower("@grace(1/@a,{@box({2/ 3/},padding=8px)}) 1/@b | @tie(a,b) @br() @stack({2/ 3/},{4})");
        const first = lowered.columns.flat().find(node => node.visual)!;
        let subdomainMeasured = 0;
        for (const attachment of lowered.attachments) {
            const createGeometry = isLayoutAttachment(attachment) && attachment.createGeometry?.bind(attachment);
            if (createGeometry) attachment.createGeometry = context => (subdomainMeasured++, createGeometry(context));
        }
        let prepared = 0, docMeasured = 0;
        const probe: LayoutAttachment = {
            layer: "foreground",
            prepareHorizontal(_lines, { hostOf }) { prepared++; hostOf(first).springConfig.alpha_R! *= 0.5; },
            reads(lines) {
                assert(!horizontalOnly, "仅横排时不应读取正文附件的纵向依赖");
                return [lines[0]];
            },
            createGeometry() { docMeasured++; return { regions: [], paint() {} }; },
        };
        lowered.attachments.push(probe);
        return {
            layout: layoutDocument(lowered, layoutContext, { horizontalOnly }),
            counts: { subdomainMeasured, prepared, docMeasured },
        };
    };
    const complete = run(false);
    const horizontal = run(true);
    const geometry = (layout: typeof complete.layout) => layout.hosts
        .map(host => [layout.lineOf(host.node), host.box.x, host.box.w, host.box.h, host.box.anchor]);
    deepStrictEqual(geometry(horizontal.layout), geometry(complete.layout));
    assert(horizontal.layout.lineCount === complete.layout.lineCount, "横向测量必须保留全部行");
    assert(horizontal.counts.subdomainMeasured > 0, "子域内部附件仍须参与复合体尺寸计算");
    deepStrictEqual(horizontal.counts, {
        subdomainMeasured: horizontal.counts.subdomainMeasured,
        prepared: 1, docMeasured: 0,
    });
    assert(complete.counts.docMeasured > 0, "默认布局必须继续执行附件测量");
    assert(horizontal.layout.hosts.some(({ members }) => members?.length) && horizontal.layout.hosts.every(({ box, members }) =>
        (members ?? []).every(member => nearly(member.host.box.x, box.x + member.x))), "横排后成员必须按偏移同步到复合体");
    deepStrictEqual(horizontal.layout.attachments, []);
    deepStrictEqual(horizontal.layout.pages, []);
    deepStrictEqual(horizontal.layout.bounds, { x: 0, y: 0, w: 0, h: 0 });
    deepStrictEqual(horizontal.layout.diagnostics, complete.layout.diagnostics);
});

test("区间 hook 按末列由内向外执行，跨入锁定区间的推迟到它之后，单列 hook 写入它之前的间隔，求解后不能再登记", () => {
    const lowered = lower("1 2 3 4");
    const [first, second, third, last] = lowered.columns.flat().filter(node => node.visual);
    const order: string[] = [];
    let seen: unknown[] = [];
    let late: unknown;
    const spaced = (gap: number): HorizontalLayoutHook => ({ separate, start }) => separate(start, gap);
    const probe: LayoutAttachment = {
        layer: "foreground",
        prepareHorizontal([line]) {
            line.registerHorizontalLayoutHook([first, third], ({ gap, mode }) => { order.push("cross"); seen = [gap(1), mode(0), mode(1), mode(2)]; });
            line.registerHorizontalLayoutHook([second, last], () => { order.push("same"); });
            line.registerHorizontalLayoutHook([second, last], ({ lock }) => { order.push("lock"); lock(Infinity); }, true);
            line.registerHorizontalLayoutHook([third, last], () => { order.push("inner"); });
            line.registerHorizontalLayoutHook([first, first], () => { order.push("single"); });
            line.registerHorizontalLayoutHook([first, first], spaced(15));
            line.registerHorizontalLayoutHook([second, second], spaced(40));
            line.registerHorizontalLayoutHook([second, second], spaced(20));
        },
        reads: lines => [lines[0]],
        createGeometry({ lines: [line] }) {
            try { line.registerHorizontalLayoutHook([first, first], () => {}); } catch (error) { late = error; }
            return { regions: [], paint() {} };
        },
    };
    lowered.attachments.push(probe);
    const layout = layoutDocument(lowered, layoutContext);
    const base = layoutDocument(lower("1 2 3 4"), layoutContext);
    deepStrictEqual(order, ["single", "inner", "same", "lock", "cross"]);
    deepStrictEqual(seen, [40, "free", "locked", "locked"]);
    assert(late instanceof Error, "求解后登记的间隔不会生效，必须报错");
    const [a, b] = layout.hosts.filter(host => host.node.visual).map(host => getLayoutBounds(host));
    assert(nearly(a.x, getLayoutBounds(base.hosts.find(host => host.node.visual)!).x + 15), "左墙间隔把首列右移");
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
    ]) deepStrictEqual(compileScore(`@page(height=280px) ${source}`).layout.diagnostics, [], source);

    // 块认领的附件只在块内测量一次，外层（含整体平移）只取它随块平移后的几何
    for (const source of ["@grace(1,{2@a 3@b}) @tie(a,b)", "@adjust(@grace(1,{2@a 3@b}),dy=3px) @tie(a,b)", "@grace(1,{@box({2@a 3@b}) @tie(a,b)})"]) {
        const lowered = lower(source);
        let measured = 0;
        for (const attachment of lowered.attachments.filter(isLayoutAttachment)) {
            if (attachment.kind !== "tie") continue;
            const createGeometry = attachment.createGeometry.bind(attachment);
            attachment.createGeometry = context => (measured++, createGeometry(context));
        }
        layoutDocument(lowered, layoutContext);
        deepStrictEqual(measured, 1, source);
    }

    const probe = (endPoints: LayoutAttachment["endPoints"], read: (context: AttachmentLayoutContext) => unknown): LayoutAttachment => ({
        layer: "foreground",
        endPoints,
        createGeometry: context => (read(context), { regions: [], paint() {} }),
    });
    const stacked = lower("@stack(2,3)");
    const [host, branch] = stacked.columns.flat().filter(node => node.visual);
    stacked.attachments.push(probe([host], ({ getVisualAxis }) => getVisualAxis(branch.track)));
    throws(() => layoutDocument(stacked, layoutContext), /outside its declared reads/);

    // 依赖在本行框架更大的附件而不在 reads 里声明时报错：它要等外层框架测量
    const boxed = lower("@stack(2,3) @box(@stack(2,3))");
    const box = boxed.attachments.filter(isLayoutAttachment).find(attachment => attachment.kind === "box")!;
    boxed.attachments.unshift(probe([boxed.columns.flat().find(node => node.visual)!], ({ regionsOf }) => regionsOf(box)));
    throws(() => layoutDocument(boxed, layoutContext), /outside its frame/);
});

test("贯穿登记在被贯穿的行上，框架上提不撤销让位；按轨查询只认框架里的行，空槽读到自己的轴", () => {
    const noteAt = (lowered: ReturnType<typeof lower>, source: string, digit: string) =>
        lowered.columns.flat().find(node => node.ast instanceof NoteNode && source[node.ast.sourceSpan.start] === digit)!;
    const band = (reads: LayoutAttachment["reads"], track: Track): LayoutAttachment => ({
        kind: "band",
        layer: "background",
        reads,
        createGeometry: context => ({ regions: [{ x: 0, y: context.getVisualAxis(track) - 9, w: 500, h: 18 }], paint() {} }),
    });

    const nested = "@voices(@voice({1 @voices(@voice(2),@voice(3))}), @voice(4))";
    const offsets = (extra: "none" | "line" | "node" | "through") => {
        const lowered = lower(nested);
        const [one, two, three, four] = ["1", "2", "3", "4"].map(digit => noteAt(lowered, nested, digit));
        const more = (lines: readonly LineView[]): AttachmentRead[] =>
            extra === "line" ? [lines[0]] : extra === "node" ? [four] : extra === "through" ? [{ line: 0, track: four.track, through: true }] : [];
        lowered.attachments.push(band(lines => [{ line: 0, track: one.track, through: true }, ...more(lines)], one.track));
        const layout = layoutDocument(lowered, layoutContext);
        const axis = (node: typeof one) => layout.hostOf(node)!.box.y + layout.hostOf(node)!.box.visualAxis;
        return [axis(two) - axis(one), axis(three) - axis(one)];
    };
    const yielded = offsets("none");
    for (const extra of ["line", "node", "through"] as const) deepStrictEqual(offsets(extra), yielded, `多读${extra}不撤销对第一行的让位`);

    const slotted = "@voices(@voice({1 @br() 2}), @voice(4))";
    const slotOffset = (read: "through" | "line" | "root") => {
        const lowered = lower(slotted);
        const slot = noteAt(lowered, slotted, "4").track;
        lowered.attachments.push(band(lines => [read === "line" ? lines[1] : { line: 1, track: read === "root" ? lowered.rootTrack : slot, through: true }], slot));
        const layout = layoutDocument(lowered, layoutContext);
        const host = layout.hostOf(noteAt(lowered, slotted, "2"))!;
        const { y, h } = layout.attachments.find(item => item.kind === "band")!.regions[0];
        return y + h / 2 - (host.box.y + host.box.visualAxis);
    };
    assert(slotOffset("through") > 0 && slotOffset("line") > 0, "缺席声部在这一行的空槽在上方声部之下，贯穿它或读整行都画在槽上");
    throws(() => slotOffset("root"), /outside its declared reads/);
});

test("缺席的轨落在这一行代表它的行上：跨行附件经过声部缺席的行不唤醒分组，按轨查询读到在场的行", () => {
    const plain = "@voices(@voice(1@a), @voice(2@c)) @br() 3 @br() @voices(@voice(4@b), @voice(5@d))";
    const tied = `${plain} @tie(c, d)`;
    const layout = layoutOf(tied);
    assert(nearly(layout.bounds.h, layoutOf(plain).bounds.h), "中间行没有声部，连音线不给它撑出空槽");
    const three = layout.hosts.find(host => layout.lineOf(host.node) === 1)!;
    const tie = layout.attachments.find(item => item.kind === "tie")!.regions.find(region => region.line === 1)!;
    assert(tie.y + tie.h <= getLayoutBounds(three).y + 1e-6, "中间行的水平段避让这一行在场的主体");
});

test("互相读取的附件报错", () => {
    const lowered = lower("1");
    const [host] = lowered.columns.flat();
    const reading = (other: () => LayoutAttachment): LayoutAttachment => ({
        layer: "foreground",
        reads: () => [host, other()],
        createGeometry: () => ({ regions: [{ x: 0, y: 0, w: 1, h: 1 }], paint() {} }),
    });
    const a: LayoutAttachment = reading(() => b);
    const b: LayoutAttachment = reading(() => a);
    lowered.attachments.push(a, b);
    throws(() => layoutDocument(lowered, layoutContext), /read each other/);
});

test("读项按身份判别：附件自带的数字 line 字段不被当作行结构", () => {
    const lowered = lower("1");
    const [host] = lowered.columns.flat();
    const dot: LayoutAttachment & { line: number } = {
        layer: "foreground",
        line: 0,
        endPoints: [host],
        createGeometry: () => ({ regions: [{ x: 11, y: 0, w: 1, h: 1 }], paint() {} }),
    };
    const copy: LayoutAttachment = {
        layer: "foreground",
        reads: () => [dot],
        createGeometry: context => ({ regions: [{ x: context.regionsOf(dot)![0].x, y: 0, w: 1, h: 1 }], paint() {} }),
    };
    // 读者先登记：只有认出读的是附件，它才会等这个附件先测
    lowered.attachments.push(copy, dot);
    const [right, left] = layoutDocument(lowered, layoutContext).attachments.slice(-2).map(item => item.regions[0].x);
    deepStrictEqual(right, left);
});

test("子域只看得见本域与内层的附件：兄弟子域的附件不在视野里，声明读取后归外层", () => {
    const source = "@grace(1,{2}) @grace(3,{4})";
    const run = (declare: boolean) => {
        const lowered = lower(source);
        const [two, four] = lowered.columns.flat().filter(node => node instanceof GraceTemporal).map(grace => (grace as GraceTemporal).graces[0]);
        const dot: LayoutAttachment = {
            layer: "foreground",
            endPoints: [two],
            createGeometry: context => ({ regions: [{ x: context.hostOf(two).box.x, y: 0, w: 1, h: 1 }], paint() {} }),
        };
        const copy: LayoutAttachment = {
            layer: "foreground",
            endPoints: [four],
            reads: declare ? () => [four, dot] : undefined,
            createGeometry: context => ({ regions: [{ x: context.regionsOf(dot)?.[0].x ?? NaN, y: 0, w: 1, h: 1 }], paint() {} }),
        };
        lowered.attachments.push(dot, copy);
        return layoutDocument(lowered, layoutContext).attachments.slice(-2).map(item => item.regions[0].x);
    };
    throws(() => run(false), /outside/);
    const [left, right] = run(true);
    deepStrictEqual(right, left);
});

test("派生几何跟随它读到的内容：平移只施加一次，括线包住作用域内平移过的内容，跨行关系不改变行内避让", () => {
    const regionOf = (source: string, kind: string) => layoutOf(source).attachments.find(item => item.kind === kind)!.regions[0];
    const plain = "1@a 2@b @box(@tie(a,b))";
    const moved = "1@a 2@b @adjust(@box(@tie(a,b)),dx=10px,dy=-6px)";
    for (const kind of ["tie", "box"]) {
        const [before, after] = [regionOf(plain, kind), regionOf(moved, kind)];
        assert(nearly(after.x - before.x, 10) && nearly(after.y - before.y, -6), `${kind} moves exactly once`);
    }

    const above = (source: string, kind: string) => {
        const layout = layoutOf(source);
        const bracket = layout.attachments.find(item => item.kind === "tuplet")!.regions[0];
        const tops = [
            ...layout.hosts.filter(host => host.node.kind === kind).map(host => host.box.y),
            ...layout.attachments.filter(item => item.kind === kind).flatMap(item => item.regions.map(region => region.y)),
        ];
        assert(tops.length > 0 && tops.every(top => bracket.y + bracket.h <= top + 1e-6), source);
    };
    above("@tuplet({1 2 3 @adjust(|,dx=-30px,dy=-18px)},2)", "bar");
    above("@stack(1,2@a) @tuplet({3 4 5@b @gliss(a,b)},2)", "gliss");

    const gap = (source: string) => {
        const layout = layoutOf(source);
        return layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("1@a"))!.box.y
            - layout.attachments.find(item => item.kind === "dyn")!.regions[0].y;
    };
    const stack = "@stack({1@a 2@c},{3 4@b})";
    assert(nearly(gap(`${stack} @tie(a,b) @dyn(a,c,10)`), gap(`${stack} @adjust(@tie(a,b),dy=-18px) @dyn(a,c,10)`)),
        "the hairpin keeps its place regardless of the cross-row tie's offset");
});

test("local endpoint attachments participate in subsequent range avoidance", () => {
    for (const first of ["@dyn(a,b,24)", "@tie(a,b)"]) {
        for (const wrap of [(body: string) => body, (body: string) => `@grace(1,{${body}})`]) {
            const source = wrap(`2@a 3@b ${first} @dyn(a,b,24)`);
            const result = layoutOf(source);
            const before = result.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf(first));
            const after = result.attachments.find(attachment => attachment.sourceSpan?.start === source.lastIndexOf("@dyn"));
            assert(before && after && before !== after, "expected two distinct endpoint attachments");
            assert(after.regions[0].y + after.regions[0].h <= before.regions[0].y,
                `a later dynamic must clear the preceding relation in both document and local ranges: ${source}`);
        }
    }
});

test("endpoint occupancy remains isolated between compressed local sequences", () => {
    const group = "@grace(1,{2@a 3@b @tie(a,b) @dyn(a,b,24) @dyn(a,b,24)})";
    assert(nearly(layoutOf(group).bounds.h, layoutOf(Array(30).fill(group).join(" ")).bounds.h),
        "endpoint attachment buckets must not leak into adjacent grace groups under compression");
});

test("document ranges across a multi-voice grace avoid every voice", () => {
    const source = "1@a {3 & 5}>2 4@b @dyn(a,b,24)";
    const layout = layoutOf(source);
    const grace = layout.hosts.find(({ node }) => node instanceof GraceTemporal)?.node;
    const hairpin = layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@dyn"));
    assert(grace instanceof GraceTemporal && hairpin, "expected a grace and a hairpin");
    assert(hairpin.regions[0].y + hairpin.regions[0].h <= Math.min(...grace.graces.map(member => layout.hostOf(member)!.box.y)) + 1e-6,
        "a document range must clear the upper grace voice");
});

test("repeated placement synchronization and painting do not accumulate offsets", () => {
    const sources = [
        "@adjust(@up(1,3), dx=3px, dy=-4px) 2",
        "@adjust(@grace(@box(1,padding=5px),{@box({2 3},padding=8px)}),dx=7px,dy=-4px) 2",
        "@adjust({1@a}, dx=5px) 2@b @tie(a,b,height=60px)",
        "@head(left={@text(L)}, center={@box(@text(C))}, right={@text(R)}) @br() 1",
    ];
    for (const source of sources) {
        const layout = layoutOf(source);
        const boxes = layout.hosts.map(object => ({ ...object.box }));
        const commands = recordCommands(layout);
        for (let repeat = 0; repeat < 2; repeat++) {
            for (const host of layout.hosts) placeMembers(host);
            deepStrictEqual(recordCommands(layout), commands);
            deepStrictEqual(layout.hosts.map(object => ({ ...object.box })), boxes);
        }
    }
});

test("综合样例的每个 LayoutBox 都有效且保持横向顺序", () => {
    // 数字、升降号、减时线、小节线、延音与文本
    const result = layoutOf(`1 #2'./ | - @text("进入")`);
    assert(result.hosts.length === 5, `Expected 5 visible objects, got ${result.hosts.length}`);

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
    const commands = recordCommands(layoutOf("1 -."));
    const dash = commands.find(command => command.kind === "rect");
    const dot = commands.find(command => command.kind === "circle");
    assert(dash?.kind === "rect" && dot?.kind === "circle", "应绘制一根增时线和一个附点");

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
        assert(calls === expected, `内层排版也必须调用注入的算法: ${source} 调用 ${calls} 次`);
        deepStrictEqual(recordCommands(counted), recordCommands(layoutOf(source)), source);
    }
});

test("同一行的轨像一条轨一样互相避让：占位不重复计宽，钩子读写的仍是各元素自己的占用", () => {
    const [a, b] = [new Track(), new Track()];
    const element = (track: Track, t: number, w = 10, alpha = 0) =>
        layoutElement({ alpha_L: alpha, alpha_R: alpha }, { x: 0, w, anchor: w / 2 }, { t: new Fraction(t), T: Fraction.ONE, track });
    const row = [element(a, 0), element(a, 1), element(a, 2)];
    let seen: number[] = [];
    layoutHorizontal([[row[0]], [row[1], element(b, 1, 30)], [row[2]]], Infinity, {
        rowOf: () => a,
        hooks: [{ start: 1, end: 1, hook: ({ edge }) => { seen = [edge(1, "L", a), edge(1, "L", b)]; } }],
    });
    deepStrictEqual(row.map(({ box }) => box.x + box.anchor), [5, 25, 45]);
    deepStrictEqual(seen, [5, 15]);
    // 不同轨的相邻元素之间也留出两侧的自然间隙
    const [left, right] = [element(a, 0, 10, 2), element(b, 1, 30, 2)];
    layoutHorizontal([[left], [right]], Infinity, { rowOf: () => a });
    deepStrictEqual(right.box.x - (left.box.x + left.box.w), 4);
});

test("同列同轨溢出元素按节点可查，且无锁乱序 hook 仍按末列与内层顺序执行", () => {
    const [a, b, other] = [new Track(), new Track(), new Track()];
    const make = (track: Track, T: Fraction, w: number) =>
        layoutElement({ alpha_L: 0, alpha_R: 0 }, { x: 0, w, anchor: w / 2 }, { t: new Fraction(), T, track });
    // 单轨与多轨下，同列同轨较短元素落在溢出槽，按节点查询仍能各自命中
    for (const extra of [[], [make(b, Fraction.ONE, 40)]]) {
        const long = make(a, Fraction.ONE, 20);
        const short = make(a, new Fraction(1, 2), 6);
        const alien = make(other, Fraction.ONE, 10);
        let seen: number[] = [];
        layoutHorizontal([[short, long, ...extra]], Infinity, {
            hooks: [{
                start: 0,
                end: 0,
                hook: ({ edge }) => {
                    seen = [
                        edge(0, "L", long.time as TemporalNodeBase),
                        edge(0, "L", short.time as TemporalNodeBase),
                        edge(0, "L", alien.time as TemporalNodeBase),
                    ];
                },
            }],
        });
        deepStrictEqual(seen, [10, 3, 0]);
    }
    // 无锁 hook 乱序登记时，仍按末列升序、同末列首列降序、同区间保持登记顺序
    const order: string[] = [];
    const cols = [0, 1, 2].map(t => [layoutElement({ alpha_L: 0, alpha_R: 0 }, { x: 0, w: 10, anchor: 5 }, { t: new Fraction(t), T: Fraction.ONE, track: a })]);
    layoutHorizontal(cols, Infinity, {
        hooks: [
            { start: 0, end: 2, hook: () => { order.push("0-2a"); } },
            { start: 1, end: 2, hook: () => { order.push("1-2"); } },
            { start: 0, end: 2, hook: () => { order.push("0-2b"); } },
            { start: 0, end: 0, hook: () => { order.push("0-0"); } },
        ],
    });
    deepStrictEqual(order, ["0-0", "1-2", "0-2a", "0-2b"]);
});

test("居中分组的成员附件伸到宿主内容上方时分组让位，宿主与成员的附件不重叠", () => {
    const lowered = lower("1 @voices(@voice(2))");
    const [host, member] = lowered.columns.flat().filter(node => node.ast instanceof NoteNode);
    const band = (node: typeof host, x: (context: AttachmentLayoutContext) => [number, number]): LayoutAttachment => ({
        layer: "foreground",
        endPoints: [node],
        createGeometry: context => {
            const [left, right] = x(context);
            return { regions: [{ x: left, y: context.getVisualAxis(node.track) - 30, w: right - left, h: 10 }], paint() {} };
        },
    });
    // 宿主的带只在宿主音符上方，成员的带从左边一直伸到成员音符
    lowered.attachments.push(
        band(host, ({ hostOf }) => [hostOf(host).box.x, hostOf(host).box.x + hostOf(host).box.w]),
        band(member, ({ hostOf }) => [-1000, hostOf(member).box.x]),
    );
    const [a, b] = layoutDocument(lowered, layoutContext).attachments.slice(-2).map(({ regions: [r] }) => r);
    assert(a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6, "member attachments must make the centered group yield");
});

test("列间隔是硬间隔：挤压只压缩弹性部分，列序不反转", () => {
    const track = new Track();
    for (const limit of [50, 30, 5]) {
        const cells = [0, 1].map(t => layoutElement({ alpha_L: 0, alpha_R: 0 }, { x: 0, w: 10, anchor: 5 }, { t: new Fraction(t), T: Fraction.ONE, track }));
        layoutHorizontal(cells.map(cell => [cell]), limit, { hooks: [{ start: 1, end: 1, hook: ({ separate }) => separate(1, 40) }], fillMinRatio: 0 });
        const [a, b] = cells.map(({ box }) => box.x + box.anchor);
        assert(b - a >= 40 - 1e-6, `${limit}: 间隔不得被压缩`);
        if (limit === 50) assert(nearly(a, 5) && nearly(b, 45), "放得下间隔时首尾仍贴墙");
    }
    // 刚性组的跨度同样不可压缩：页宽放不下定宽框时溢出，后一音不能退到框里
    for (const width of [220, 190, 175]) {
        const anchors = layoutOf(`@page(width=${width}px,left=20px,right=20px) @box({1 2},width=150px,padding=0px,stroke=0px) 3`).hosts
            .filter(host => host.node.kind === "note").map(({ box }) => box.x + box.anchor);
        assert(anchors.every((x, i) => i === 0 || x >= anchors[i - 1] - 1e-6), `${width}: 列序不得反转 ${anchors}`);
    }
});

test("段距：紧排的段不分走弹性，与已解区间部分交叉的求解报错", () => {
    const track = new Track();
    const cells = () => [0, 1, 2].map(t => [layoutElement({ alpha_L: 8, alpha_R: 8 }, { x: 0, w: 10, anchor: 5 }, { t: new Fraction(t), T: Fraction.ONE, track })]);
    const anchors = (columns: ReturnType<typeof cells>) => columns.map(([{ box }]) => box.x + box.anchor);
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
    const four = () => [0, 1, 2, 3].map(t => [layoutElement({ alpha_L: 8, alpha_R: 8 }, { x: 0, w: 10, anchor: 5 }, { t: new Fraction(t), T: Fraction.ONE, track })]);
    const nest: { start: number; end: number; hook: HorizontalLayoutHook; locks?: boolean }[] = [
        { start: 0, end: 3, hook: ({ lock }) => void lock(200, 0), locks: true },
        { start: 2, end: 3, hook: ({ lock }) => void lock(50, 0), locks: true },
        { start: 0, end: 2, hook: ({ widen }) => widen(0, 105) },
    ];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        columns = four();
        layoutHorizontal(columns, 400, { hooks: order.map(i => nest[i]) });
        const [x0, x1, , x3] = anchors(columns);
        assert(x1 - x0 >= 105 - 1e-6 && nearly(x3 - x0, 190), `${order}: ${anchors(columns)}`);
    }
    // 墙外没有弹性余量：自然布局恰好放得下的区间撑满时不被挤压，与不撑满时的间距相同
    columns = [8, 20, 8].map((alpha_R, t) => [layoutElement({ alpha_L: 8, alpha_R }, { x: 0, w: 10, anchor: 5 }, { t: new Fraction(t), T: Fraction.ONE, track })]);
    layoutHorizontal(columns, 74, { fillMinRatio: 0 });
    deepStrictEqual(anchors(columns), [5, 31, 69]);
});

test("占位元素只继承同列内容的自然间隙，不继承关系或微调留出的空白", () => {
    const source = "@stack({1/ @slide(2/) 3}, {4. 5/})";
    const slide = lower(source).attachments.filter(isLayoutAttachment).find(item => item.kind === "slide")!;
    let column: Parameters<HorizontalSolver>[0][number] | undefined;
    compileScore(source, {
        solver: (columns, ...rest) => {
            column ??= columns.find(col => col.some(element => element.time.t.equals(slide.endPoints![0].t) && "kind" in element.time && element.WL > element.box.anchor));
            return solveSpring(columns, ...rest);
        },
    });
    const [spaced] = column!.filter(element => "kind" in element.time);
    const placeholders = column!.filter(element => !("kind" in element.time));
    assert(placeholders.length > 0 && placeholders.every(element => element.margin_L < spaced.WL),
        "滑音的留白是该元素的刚性约束，不能变成其他轨占位的弹簧余量");
});

test("自定义求解算法按时值等比排列，@box 定宽仍由框架保证", () => {
    const t = (columns: Parameters<HorizontalSolver>[0], c: number) => columns[c][0].time.t.toNumber();
    const proportional: HorizontalSolver = (columns, rows, X) => {
        for (let c = 0; c < columns.length; c++) {
            let x = c > 0 ? X[c - 1] + (t(columns, c) - t(columns, c - 1)) * 24 : 0;
            for (let r = 0; r < rows; r++) {
                x = Math.max(x, c > 0 ? X[c - 1] + columns[c - 1][r].WR + columns[c][r].WL : columns[c][r].WL);
            }
            X[c] = x;
        }
        return true;
    };
    const anchors = compileScore("@key(C) @meter(4,4) 1 - 2 3", { solver: proportional, horizontalOnly: "natural" })
        .layout.hosts.slice(-4).map(object => object.box.x + object.box.anchor);
    assert(anchors.slice(1).every((x, i) => nearly(x - anchors[i], 24)), `每拍应相距 24px: ${anchors}`);
    const [first, , , , last] = compileScore("@box({1 2 | 3 4}, padding=0px, stroke=0px, width=200px) 5", { solver: proportional })
        .layout.hosts;
    assert(nearly(last.box.x + last.box.w - first.box.x, 200), "定宽 @box 的成员跨度由框架撑满，不依赖算法");
});

test("所有行超过半页时横向撑满，短行保持自然宽度", () => {
    const page = "@page(width=200px,left=10px,right=10px) ";
    const firstLine = (body: string, setting = page) => {
        const layout = layoutOf(setting + body);
        return layout.hosts.filter(host => layout.lineOf(host.node) === 0);
    };
    const right = (line: ReturnType<typeof firstLine>) => line.at(-1)!.box.x + line.at(-1)!.box.w;
    // 非末行、需要压缩的行与末行，只要超过半页都从左边界撑到右边界
    for (const body of ["1 2 3 4 @br() 5", "1 2 3 4 5 6 7 1 2 3 @br() 4", "1 2 3 4"]) {
        const line = firstLine(body);
        assert(nearly(line[0].box.x, 10) && nearly(right(line), 190), `the line must span the content width: ${body}`);
    }
    for (const body of ["1 2 @br() 3", "1 2"]) {
        assert(right(firstLine(body)) < 100, `a line shorter than half the content area must keep its natural spacing: ${body}`);
    }
    assert(right(firstLine("1 2 3 4 @br() 5", page.replace(")", ",fillRatio=1)"))) < 190,
        "fillRatio must control when a line expands to the content width");
});

test("可见附件保留最终区域与源码范围", () => {
    const samples = [
        `@box({1/@a 2/@b @tie(a,b) @beam(a,b)}, 2px, 1px) @tuplet({3 4}, 3)`,
        `@voices(@voice({1 2}, A, "你 好"), @voice({3 4}, B))`,
    ];
    for (const source of samples) {
        const layout = layoutOf(source);
        const visibleAttachments = layout.attachments.filter(attachment => attachment.regions.length > 0);
        assert(visibleAttachments.length > 0, "the source mapping sample must create visible attachments");
        for (const { sourceSpan } of visibleAttachments) {
            assert(sourceSpan && sourceSpan.start >= 0 && sourceSpan.end <= source.length,
                "every visible built-in attachment must expose a source span inside the document");
        }
    }

    const autoSource = `1/ 2/`;
    const autoBeam = layoutOf(autoSource).attachments.find(attachment => attachment.regions.length > 0);
    assert(autoBeam?.sourceSpan?.start === 0 && autoBeam.sourceSpan.end === autoSource.length,
        "an automatic attachment must map to the source range covered by its endpoints");
});

test("字号选项与解析期字号驱动所有几何缩放", () => {
    assert(sizeOf(layoutOf(`1`, 18).hosts[0].node) === 18, "compileScore fontSize must initialize the root parse scope");

    const small = layoutOf(`1.// |`, 20).hosts;
    const large = layoutOf(`2.// |`, 40).hosts;
    for (let i = 0; i < 2; i++) {
        assert(nearly(large[i].box.w, small[i].box.w * 2) && nearly(large[i].box.h, small[i].box.h * 2),
            "dot, div and bar geometry must scale with the parse-time font size");
    }
});

test("重复调用 layoutDocument 重置 springConfig，不累乘连梁、小节线与谱头弹簧参数", () => {
    const lowered = lower(`@head(center={@text(标题)}, right={@text(作者)}) @br() 1/ 2/ | @up(3/, 5) 2>4 @arp({1^3})`);
    const first = layoutDocument(lowered, layoutContext);
    const snapshot = (layout: typeof first) => layout.hosts.map(node => ({
        box: { ...node.box },
        springConfig: { ...node.springConfig },
    }));
    const expected = snapshot(first);
    const commands = recordCommands(first);
    for (let pass = 0; pass < 2; pass++) {
        const again = layoutDocument(lowered, layoutContext);
        deepStrictEqual(snapshot(again), expected, "springConfig and boxes must remain idempotent across layout passes");
        deepStrictEqual(recordCommands(again), commands);
    }
});

test("相邻同小节数的无挤压撑满行通过注水投影对齐内部小节线，并兼容行首尾记号与定宽休止", () => {
    // 余量充足且含行首调号/拍号/反复线与行尾终止线差异时，内部 3 根小节线完全对齐
    const aligned = layoutOf(`
@page(width=900px)
@key(G) @meter(4,4) |: 1 2 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 5 4 3 | 2 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |||
`);
    const line0Internal = barAnchors(aligned, 0).slice(1, -1);
    const line1Internal = barAnchors(aligned, 1).slice(0, -1);
    assert(line0Internal.length === 3 && sameXs(line0Internal, line1Internal),
        `两行的 3 根内部小节线应完全对齐: ${line0Internal} vs ${line1Internal}`);

    // 余量紧张（单行有余量但包络总宽超过行宽）时，在不挤压任何小节的前提下尽最大余量向邻行靠拢
    const tightPage = "@page(width=620px,left=10px,right=10px,fillRatio=0) ";
    const lineA = "1 2 | 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 7 | 1' 2' |";
    const lineB = "1 2 | 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ 6'/ 7'/ | 1' 2' |";
    const singleA = barAnchors(layoutOf(`${tightPage}${lineA}`), 0);
    const singleB = barAnchors(layoutOf(`${tightPage}${lineB}`), 0);
    const paired = layoutOf(`${tightPage}${lineA} @br() ${lineB}`);
    const pairedA = barAnchors(paired, 0);
    const pairedB = barAnchors(paired, 1);
    assert(nearly(pairedA[0], pairedB[0]) && nearly(pairedA[2], pairedB[2]),
        "首末内部小节线在下界一致时应保持对齐");
    assert(Math.abs(pairedA[1] - pairedB[1]) < Math.abs(singleA[1] - singleB[1]),
        "中间小节线应消耗可用余白向邻行靠拢");

    // 连续 4 行同小节数且全段包络不超宽时，4 行共享同一水位填充目标，消除中间行跳变
    const fourLines = layoutOf(`
@page(width=900px)
1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 1'/ 7/ 6/ 5/ 4/ 3/ 2/ 1/ |
`);
    const baseBars = barAnchors(fourLines, 0).slice(0, -1);
    for (let line = 1; line < 4; line++) {
        const current = barAnchors(fourLines, line).slice(0, -1);
        assert(sameXs(current, baseBars), `第 ${line} 行小节线应与首行完全对齐: ${current} vs ${baseBars}`);
    }

    // 成倍数小节行（如 4 → 2 → 4）共享细网格：2 小节行的中分小节线对齐 4 小节行的第 2 根小节线，且上下 4 小节行隔行对齐
    const proportional = layoutOf(`
@page(width=900px)
1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - | @br()
1 2 3 4 5/ 6/ 7/ 1'/ | 2/ 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3' 4' | @br()
1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |
`);
    const prop0 = barAnchors(proportional, 0).slice(0, -1);
    const prop1 = barAnchors(proportional, 1).slice(0, -1);
    const prop2 = barAnchors(proportional, 2).slice(0, -1);
    assert(prop0.length === 3 && prop1.length === 1 && prop2.length === 3, "三行内部小节线数应分别为 3、1、3");
    assert(nearly(prop1[0], prop0[1]) && nearly(prop1[0], prop2[1]),
        `2 小节行的中间小节线应与上下 4 小节行的第 2 根小节线完全对齐: ${prop1[0]} vs ${prop0[1]}, ${prop2[1]}`);
    assert(sameXs(prop0, prop2), `隔着 2 小节行的上下两行 4 小节线应全部对齐: ${prop0} vs ${prop2}`);

    // 邻行含 @rest 锁死小节宽度且不小于邻行对应小节自然宽时，本行休止间隙保持固定，另一行自动对齐到该小节线
    const withRest = layoutOf(`
@page(fillRatio=0.3) @meter(4,4)
| 1 2 3 4 | @rest(1,width=100px) | 5 6 7 1' | @br()
| 1 2 3 4 | 5 6 | 7 1' 2' 3' |
`);
    const restLineBars = barAnchors(withRest, 0).slice(1, -1);
    const noteLineBars = barAnchors(withRest, 1).slice(1, -1);
    assert(restLineBars.length === 2 && sameXs(restLineBars, noteLineBars),
        `含 @rest 的邻行内部小节线应与普通行对齐: ${restLineBars} vs ${noteLineBars}`);
});

test("段内各行须整除最大小节数：2、6、4 小节相邻时 2 小节行的段不并入 4 小节行", () => {
    const page = "@page(width=1000px, fillRatio=0)";
    const two = "1 2 3 4 | 5 6 7 1' |";
    const six = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 2 3 4 5 | 1 - - - |";
    // 首小节加密，使 4 小节行一旦误入段就会可观测地拉动 2 小节行的小节线
    const four = "1// 2// 3// 4// 5// 6// 7// 1'// 1// 2// 3// 4// 5// 6// 7// 1'// | 5 6 7 1' | 2 3 4 5 | 1 - - - |";
    // 末行 5 小节与其余行都不成倍数，只用来让被比较的行都不是末行
    const five = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 1 - - - |";
    const lines = (...rows: string[]) => layoutOf(`${page} ${rows.join(" @br() ")}`);
    const mixed = lines(two, six, four, five);
    const pair = lines(two, six, five);
    const tail = lines(six, four, five);
    for (const [line, reference, refLine] of [[0, pair, 0], [1, pair, 1], [2, tail, 1]] as const) {
        const actual = barAnchors(mixed, line), expected = barAnchors(reference, refLine);
        assert(sameXs(actual, expected),
            `第 ${line} 行小节线不应受不成倍数的邻行影响: ${actual} vs ${expected}`);
    }
});

test("整段超宽退回邻行对齐时，相邻的相同行共用对齐窗口", () => {
    const bar = (n: number) => Array.from({ length: n }, (_, i) => i % 7 + 1).join(" ");
    const row = (a: number, b: number) => `${bar(a)} | ${bar(b)} |`;
    const layout = layoutOf(`@page(width=640px, fillRatio=0) ${[row(18, 3), row(7, 7), row(7, 7), row(3, 18)].join(" @br() ")}`);
    const [first, second] = [1, 2].map(line => barAnchors(layout, line));
    assert(sameXs(first, second),
        `内容相同的中间两行小节线应对齐: ${first} vs ${second}`);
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
    deepStrictEqual(chooseLineBreaks([], 400), []);
    deepStrictEqual(chooseLineBreaks(segs([200]), 400), []);
    deepStrictEqual(chooseLineBreaks(segs([200, 200, 200, 200]), 400), [1]);
    deepStrictEqual(chooseLineBreaks(segs([200, 600, -1, 200]), 400), [0, 1]);
    deepStrictEqual(chooseLineBreaks(segs([100, 100, 100, 100]), 1000, { maxSegments: 2 }), [1]);
    deepStrictEqual(chooseLineBreaks(segs([200, 200, 200], 120), 400, { originLeft: 0, continuationPrefix: 120 }), [0, 1]);
});

test("强制换页两侧的行不参与彼此的小节线对齐", () => {
    const page = "@page(width=900px, fillRatio=0)";
    const a = "1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - |";
    const b = "1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |";
    const joined = layoutOf(`${page} ${a} @br() ${b}`);
    assert(sameXs(barAnchors(joined, 0), barAnchors(joined, 1)), "同页相邻行应对齐，否则本用例无法区分");
    const split = layoutOf(`${page} ${a} @page() ${b}`);
    assert(sameXs(barAnchors(split, 0), barAnchors(layoutOf(`${page} ${a}`), 0)), "换页前的行应保持单行排版");
    assert(sameXs(barAnchors(split, 1), barAnchors(layoutOf(`${page} ${b}`), 0)), "换页后的行应保持单行排版");
});

test("附件依赖：互相读取或读取后测的附件抛错，声明后按依赖顺序测量；整行查询不按版心裁剪", () => {
    const empty = () => ({ regions: [], paint() {} });
    for (const reversed of [false, true]) {
        const lowering = lower("1");
        const node = lowering.columns.flat().find(item => item.visual)!;
        const a: LayoutAttachment = { kind: "a", layer: "foreground", reads: () => reversed ? [b, node] : [node, b], createGeometry: empty };
        const b: LayoutAttachment = { kind: "b", layer: "foreground", reads: () => [node, a], createGeometry: empty };
        lowering.attachments.push(a, b);
        throws(() => layoutDocument(lowering, layoutContext), /read each other/);
    }
    for (const declared of [false, true]) {
        const lowering = lower("1@a 2@b @tie(a,b)");
        const node = lowering.columns.flat().find(item => item.visual)!;
        const tie = lowering.attachments.filter(isLayoutAttachment).find(attachment => attachment.kind === "tie")!;
        const proxy: LayoutAttachment = {
            kind: "proxy", layer: "foreground", reads: () => declared ? [tie] : [node],
            createGeometry: context => ({ regions: context.regionsOf(tie)!, paint() {} }),
        };
        lowering.attachments.unshift(proxy);
        if (declared) {
            const layout = layoutDocument(lowering, layoutContext);
            deepStrictEqual(layout.attachments.find(attachment => attachment.kind === "proxy")!.regions, layout.attachments.find(attachment => attachment.kind === "tie")!.regions);
        } else throws(() => layoutDocument(lowering, layoutContext), /declare it in reads/);
    }

    const lowering = lower("1 @br() 2");
    const nodes = lowering.columns.flat().filter(item => item.visual);
    let whole: [number | undefined, number] | undefined;
    const high: LayoutAttachment = {
        kind: "high", layer: "foreground", reads: () => [nodes[0]],
        createGeometry: context => ({ regions: [{ x: 5, y: context.hostOf(nodes[0]).box.y - 100, w: 5, h: 5 }], paint() {} }),
    };
    const probe: LayoutAttachment = {
        kind: "probe", layer: "foreground", reads: () => [nodes[0], high],
        createGeometry: context => { whole = [context.getRangeExtents()?.top, context.hostOf(nodes[0]).box.y]; return empty(); },
    };
    lowering.attachments.push(high, probe);
    layoutDocument(lowering, layoutContext);
    assert(whole !== undefined && nearly(whole[0]!, whole[1] - 100), "省略范围的查询要看到版心外的占用");
});

test("行结构取自定尺寸时的主体：空槽从所在分组开始", () => {
    const source = "@voices(@voice(1@a), @voice(2@c)) @br() 3,, @voices(@voice({4 5 6}), @voice({})) @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)";
    const layout = layoutOf(source);
    const three = layout.hosts.find(host => layout.lineOf(host.node) === 1 && host.node.ast instanceof NoteNode)!;
    const tie = layout.attachments.find(item => item.kind === "tie")!.regions.find(region => region.line === 1)!;
    const { x, w } = getLayoutBounds(three);
    assert(tie.x >= x + w, "中间行的空槽从声部分组的首个主体开始，不压住分组前的音符与括线");
});

test("分组的附件越过宿主行的主体时分组排到宿主之外；只有声部名的空槽从声部名之后开始", () => {
    const disjoint = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
        a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6 || a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6;
    for (const [source, kind, line] of [
        ["@voices(@voice({4 5}), @voice({6@c})) 3,, @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)", "tie", 0],
        ["@voices(@voice({4 5}), @voice({6@c 7})) 3,, @br() @voices(@voice(1), @voice(2@d)) @ottava(c, d, 1)", "ottava", 0],
        ["@voices(@voice(1@a), @voice(2@c)) @br() 3,, @voices(@voice({}), @voice({})) @br() @voices(@voice(7), @voice(5@d)) @tie(c, d)", "tie", 1],
    ] as const) {
        const layout = layoutOf(source);
        const regions = layout.attachments.filter(item => item.kind === kind).flatMap(item => item.regions.filter(region => region.line === line));
        const notes = layout.hosts.filter(host => layout.lineOf(host.node) === line && host.node.ast instanceof NoteNode).map(host => getLayoutBounds(host, true));
        assert(regions.length > 0 && regions.every(region => notes.every(note => disjoint(region, note))), source);
    }
});

test("分部内的临时声部缺席时落在宿主上，行与轴一致", () => {
    const lowered = lower("@stack(1, 2, 3) @br() @stack(4, 5) @br() 6");
    const [, third] = lowered.rootTrack.groups[0].members;
    const seen: [Track, number, number][] = [];
    const probe: LayoutAttachment = {
        layer: "foreground",
        reads: lines => [lines[1]],
        createGeometry: context => (seen.push([context.rowOf(third), context.getVisualAxis(third), context.getVisualAxis(lowered.rootTrack)]), { regions: [], paint() {} }),
    };
    lowered.attachments.push(probe);
    layoutDocument(lowered, layoutContext);
    const [[row, axis, rootAxis]] = seen;
    assert(row === lowered.rootTrack && axis === rootAxis, "第三个分支这一行缺席，不占槽");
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
        return layoutDocument(lowered, layoutContext).attachments.filter(item => item.kind === "band").flatMap(item => item.regions.map(region => region.y));
    };
    const split = centers("split");
    assert(split[1] > split[0], "两个声部各有自己的槽");
    deepStrictEqual(centers("joint"), split);
    deepStrictEqual(centers("view"), split);
});

test("横向约束跟随端点：倚音里的定宽框在里面的连音线被隐藏或跨出块时照样定宽", () => {
    const source = "4@b @grace(1,{@box({2@a 3 @tie(a,b)},width=60px,padding=8px)})";
    const width = (notation?: NotationFactory) => compileScore(source, { notation }).layout.attachments.find(item => item.kind === "box")!.regions[0].w;
    const expected = 60 + 2 * 8 + 1;
    assert(nearly(width(), expected), "跨出块的连音线不带走框的横向约束");
    assert(nearly(width(() => ({ relation: attachment => attachment.kind === "tie" ? {} : undefined })), expected), "不画的关系不影响框的归属");
});

test("力度渐变逐行判断本轨所在的行有没有主体", () => {
    const lines = (source: string) => [...new Set(compileScore(source).layout.attachments
        .filter(item => item.kind === "dyn").flatMap(item => item.regions.map(region => region.line)))];
    deepStrictEqual(lines("1@a @br() @voices(@voice(2),@voice(3)) @br() 4@b @dyn(a,b,24)"), [0, 2]);
    deepStrictEqual(lines("@voices(@voice(1@a),@voice(2)) @br() 3 @br() @voices(@voice(4@b),@voice(5)) @dyn(a,b,24)"), [0, 1, 2]);
});

test("定宽框首末列的内容越出另一端时，框外的邻居照样让开", () => {
    const check = (source: string, digit: string, side: "left" | "right") => {
        const layout = layoutOf(source);
        const bounds = layout.hosts.filter(host => host.node.visual).map(host => ({ host, ...getLayoutBounds(host) }));
        const text = bounds.reduce((a, b) => b.w > a.w ? b : a);
        const neighbor = bounds.find(({ host }) => host.node.ast instanceof NoteNode && source[host.node.ast.sourceSpan.start] === digit)!;
        if (side === "right") assert(neighbor.x >= text.x + text.w - 1e-6, source);
        else assert(neighbor.x + neighbor.w <= text.x + 1e-6, source);
    };
    check("1 @box({@text(XXXXXXXXXXXX) 3},width=48px,padding=0px,stroke=0px) 4", "4", "right");
    check("1 @box({3 @text(XXXXXXXXXXXX,align=right)},width=48px,padding=0px,stroke=0px) 4", "1", "left");
});

test("省略的尾行上的控制事件没有视图，读到它的附件在那里不成段", () => {
    const lowered = lower("1 @br()");
    const probe: LayoutAttachment = { layer: "foreground", endPoints: [lowered.columns.flat().at(-1)!], createGeometry: () => ({ regions: [], paint() {} }) };
    lowered.attachments.push(probe);
    layoutDocument(lowered, layoutContext);
});

test("不同块里的附件互读而不声明时，不论块的先后都报错", () => {
    const run = (source: string, pick: (graces: TemporalNodeBase[]) => [TemporalNodeBase[], TemporalNodeBase[]]) => {
        const notation: NotationFactory = lowering => {
            const graces = lowering.columns.flat().filter(node => node instanceof GraceTemporal).flatMap(node => [...(node as GraceTemporal).graces]);
            const [first, second] = pick(graces);
            const A: LayoutAttachment = { kind: "A", layer: "foreground", endPoints: first, createGeometry: () => ({ regions: [{ x: 1, y: 0, w: 1, h: 1 }], paint() {} }) };
            const B: LayoutAttachment = { kind: "B", layer: "foreground", endPoints: second, createGeometry: context => ({ regions: [...context.regionsOf(A) ?? []], paint() {} }) };
            return { attachments: [A, B] };
        };
        const lowered = lower(source);
        return () => layoutDocument(lowered, layoutContext, { notation });
    };
    throws(run("@grace(1,{2}) @grace(3,{4})", ([a, b]) => [[a], [b]]), /outside its frame/);
    throws(run("@grace(1,{4 5}) @grace(3,{2})", ([four, five, two]) => [[two], [four, five]]), /outside its frame/);
});

test("排版结果的空几何不跨轮共享", () => {
    const lowered = lower("1");
    const probe: LayoutAttachment = { kind: "empty", layer: "foreground", reads: () => [], createGeometry: () => ({ regions: [], paint() {} }) };
    lowered.attachments.push(probe);
    const empty = () => layoutDocument(lowered, layoutContext).attachments.find(item => item.kind === "empty")!;
    (empty().regions as LayoutRegion[]).push({ x: 0, y: 0, w: 1, h: 1 });
    deepStrictEqual(empty().regions, []);
});

test("声明的读环不论登记顺序、读项顺序与在哪个域都报错，环里有一项读到外层也一样", () => {
    const point = () => ({ regions: [{ x: 0, y: -2, w: 1, h: 1 }], paint() {} });
    for (const order of ["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"]) for (const first of [true, false]) {
        for (const far of ["attachment", "node", "edge"] as const) for (const split of [false, true]) {
            const notation: NotationFactory = lowering => {
                const [grace, outside] = lowering.columns.flat() as [GraceTemporal, TemporalNodeBase];
                const [inner] = grace.graces;
                const make = (endPoint: TemporalNodeBase, items: (lines: readonly LineView[]) => AttachmentRead[]): LayoutAttachment =>
                    ({ layer: "foreground", endPoints: [endPoint], reads: items, createGeometry: point });
                const C = make(outside, () => [outside]);
                const away: AttachmentRead = far === "attachment" ? C : far === "node" ? outside : { line: 0, track: outside.track };
                // split 时只有块里的声明成环：正文里 A 只读外层的 C
                const A = make(inner, lines => split && lines[0].columnOf(inner) < 0 ? [inner, C] : [inner, ...first ? [B, away] : [away, B]]);
                const B = make(inner, () => [inner, A]);
                const named = { A, B, C };
                return { attachments: [...order].map(key => named[key as keyof typeof named]) };
            };
            throws(() => compileScore("@grace(1,{2}) 3", { notation }), /read each other/, `${order} ${first} ${far} ${split}`);
        }
    }
});

test("跨域读取只按实段投影：读到的附件在这一行没有段，读者也不在这一行成段", () => {
    const point = () => ({ regions: [{ x: 0, y: -2, w: 1, h: 1 }], paint() {} });
    for (const source of ["2@a 3@b @tie(a,b)", "@grace(1,{2@a 3@b}) @tie(a,b)"]) {
        for (const [mode, expected] of [["hide", []], ["zero", []], ["empty", [0]], ["ink", [1]]] as const) {
            const seen: (number | undefined)[] = [];
            compileScore(source, {
                notation: lowering => {
                    const tie = lowering.attachments.find(item => isLayoutAttachment(item) && item.kind === "tie") as LayoutAttachment;
                    const reader: LayoutAttachment = {
                        layer: "foreground",
                        reads: () => [tie],
                        createGeometry: context => (seen.push(context.regionsOf(tie)?.length), point()),
                    };
                    return {
                        relation: attachment => attachment !== tie ? undefined : mode === "hide" ? {} : {
                            reads: () => mode === "zero" ? [] : tie.endPoints!,
                            createGeometry: () => mode === "empty" ? { regions: [], paint() {} } : point(),
                        },
                        attachments: [reader],
                    };
                },
            });
            deepStrictEqual(seen, [...expected], `${source} ${mode}`);
        }
    }
});

test("跨行附件的中间行依托端点真正所在的轨：逆序多端点连音线在本行框架里测量，先于叠在本行之上的附件", () => {
    for (const tie of ["@tie(a,c,b)", "@tie(b,c,a)", "@tie(a,c)"]) {
        const source = `1@a @br() 2@b 3 @br() 4@c ${tie}`;
        const log: string[] = [];
        compileScore(source, {
            notation: lowering => {
                const two = lowering.columns.flat().find(node => node.ast instanceof NoteNode && source[node.ast.sourceSpan.start] === "2")!;
                const probe: LayoutAttachment = {
                    layer: "foreground",
                    reads: () => [two],
                    createGeometry: () => (log.push("probe"), { regions: [], paint() {} }),
                };
                return {
                    relation: attachment => attachment.kind !== "tie" ? undefined : {
                        reserve: attachment.reserve?.bind(attachment),
                        reads: attachment.reads?.bind(attachment),
                        createGeometry: context => (log.push(`tie${context.line}`), attachment.createGeometry(context)),
                    },
                    overlays: [probe],
                };
            },
        });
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
        const four = layout.hosts.find(host => host.node.ast instanceof NoteNode && source[host.node.ast.sourceSpan.start] === "4")!;
        const note = getLayoutBounds(four, true);
        const kind = relation.slice(1, relation.indexOf("("));
        for (const region of layout.attachments.filter(item => item.kind === kind).flatMap(item => item.regions.filter(region => region.line === 1))) {
            const apart = region.x + region.w <= note.x + 1e-6 || note.x + note.w <= region.x + 1e-6
                || region.y + region.h <= note.y + 1e-6 || note.y + note.h <= region.y + 1e-6;
            assert(apart, `${middle} ${relation}`);
        }
    }
    const source = "@voices(@voice(3),@voice(5)) 4 @voices(@voice(7),@voice(1))";
    const layout = layoutOf(source);
    const axis = (digit: string) => {
        const host = layout.hosts.find(host => host.node.ast instanceof NoteNode && source[host.node.ast.sourceSpan.start] === digit)!;
        return host.box.y + host.box.visualAxis;
    };
    assert(nearly(axis("4") - axis("3"), axis("5") - axis("4")), "没有附件横跨时分组仍以宿主为中心，中间的空隙不算内容");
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
    const painters: Record<string, ((attachment: LayoutAttachment) => AttachmentPainter) | undefined> = {
        draw: undefined,
        hide: () => ({}),
        reserve: attachment => ({ reserve: attachment.reserve!.bind(attachment) }),
        copy: attachment => ({ reserve: attachment.reserve!.bind(attachment), createGeometry: attachment.createGeometry.bind(attachment) }),
    };
    const compile = (source: string, painter?: (attachment: LayoutAttachment) => AttachmentPainter) => compileScore(source, {
        notation: () => ({ relation: attachment => painter && ["slide", "tremolo"].includes(attachment.kind ?? "") ? painter(attachment) : undefined }),
    }).layout;
    const frameOf = (layout: ReturnType<typeof compile>) => {
        const frames = layout.attachments.filter(item => item.kind === "box").flatMap(item => item.regions);
        const left = Math.min(...frames.map(frame => frame.x)), top = Math.min(...frames.map(frame => frame.y));
        return { left, top, right: Math.max(...frames.map(frame => frame.x + frame.w)), bottom: Math.max(...frames.map(frame => frame.y + frame.h)) };
    };
    for (const inner of inners) for (const [mode, painter] of Object.entries(painters)) {
        for (const side of ["up", "down"]) for (const gap of [6, 0]) {
            const layout = compile(`@${side}(@box(${inner},padding=10px),2,gap=${gap}px)`, painter);
            const [, other] = layout.hosts[0].members!.map(member => member.host);
            const frame = frameOf(layout);
            const clearance = side === "up" ? frame.top - other.box.y - other.box.h : other.box.y - frame.bottom;
            assert(nearly(clearance, gap), `${inner} ${side} ${mode} ${gap}: ${clearance}`);
        }
        // 横向推开邻居的就是画出的框：两侧与邻居相隔的恰是没有框时的自然间隙；只预留的关系照旧留出自己的空间
        const gaps = (source: string, inner: (layout: ReturnType<typeof compile>) => { x: number; w: number }) => {
            const layout = compile(source, painter);
            const before = getLayoutBounds(layout.hosts[0]);
            const after = getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.lastIndexOf("2"))!);
            const { x, w } = inner(layout);
            return [x - before.x - before.w, after.x - x - w];
        };
        // 没有框时邻居让开的是主体，内层框（如有）同样推开邻居
        const natural = gaps(`0 ${inner} 2`, layout => {
            const { x, w } = getLayoutBounds(layout.hosts[1]);
            const { left, right } = frameOf(layout);
            return { x: Math.min(x, left), w: Math.max(x + w, right) - Math.min(x, left) };
        });
        const framed = gaps(`0 @box(${inner},padding=10px) 2`, layout => {
            const { left, right } = frameOf(layout);
            return { x: left, w: right - left };
        });
        const [left, right] = framed.map((gap, i) => gap - natural[i]);
        assert(mode === "reserve" ? left > -1e-6 && right > -1e-6 : nearly(left, 0) && nearly(right, 0), `${inner} ${mode}: ${left} ${right}`);
    }
    // 内容没有墨迹时与绘制一样没有框，也不为框预留
    const empty = "@adjust(1,dl=-50px,dr=-50px,dt=-50px,db=-50px)";
    const boxed = compile(`0 @box(${empty},padding=10px) 2`);
    deepStrictEqual([boxed.attachments.filter(item => item.kind === "box").flatMap(item => item.regions), getLayoutBounds(boxed.hosts[1])],
        [[], getLayoutBounds(compile(`0 ${empty} 2`).hosts[1])]);
    // 定宽框让画出的内容居中，宽度只须容下它
    for (const inner of ["1", "@slide(1)", "@tremolo(1)", "@box(@slide(1),padding=2px)"]) {
        const free = frameOf(compile(`@box(${inner},padding=0px,stroke=0px)`));
        for (const extra of [0.01, 6]) {
            const layout = compile(`0 @box(${inner},width=${free.right - free.left + extra}px,padding=0px,stroke=0px) 2`);
            const frame = layout.attachments.filter(item => item.kind === "box").at(-1)!.regions[0];
            const ink = [getLayoutBounds(layout.hosts[1], true), ...layout.attachments.filter(item => item.kind !== "box" || item.regions[0] !== frame).flatMap(item => item.regions)];
            const left = Math.min(...ink.map(box => box.x)) - frame.x;
            const right = frame.x + frame.w - Math.max(...ink.map(box => box.x + box.w));
            assert(nearly(left, extra / 2) && nearly(right, extra / 2), `${inner} ${extra}: ${left} ${right}`);
        }
    }
});

test("读到语义附件、没登记的附件、别处的行结构或认不出的对象时报错", () => {
    const empty = () => ({ regions: [], paint() {} });
    for (const kind of ["semantic", "unregistered", "line", "track"] as const) {
        const lowered = lower("1");
        const [host] = lowered.columns.flat();
        const semantic = { sourceSpan: { start: 0, end: 1 } };
        const item = kind === "semantic" ? semantic as unknown as AttachmentRead
            : kind === "unregistered" ? { layer: "foreground", endPoints: [host], createGeometry: empty } satisfies LayoutAttachment
            : { line: kind === "line" ? -1 : 0, track: kind === "line" ? host.track : new Track() };
        const reader: LayoutAttachment = { layer: "foreground", reads: () => [host, item], createGeometry: empty };
        lowered.attachments.push(semantic, reader);
        throws(() => layoutDocument(lowered, layoutContext), /outside the layout/, kind);
    }
});

test("查询没有视图的谱面行、读没登记的附件或框架外的轨报错，同一个附件登记两次报错", () => {
    const empty = () => ({ regions: [], paint() {} });
    for (const query of ["rowOf", "lineSpan", "pageOfLine", "regionsOf", "getRangeExtents"] as const) {
        let failures = 0;
        const notation: NotationFactory = (lowering, { lineOf }) => {
            const [note, ...rest] = lowering.columns.flat();
            const tail = rest.at(-1)!;
            const probe: LayoutAttachment = {
                layer: "foreground",
                endPoints: [note],
                createGeometry: context => {
                    const line = lineOf(tail);
                    // 失败的查询不留下半成品，再问一次照样报错
                    for (let i = 0; i < 2; i++) {
                        try {
                            if (query === "rowOf") context.rowOf(tail.track, line);
                            else if (query === "lineSpan") context.lineSpan(line, tail.track);
                            else if (query === "pageOfLine") context.pageOfLine(line);
                            else if (query === "regionsOf") context.regionsOf({ layer: "foreground", createGeometry: empty });
                            // 空区间也先检查轨
                            else context.getRangeExtents({ left: 1, right: 1 }, new Track());
                        } catch {
                            failures++;
                        }
                    }
                    return empty();
                },
            };
            return { attachments: [probe] };
        };
        compileScore("1 @br() @program(5)", { notation });
        assert(failures === 2, query);
    }
    const twice: NotationFactory = lowering => {
        const probe: LayoutAttachment = { layer: "foreground", endPoints: lowering.columns.flat(), createGeometry: empty };
        return { attachments: [probe], overlays: [probe] };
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
            ...layout.attachments.filter(item => item.kind === "voices").flatMap(item => item.regions.filter(region => region.line === 0)),
        ].filter(rect => rect.w > 0 && rect.h > 0);
        for (const tie of layout.attachments.find(item => item.kind === "tie")!.regions.filter(region => region.line === 0)) {
            for (const ink of inks) {
                const apart = tie.x + tie.w <= ink.x + 1e-6 || ink.x + ink.w <= tie.x + 1e-6
                    || tie.y + tie.h <= ink.y + 1e-6 || ink.y + ink.h <= tie.y + 1e-6;
                assert(apart, source);
            }
        }
    }
});

test("被贯穿的空分支只靠贯穿在场时，轴不随它上方的占用移到宿主下面", () => {
    const empty = () => ({ regions: [], paint() {} });
    const gaps = [undefined, -14, -60].map(y => {
        let gap = NaN;
        compileScore("@stack(1,2) @br() 3", {
            notation: lowering => {
                const root = lowering.rootTrack, track = root.groups[0].members[0];
                const band: LayoutAttachment = {
                    layer: "foreground",
                    reads: () => [{ line: 1, track, through: true }],
                    createGeometry: () => ({ regions: y === undefined ? [] : [{ x: 80, y, w: 8, h: 1 }], paint() {} }),
                };
                const reader: LayoutAttachment = {
                    layer: "foreground",
                    reads: lines => [lines[1]],
                    createGeometry: context => (gap = context.getVisualAxis(track) - context.getVisualAxis(root), empty()),
                };
                return { attachments: [band, reader] };
            },
        });
        return gap;
    });
    assert(gaps.every(gap => nearly(gap, gaps[0])) && gaps[0] < 0, gaps.join(" "));
});

test("横向查询只接触边缘时不含那个主体，初测与重测一致", () => {
    for (const dx of [16.0159, 16.016, 16.0161]) {
        const seen: boolean[][] = [];
        compileScore(`@adjust(1,dx=${dx}px) @adjust(2,dx=17px)`, {
            notation: lowering => {
                const nodes = lowering.columns.flat();
                const probe: LayoutAttachment = {
                    layer: "foreground",
                    endPoints: nodes,
                    createGeometry: context => {
                        const { box } = context.hostOf(nodes[0]);
                        const left = box.x + box.w;
                        seen.push([!!context.getRangeExtents({ left, right: left + 1 }), !!context.getRangeExtents({ left: left - 0.01, right: left + 1 })]);
                        return { regions: [], paint() {} };
                    },
                };
                return { attachments: [probe] };
            },
        });
        assert(seen.length === 2 && seen.every(([edge, inside]) => !edge && inside), `${dx} ${JSON.stringify(seen)}`);
    }
});

test("横向查询里横坐标相同的主体与附件同进同出，不随坐标的量级变化", () => {
    for (const margin of [40, 1100, 3000]) {
        const results: (string | undefined)[] = [];
        compileScore(`@page(width=5000px,left=${margin}px) 1`, {
            notation: lowering => {
                const note = lowering.columns.flat().find(node => node.kind === "note")!;
                const twin: LayoutAttachment = {
                    layer: "foreground",
                    endPoints: [note],
                    createGeometry: ({ hostOf }) => {
                        const { x, w } = hostOf(note).box;
                        return { regions: [{ x, y: -50, w, h: 1 }], paint() {} };
                    },
                };
                const probe: LayoutAttachment = {
                    layer: "foreground",
                    endPoints: [note],
                    createGeometry: ({ hostOf, getRangeExtents }) => {
                        const { x, w } = hostOf(note).box;
                        for (const touch of [0, 0.999e-6, 1e-6, 1.001e-6]) {
                            const extent = getRangeExtents({ left: x + w - touch, right: x + w + 1 });
                            results.push(extent && `${extent.top} ${extent.bottom}`);
                        }
                        return { regions: [], paint() {} };
                    },
                };
                return { attachments: [twin, probe] };
            },
        });
        const hit = results.find(Boolean);
        assert(results.every(result => !result || result === hit) && hit?.startsWith("-50 "), `${margin} ${JSON.stringify(results)}`);
    }
});
test("横排时已知在这一行没有段的附件不记墨迹：什么也不读的画法不撑框", () => {
    const source = `@box(@voices(@voice(1),@voice(2),connect="{1-2:LongGroup}"),width=80px,stroke=0px)`;
    throws(() => compileScore(source), { code: "E_BOX_WIDTH_TOO_SMALL" }, "画在框里的组名撑框");
    const { layout } = compileScore(source, {
        notation: () => ({
            relation: attachment => attachment.kind !== "voices" ? undefined : {
                prepareHorizontal: attachment.prepareHorizontal!.bind(attachment),
                createGeometry: attachment.createGeometry.bind(attachment),
                reads: () => [],
            },
        }),
    });
    assert(!layout.diagnostics.length, JSON.stringify(layout.diagnostics));
});
test("跨槽词与双音震音按整列的实际间距让位：别的声部已撑开的段不再给词尾留位，震音只为画它的声部让位", () => {
    const anchors = (source: string) => {
        const layout = layoutOf(source);
        return [...new Set(layout.hosts.map(host => +(host.box.x + host.box.anchor).toFixed(6)))].sort((a, b) => a - b);
    };
    const short = anchors(`@voices(@voice({1 2 3},,"{a@} next"),@voice({1 @adjust(2,dl=80px) 3}))`);
    const long = anchors(`@voices(@voice({1 2 3},,"{SuperLongWord@} next"),@voice({1 @adjust(2,dl=80px) 3}))`);
    assert(long.every((x, i) => nearly(x, short[i])), `${long} ${short}`);
    const alone = anchors("@tremolo({1 2})"), stacked = anchors("@stack(@tremolo({1 2}),{1 #2})");
    assert(nearly(stacked[1] - stacked[0], alone[1] - alone[0]), `${stacked} ${alone}`);
});

test("仅跨行默认延续边升入子树框架：显式按行读取与整行按轨查询保持原语义", () => {
    const source = "@voices(@voice(4),@voice(5),@voice(6))";
    let threwChild = false, lineExtent: unknown = "unset";
    const run = (make: (lowering: ReturnType<typeof compileScore>["lowering"]) => LayoutAttachment) =>
        compileScore(source, { notation: lowering => ({ attachments: [make(lowering)] }) }).layout;
    const layout = run(lowering => ({
        kind: "marker", layer: "foreground", reads: () => [{ line: 0, track: lowering.rootTrack }],
        createGeometry: context => {
            try { context.getVisualAxis(lowering.rootTrack.groups[0].members[1]); } catch { threwChild = true; }
            return { regions: [{ x: 60, y: context.getVisualAxis(lowering.rootTrack) - 1, w: 30, h: 2 }], paint() {} };
        },
    }));
    run(lowering => ({
        layer: "foreground", reads: lines => [lines[0]],
        createGeometry: context => {
            const note = lowering.columns.flat().find(node => node.ast instanceof NoteNode)!;
            return (lineExtent = context.getRangeExtents([note, note], lowering.rootTrack), { regions: [], paint() {} });
        },
    }));
    const marker = layout.attachments.find(item => item.kind === "marker")!.regions[0];
    const five = layout.hosts.find(host => host.node.ast instanceof NoteNode && source[host.node.ast.sourceSpan.start] === "5")!;
    assert(threwChild && lineExtent === undefined && (marker.y + marker.h <= five.box.y + 1e-6 || five.box.y + five.box.h <= marker.y + 1e-6), "显式读容器行与整行按轨查询应保持原语义");
});