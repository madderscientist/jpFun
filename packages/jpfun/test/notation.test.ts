import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { AttachmentPainter, NotationFactory } from "../src/layout/notation.js";
import { isLayoutAttachment, type HostPainter, type LayoutAttachment, type LayoutDecorationHandler, type LayoutHost } from "../src/layout/types.js";
import { divLinePortName } from "../src/functions/div/index.js";
import type { TemporalNodeBase } from "../src/functions/temporal.js";
import { lowerScore } from "../src/pipeline.js";
import { layoutContext, nearly, recordCommands } from "./helpers.js";

const notes = (layout: DocumentLayoutResult) => layout.hosts.filter(host => host.node.kind === "note");
/** 主体上方的纯留白 */
const clearance = (host: LayoutHost) => getLayoutBounds(host, true).y - getLayoutBounds(host).y;
/** 不画附件的画法 */
const blank: AttachmentPainter = {};

/** 不画任何东西的 10×10 方块画法 */
const square: HostPainter = {
    prepareLayout({ box }) { Object.assign(box, { w: 10, h: 10, anchor: 5, visualAxis: 10 }); },
};

test("覆盖画法后，关系的留白与微调的占位照常生效，且不影响默认排版", () => {
    const { lowering } = lowerScore("@box(1@a) @adjust({2@b}, dr=10px) 3 @tie(a,b)");
    const before = recordCommands(layoutDocument(lowering, layoutContext));
    const notation: NotationFactory = () => ({ host: node => node.kind === "note" ? square : undefined });
    const layout = layoutDocument(lowering, layoutContext, { notation });
    const [boxed, , next] = notes(layout);

    strictEqual(boxed.box.w, 10);
    ok(getLayoutBounds(boxed).h > boxed.box.h, "tie 的留白应作用于覆盖画法");
    const [frame] = layout.attachments.find(attachment => attachment.kind === "box")!.regions;
    ok(frame.x < boxed.box.x && frame.y < boxed.box.y);
    const plain = notes(layoutDocument(lowerScore("@box(1@a) 2@b 3 @tie(a,b)").lowering, layoutContext, { notation }));
    ok(nearly(next.box.x, plain[2].box.x + 10), "微调的占位应作用于覆盖画法");
    deepStrictEqual(recordCommands(layoutDocument(lowering, layoutContext)), before);
});

test("改画附件：它的留白与行划分限制随之失效，依赖它的查询读到新几何", () => {
    const { lowering } = lowerScore("@box({1@a 1@b @tie(a,b)})");
    const first = (layout: DocumentLayoutResult) => clearance(notes(layout)[0]);
    ok(first(layoutDocument(lowering, layoutContext)) > 0);

    const blanked = layoutDocument(lowering, layoutContext, {
        notation: () => ({ relation: attachment => attachment.kind === "tie" ? blank : undefined }),
    });
    strictEqual(first(blanked), 0);
    deepStrictEqual(blanked.attachments.find(attachment => attachment.kind === "tie")!.regions, []);
    const kept = layoutDocument(lowering, layoutContext, {
        notation: () => ({ relation: attachment => attachment.kind === "tie" ? { ...blank, reserve: attachment.reserve!.bind(attachment) } : undefined }),
    });
    ok(first(kept) > 0);

    const arcTop = ({ box }: { box: { y: number } }) => box.y - 30;
    const redrawn = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            relation: attachment => attachment.kind === "tie" ? {
                createGeometry(context) {
                    const host = context.hostOf(attachment.endPoints![0]);
                    return { regions: [{ x: host.box.x, y: arcTop(host), w: 1, h: 1, line: 0 }], paint() {} };
                },
            } : undefined,
        }),
    });
    strictEqual(first(redrawn), 0);
    const [frame] = redrawn.attachments.find(attachment => attachment.kind === "box")!.regions;
    ok(frame.y < arcTop(notes(redrawn)[0]), "box 的内容边界应包含改画后的几何");

    // 依赖行划分的限制是默认画法画不了的情形，换掉画法就不再适用
    for (const [source, code] of [["1/ 2/ 3/@a 4 5/@b @beam(a, b)", "E_NON_ADJACENT_BEAM"], ["@tremolo({1 @br() 2})", "E_TREMOLO_CROSS_LINE"]]) {
        const { lowering } = lowerScore(source);
        throws(() => layoutDocument(lowering, layoutContext), { code });
        layoutDocument(lowering, layoutContext, { notation: () => ({ relation: () => blank }) });
    }
});

test("改画只影响被改画的附件：共享端点的连音线保留留白；不画的关系不参与框的归属，歌词也不让开空的背景框", () => {
    const ties = lowerScore("1@a 1@b 1@c @tie(a,b) @tie(b,c)").lowering;
    const [first] = ties.attachments.filter(isLayoutAttachment).filter(attachment => attachment.kind === "tie");
    const layout = layoutDocument(ties, layoutContext, { notation: () => ({ relation: attachment => attachment === first ? blank : undefined }) });
    ok(clearance(notes(layout)[1]) > 0);

    const crossing = lowerScore("1@a @br() @box({1@b @tie(a,b)})").lowering;
    throws(() => layoutDocument(crossing, layoutContext), { code: "E_BOX_CROSS_LINE" });
    layoutDocument(crossing, layoutContext, { notation: () => ({ relation: attachment => attachment.kind === "tie" ? blank : undefined }) });

    const lyricsOf = (source: string, notation?: NotationFactory) => layoutDocument(lowerScore(source).lowering, layoutContext, { notation })
        .attachments.find(attachment => attachment.kind === "lyrics")!.regions.map(({ x, y, w, h }) => ({ x, y, w, h }));
    const unboxed = () => ({ relation: (attachment: LayoutAttachment) => attachment.kind === "box" ? blank : undefined });
    deepStrictEqual(lyricsOf(`@voice({@box({1 2}) 3}, A, "la la la")`, unboxed), lyricsOf(`@voice({1 2 3}, A, "la la la")`));
    // 不画的跨轨框不把本轨歌词提升到共同框架
    deepStrictEqual(lyricsOf(`@voice(@box(@stack(1,2),padding=20px), , "a")`, unboxed), lyricsOf(`@voice(@stack(1,2), , "a")`));
});

test("stack 的分支与宿主同分部，voices 的成员各成分部；sameRow 的分支并入宿主的行，歌词让开并入的声部", () => {
    const parts = (source: string) => {
        const nodes = lowerScore(source).lowering.columns.flat().filter(node => node.kind === "note");
        return [new Set(nodes.map(node => node.track)).size, new Set(nodes.map(node => node.track.part)).size];
    };
    deepStrictEqual([parts("{1 2} & {3 4}"), parts("@voices(@voice({1}), @voice({2}))")], [[2, 1], [2, 2]]);

    const layoutOf = (source: string) => layoutDocument(lowerScore(source).lowering, layoutContext, { notation: () => ({ sameRow: member => member.part !== member }) });
    const merged = layoutOf(`@voice({{1 2} & {5,, 6,,}}, A, "la la")`);
    strictEqual(new Set(notes(merged).map(({ box }) => box.y + box.visualAxis)).size, 1);
    // 歌词与最低声部的距离同单声部时一样
    const clearance = (layout: DocumentLayoutResult) => layout.attachments.find(attachment => attachment.kind === "lyrics")!.regions[0].y
        - Math.max(...notes(layout).map(host => getLayoutBounds(host)).map(({ y, h }) => y + h));
    ok(Math.abs(clearance(merged) - clearance(layoutOf(`@voice({1 2}, A, "la la")`))) < 1e-6);
    // 并入同一行的各声部都有歌词时依次排列，不论是嵌套还是并列声明，或被框撑低
    for (const source of [
        `@voice({{1 2} & @voice({3 4}, , "do do")}, A, "la la")`,
        `@stack(@voice({1 2}, , "la la"), @voice({3 4}, , "do do"))`,
        `@stack(@voice({5 @box({6 7},padding=30px)}, , "la la la"), @voice({3}, , "do"))`,
    ]) {
        const regions = layoutOf(source).attachments.filter(attachment => attachment.kind === "lyrics").flatMap(attachment => attachment.regions);
        strictEqual(regions.length, 4, source);
        ok(regions.every(a => regions.every(b => a === b || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6)), source);
    }
    // 跨行的括线在下一行从并入行最早的主体开始
    const volta = layoutOf("{5} & {3@a @br() 4 5@b} 6 @volta(a,b,1)");
    const entry = Math.min(...notes(volta).filter(host => volta.lineOf(host.node) === 1).map(host => host.box.x));
    const { x } = volta.attachments.find(attachment => attachment.kind === "volta")!.regions.find(region => region.line === 1)!;
    ok(x < entry && entry - x < 1, `${x} ${entry}`);
});

test("只有画法准备主体时能新建、准备主体：装饰、预留、横向准备与测量只读本轮，重入自己的准备报错", () => {
    const { lowering } = lowerScore("1/ 2 @box(3)");
    const first = lowering.columns.flat().find(node => node.kind === "note")!;
    const powers = new Map<string, boolean>();
    const probe = (phase: string, context: object) => void powers.set(phase, (powers.get(phase) ?? false) || "prepareHost" in context || "layoutSubdomain" in context);
    const decorationHandlers = new Map([...layoutContext.decorationHandlers].map(([key, handler]): [string, LayoutDecorationHandler] => [key, (host, value, context) => (probe("decoration", context), handler(host, value, context))]));
    layoutDocument(lowering, { ...layoutContext, decorationHandlers }, {
        notation: (_lowering, context) => {
            probe("factory", context);
            return {
                host: node => ({
                    prepareLayout: (host, context) => node.prepareLayout!(host, context),
                    prepareHorizontal: (_host, _line, context) => probe("host", context),
                }),
                attachments: [{
                    layer: "foreground",
                    endPoints: [first],
                    reads: lines => [lines[0]],
                    reserve: (_host, context) => probe("reserve", context),
                    prepareHorizontal: (_lines, context) => probe("horizontal", context),
                    createGeometry: context => (probe("geometry", context), { regions: [], paint() {} }),
                }],
            };
        },
    });
    deepStrictEqual(Object.fromEntries(powers), { factory: false, decoration: false, reserve: false, host: false, horizontal: false, geometry: false });
    const reenter: NotationFactory = () => ({ host: node => ({ prepareLayout(host, context) { context.prepareHost(host); node.prepareLayout!(host, context); } }) });
    throws(() => layoutDocument(lowering, layoutContext, { notation: reenter }), /prepared twice/);
    const foreign = lowerScore("4").lowering.columns[0][0];
    const adopt: NotationFactory = () => ({ host: node => ({ prepareLayout(host, context) { context.hostOf(foreign); node.prepareLayout!(host, context); } }) });
    throws(() => layoutDocument(lowering, layoutContext, { notation: adopt }), /does not belong/);
});

test("横向约束只在本域的横向准备中登记，预留时读不到还没准备的主体，横向准备看到的弹簧参数已经补齐", () => {
    const { lowering } = lowerScore("1 2 @br() 3 4");
    const [a, b, c] = lowering.columns.flat().filter(node => node.kind === "note");
    const rejected: string[] = [];
    const attempt = (phase: string, run: () => void) => { try { run(); } catch { rejected.push(phase); } };
    const layout = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            host: node => node === a ? {
                prepareLayout: (host, context) => node.prepareLayout!(host, context),
                // 跨行只改后一行主体的左侧参数
                prepareHorizontal: (_host, _line, context) => void (context.hostOf(c).springConfig.alpha_L = 24),
            } : undefined,
            attachments: [{
                layer: "foreground",
                endPoints: [a],
                reserve(_host, context) {
                    attempt("read", () => context.hostOf(b));
                },
                reads(lines) {
                    attempt("reads", () => lines[0].registerHorizontalLayoutHook([a, a], () => {}));
                    return [lines[0]];
                },
                prepareHorizontal: lines => lines[1].registerHorizontalLayoutHook([c, c], () => {}),
                createGeometry: () => ({ regions: [], paint() {} }),
            }],
        }),
    });
    deepStrictEqual(rejected, ["read", "reads"]);
    const { alpha_L, alpha_R } = layout.hostOf(c)!.springConfig;
    deepStrictEqual([alpha_L, alpha_R], [24, 8]);
});

test("主体准备完才能读：子域里还没准备的兄弟、正在准备的复合体与预留中的自己都读不到，选画法时也一样；兄弟准备完即可读", () => {
    const { lowering } = lowerScore("@grace(1, {2 3}) 4");
    const hosts: LayoutHost[] = [];
    const walk = (host: LayoutHost) => { hosts.push(host); for (const member of host.members ?? []) walk(member.host); };
    layoutDocument(lowering, layoutContext).hosts.forEach(walk);
    const [grace, , , second, third] = hosts.map(host => host.node);
    const rejected: string[] = [];
    const attempt = (name: string, read: () => unknown) => { try { read(); } catch { rejected.push(name); } };
    let width = 0;
    layoutDocument(lowering, layoutContext, {
        notation: (_lowering, query) => ({
            host(node) {
                if (node === third) attempt("selector", () => query.hostOf(second));
                return undefined;
            },
            attachments: [{
                layer: "foreground",
                endPoints: [second],
                reserve(host, context) {
                    attempt("sibling", () => context.hostOf(third));
                    attempt("composite", () => context.hostOf(grace));
                    attempt("self", () => context.hostOf(host.node));
                },
                createGeometry(context) {
                    width = context.hostOf(third).box.w;
                    attempt("measured composite", () => context.hostOf(grace));
                    return { regions: [], paint() {} };
                },
            }],
        }),
    });
    deepStrictEqual(rejected, ["selector", "sibling", "composite", "self", "measured composite"]);
    ok(width > 0);
});

test("端点重复的附件只为端点预留一次", () => {
    const { lowering } = lowerScore("1 2");
    const [first, second] = lowering.columns.flat().filter(node => node.kind === "note");
    const calls: unknown[] = [];
    layoutDocument(lowering, layoutContext, {
        notation: () => ({ attachments: [{ layer: "foreground", endPoints: [first, second, first], reserve: host => void calls.push(host.node), createGeometry: () => ({ regions: [], paint() {} }) }] }),
    });
    deepStrictEqual(calls, [first, second]);
});

test("读取同一框架里后登记的附件时就地提前测量：调用者随即能避让它，几何不变", () => {
    const { lowering } = lowerScore("1''@a 2 3 1''@b @tie(a,b)");
    const tie = lowering.attachments.filter(isLayoutAttachment).find(attachment => attachment.kind === "tie")!;
    const arcOf = (layout: DocumentLayoutResult) => layout.attachments.find(attachment => attachment.kind === "tie")!.regions;
    let clear = false;
    const layout = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            attachments: [{
                kind: "staff",
                layer: "background",
                reads: () => [tie],
                createGeometry(context) {
                    const [arc] = context.regionsOf(tie)!;
                    const { track } = tie.endPoints![0];
                    const top = context.getRangeExtents({ left: arc.x, right: arc.x + arc.w }, track)!.top;
                    clear = nearly(top, arc.y);
                    return { regions: [], paint() {} };
                },
            }],
        }),
    });
    ok(clear, "范围查询应包含提前测量的连音线");
    deepStrictEqual(arcOf(layout), arcOf(layoutDocument(lowering, layoutContext)));
});

test("同一框架里记谱法附件先于文档附件测量；画法可去掉它不画的装饰", () => {
    const { lowering } = lowerScore("1/@a 1@b @tie(a,b)");
    const staff: LayoutAttachment = {
        kind: "staff",
        layer: "background",
        reads: lines => lines.map(view => view.trackRuns.get(lowering.rootTrack)![0].node),
        createGeometry: () => ({ regions: [{ x: 0, y: 0, w: 1, h: 1, line: 0 }], paint() {} }),
    };
    let seen: unknown;
    const layout = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            attachments: [staff],
            host: node => node.kind === "note" ? {
                prepareLayout(host, context) {
                    square.prepareLayout(host, context);
                    host.addon = undefined;
                },
            } : undefined,
            relation: attachment => attachment.kind === "tie" ? {
                createGeometry(context) {
                    seen = context.regionsOf(staff);
                    return { regions: [], paint() {} };
                },
            } : undefined,
        }),
    });
    ok(seen);
    deepStrictEqual(layout.attachments.map(attachment => attachment.kind), ["staff", "tie"]);
    strictEqual(notes(layout)[0].decorations.length, 0);
});
test("画法建了却既没准备也没摆放的成员主体不算参与排版", () => {
    const { lowering } = lowerScore("@up(1,2) 3");
    const fold = lowering.columns.flat().find(node => "members" in node)!;
    const [member, other] = (fold as unknown as { members: readonly TemporalNodeBase[] }).members;
    const layout = layoutDocument(lowering, layoutContext, {
        notation: () => ({ host: node => node === fold ? { prepareLayout: (_host, context) => void context.hostOf(member) } : undefined }),
    });
    ok(layout.hostOf(fold));
    strictEqual(layout.hostOf(member), undefined);
    strictEqual(layout.hostOf(other), undefined);
});
test("记谱法不给主体的节点不占列也不占行：其余排版与没有它时相同，框只按占列的成员，它的零尺寸主体落在其后第一个主体的锚点上", () => {
    const notation: NotationFactory = () => ({ host: node => node.kind === "text" ? null : undefined });
    const shape = (layout: DocumentLayoutResult) => ({
        hosts: layout.hosts.map(({ box: { x, y, w, h } }) => [x, y, w, h]),
        regions: layout.attachments.filter(({ regions }) => regions.length).map(({ kind, regions }) => [kind, regions.map(({ x, y, w, h }) => [x, y, w, h])]),
        commands: recordCommands(layout),
    });
    for (const [plain, source] of [
        ["@box({1 2}, width=60px) 3", "@box({@text(Hi) 1 2 @text(Hi)}, width=60px) 3"],
        ["@voices(@voice(1),@voice(2))", "@text(Hi) @voices(@voice(1),@voice(2))"],
        // 零尺寸的点不经准备：尺寸增减与框的预留都不作用于它
        ["1", "@box(@adjust(@text(Hi),dr=1px),padding=4px) 1"],
        ["@box({1 2}, padding=4px) 3", "@box({@adjust(@text(Hi),dr=1px) 1 2}, padding=4px) 3"],
    ]) {
        const layout = layoutDocument(lowerScore(source).lowering, layoutContext, { notation });
        deepStrictEqual(shape(layout), shape(layoutDocument(lowerScore(plain).lowering, layoutContext)), source);
        const [text] = lowerScore(source).lowering.columns.flat().filter(node => node.kind === "text");
        ok(text && !layout.hosts.some(host => host.node === text));
    }
    const { lowering } = lowerScore("1 @text(Hi) 2");
    const layout = layoutDocument(lowering, layoutContext, { notation });
    const [, text, two] = lowering.columns.flat().map(node => layout.hostOf(node)!);
    deepStrictEqual([text.box.x, text.box.y, text.box.w, text.box.h], [two.box.x + two.box.anchor, two.box.y + two.box.visualAxis, 0, 0]);
});
test("只给坐标的减时线端口没有可接管的局部线：默认连梁照样按它们连线", () => {
    const layout = layoutDocument(lowerScore("1/ 2/").lowering, layoutContext, {
        notation: () => ({
            host: node => node.kind === "note" ? {
                prepareLayout(host, context) {
                    square.prepareLayout(host, context);
                    host.addon = undefined;
                    host.ports[divLinePortName(0, "left")] = { x: 0, y: 9 };
                    host.ports[divLinePortName(0, "right")] = { x: 10, y: 9 };
                },
            } : undefined,
        }),
    });
    strictEqual(layout.attachments.filter(attachment => attachment.kind === "beam").flatMap(attachment => attachment.regions).length, 1);
});
test("只横排、不画的关系不撑框：本轮画法没有几何时它的 hook 不记墨迹，让位照旧", () => {
    const source = `@box(@voices(@voice(1),@voice(2),connect="{1-2:LongGroup}"),width=80px,stroke=0px)`;
    const notation: NotationFactory = () => ({
        relation: attachment => attachment.kind === "voices"
            ? { reserve: attachment.reserve?.bind(attachment), reads: attachment.reads?.bind(attachment), prepareHorizontal: attachment.prepareHorizontal!.bind(attachment) }
            : undefined,
    });
    const layout = layoutDocument(lowerScore(source).lowering, layoutContext, { notation });
    deepStrictEqual(layout.diagnostics, []);
});