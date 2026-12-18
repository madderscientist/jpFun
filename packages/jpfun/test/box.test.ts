import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { BoxNode } from "../src/functions/box/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { layoutDocument } from "../src/layout/engine.js";
import { getLayoutBounds, placeMembers } from "../src/layout/host.js";
import { isLayoutAttachment, type Rect } from "../src/layout/types.js";
import { assert, expectLayoutError, layoutContext, layoutOf, nearly } from "./helpers.js";

test("关系对象向上让位，box 包含它们的完整范围", () => {
    const relationResult = layoutOf(`
@box({1@a 2@b @tie(a,b)}, 2px, 1px)
@box({3/@c 4/@d @beam(c,d)}, 2px, 1px)
`);
    const backgroundObjects = relationResult.attachments.filter(item => item.layer === "background");
    const foregroundObjects = relationResult.attachments.filter(item => item.layer === "foreground");
    assert(backgroundObjects.length === 2 && foregroundObjects.length === 2,
        "each box must create one background attachment, tie and beam one foreground attachment each");

    const [tie, beam] = foregroundObjects.map(item => item.regions[0]);
    const [firstNote, , firstBeamNote] = relationResult.hosts;
    assert(tie.y < firstNote.box.y, "tie must reserve space above its endpoint notes");
    assert(firstNote.box.y > 0, "the track visual axis must move down to include the tie");
    assert(beam.y >= firstBeamNote.box.y + firstBeamNote.box.visualAxis, "beam must stay below note visual axes");

    const tieBox = backgroundObjects[0].regions[0];
    assert(tieBox.x < tie.x && tieBox.y < tie.y && tieBox.x + tieBox.w > tie.x + tie.w,
        "box padding must extend around the enclosed tie");
    assert(tieBox.y + tieBox.h > firstNote.box.y + firstNote.box.h, "box must include its notes and padding");
});

test("box 的边框覆盖成员自身的图形，只有写在框内的关系才撑框", () => {
    // 减时线是成员自己的装饰，@beam 只是改由谁绘制，写在框内框外都必须落在框里
    for (const source of [
        `@box({1/ 2/},padding=0px,stroke=1px)`,
        `@box({1/@a 2/@b},padding=0px,stroke=1px) @beam(a,b)`,
    ]) {
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.layer === "background");
        const beam = layout.attachments.find(item => item.layer === "foreground");
        assert(frame && beam, `${source} must create a box and a beam`);
        assert(contains(frame.regions[0], beam.regions[0]), `a box must contain the div lines of its members: ${source}`);
    }

    // 连音线拱在主体上方：写在框外时不该把框撑高，写在框内时必须被框住
    for (const [source, captured] of [
        [`@box({1/@a 2/@b},padding=0px,stroke=1px) @tie(a,b)`, false],
        [`@box({1/@a 2/@b @tie(a,b)},padding=0px,stroke=1px)`, true],
    ] as const) {
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.layer === "background");
        const tie = layout.attachments.find(item => item.sourceSpan?.start === source.indexOf("@tie"));
        assert(frame && tie, `${source} must create a box and a tie`);
        strictEqual(contains(frame.regions[0], tie.regions[0]), captured,
            `only a tie declared inside the box is captured: ${source}`);
    }
});

function contains(outer: Rect, inner: Rect) {
    return outer.x <= inner.x
        && outer.y <= inner.y
        && outer.x + outer.w >= inner.x + inner.w
        && outer.y + outer.h >= inner.y + inner.h;
}

test("固定宽度的 box 约束成员跨度并均匀分配余宽", () => {
    const adaptiveBox = layoutOf(`@box({1 2 3},padding=0px,stroke=0px)`).attachments[0].regions[0];
    const fixedBoxResult = layoutOf(`@box({1 2 3},padding=0px,stroke=0px,width=120px) 4`);
    const fixedBox = fixedBoxResult.attachments[0].regions[0];
    assert(adaptiveBox.w < 120, "negative default box width must preserve natural global layout");
    assert(nearly(fixedBox.w, 120), "positive box width must constrain its complete member span");
    const [first, second, third, after] = fixedBoxResult.hosts;
    const anchorX = (node: typeof first) => node.box.x + node.box.anchor;
    assert(nearly(first.box.x, fixedBox.x) && nearly(third.box.x + third.box.w, fixedBox.x + fixedBox.w),
        "fixed box content must touch both walls");
    assert(nearly(anchorX(second) - anchorX(first), anchorX(third) - anchorX(second)),
        "fixed box must distribute spare width evenly");
    assert(after.box.x > fixedBox.x + fixedBox.w, "objects after a fixed box must remain in the global flow");

    const aligned = layoutOf(`@stack({@box({1 2 3},padding=0px,stroke=0px,width=120px)}, {4 5 6})`).hosts;
    for (let i = 0; i < 3; i++) {
        assert(nearly(anchorX(aligned[i * 2]), anchorX(aligned[i * 2 + 1])),
            "a fixed box must move every track that shares its global time columns");
    }
    // 外轨首末列更宽（升号）时，框仍只按自己的成员定宽
    const { layout: wide } = compileScore(`@stack(@box({1 2},padding=0px,stroke=0px,width=100px),{#1 #2})`);
    deepStrictEqual(wide.diagnostics, []);
    const wideFrame = wide.attachments.find(item => item.layer === "background")!.regions[0];
    const [one, , two] = wide.hosts;
    assert(nearly(wideFrame.w, 100) && nearly(one.box.x, wideFrame.x) && nearly(two.box.x + two.box.w, wideFrame.x + wideFrame.w),
        "wider outer tracks must not change the fixed frame or its walls");

    const nestedFixedBoxes = layoutOf(
        `@box({1 @box({2 3},padding=0px,stroke=0px,width=60px) 4},padding=0px,stroke=0px,width=140px)`,
    ).attachments;
    assert(nearly(nestedFixedBoxes[0].regions[0].w, 60), "the inner fixed box must keep its exact width");
    assert(nearly(nestedFixedBoxes[1].regions[0].w, 140), "the outer fixed box must preserve the nested constraint");
});

test("框压得比内容窄时，框外的邻居仍让开内部越出框的部分", () => {
    const { hosts } = layoutOf("1 @box({2 @text(XXXXXXXXXXXX) 3},width=32px,padding=0px,stroke=0px) 4");
    const text = hosts.find(host => host.node.kind === "text")!;
    assert(hosts.at(-1)!.box.x >= text.box.x + text.box.w - 1e-6, "the following note must clear the overhanging text");
});

test("同一 lowering 改为自适应宽度后重排，不沿用上一轮的定宽结果", () => {
    const compiled = compileScore(`@box({1 2 3},padding=0px,stroke=0px,width=120px)`);
    const box = compiled.ast.content.find(node => node instanceof BoxNode);
    assert(box, "expected a box node");
    box.width = -1;
    const relaid = layoutDocument(compiled.lowering, layoutContext).attachments[0].regions[0];
    const fresh = layoutOf(`@box({1 2 3},padding=0px,stroke=0px)`).attachments[0].regions[0];
    assert(nearly(relaid.x, fresh.x) && nearly(relaid.w, fresh.w),
        `relayout must match a fresh adaptive box, got w=${relaid.w}, expected ${fresh.w}`);
});

test("交叉与过窄的 box 各自报告到它的声明处", () => {
    // 交叉约束只要求指向引入交叉的那个 box，其余都指向整个外层声明
    for (const [source, code, whole] of [
        [`@stack({@box({1 2 3},width=80px)}, {4 @box({5 6 7},width=80px)})`, "E_BOX_CONSTRAINT_CROSSING", false],
        [`@box({1 2},width=1px)`, "E_BOX_WIDTH_TOO_SMALL", true],
    ] as const) {
        const { span } = expectLayoutError(source, code);
        const spanned = source.slice(span.start, span.end);
        assert(whole ? spanned === source : spanned.startsWith("@box"), `${code} must point to the box declaration`);
    }
});

test("box 不得跨行，分居两行的 box 各自取本行边界", () => {
    const crossLineSource = `@box({1 @br() 2}, 2px, 1px)`;
    const { span } = expectLayoutError(crossLineSource, "E_BOX_CROSS_LINE");
    assert(crossLineSource.slice(span.start, span.end) === crossLineSource, "a cross-line box diagnostic must point to its declaration");

    const separateLineBoxes = layoutOf(`@box({1}) @br() @box({2})`).attachments.map(item => item.regions[0]);
    assert(
        separateLineBoxes[1].y >= separateLineBoxes[0].y + separateLineBoxes[0].h,
        "a later system box must not include empty attachment bounds from the document origin",
    );
});

test("空 box 不伪造对象，边界保持有限", () => {
    const emptyBoxResult = layoutOf(`@box({})`);
    assert(emptyBoxResult.hosts.length === 0, "empty box must not create a fake temporal object");
    assert(Object.values(emptyBoxResult.bounds).every(Number.isFinite), "empty box bounds must stay finite");
    // 成员都没有墨迹的框与绘制一样不存在，也不推开邻居
    const z = "@adjust(1,dl=-50px,dr=-50px,dt=-50px,db=-50px)";
    const lastX = (source: string) => {
        const layout = layoutOf(source);
        assert(!layout.attachments.some(attachment => attachment.kind === "box" && attachment.regions.length), source);
        return layout.hosts.at(-1)!.box.x;
    };
    for (const box of [`@box({${z} ${z}},padding=10px)`, `@box({${z} ${z}},width=120px)`]) strictEqual(lastX(`0 ${box} 3`), lastX(`0 ${z} ${z} 3`));
});

test("box 首尾留白参与横排，嵌套每层只计一次", () => {
    const plain = layoutOf("1 2 3 4");
    const boxed = layoutOf("1 @box(@box({2 3},padding=3px,stroke=2px),padding=5px,stroke=2px) 4");
    const shift = boxed.hosts.map((node, index) => node.box.x - plain.hosts[index].box.x);
    assert(shift.every((value, index) => nearly(value, [0, 10, 10, 20][index])),
        "only the two external gaps gain the sum of the nested insets");
    assert(nearly(boxed.attachments[1].regions[0].x, boxed.attachments[0].regions[0].x - 6),
        "the outer frame must add only its own inset");

    const single = layoutOf("@box(@box(1,padding=3px,stroke=2px),padding=5px,stroke=2px) 2");
    assert(nearly(single.hosts[0].box.x - plain.hosts[0].box.x, 10)
        && nearly(single.hosts[1].box.x - plain.hosts[1].box.x, 20),
        "a single-column box reserves both edges exactly once");

    const fixed = layoutOf("@box(@box({1 2},padding=3px,stroke=2px,width=60px),padding=5px,stroke=2px,width=68px)");
    assert(nearly(fixed.attachments[0].regions[0].w, 68) && nearly(fixed.attachments[1].regions[0].w, 80),
        "the outer width includes the inner frame, excluding its own inset");
    const tooSmall = expectLayoutError("@box(@box(1,padding=10px),width=20px)", "E_BOX_WIDTH_TOO_SMALL");
    assert(Number(tooSmall.params?.required) > 20 && tooSmall.params?.width === "20", tooSmall.message);
});

test("负 padding 只把框线收进内容，内容的占用不变，过量收缩时报错", () => {
    const baseline = layoutOf("1 @box({2 3},padding=0px,stroke=2px) 4");
    const narrowed = layoutOf("1 @box({2 3},padding=-2px,stroke=2px) 4");
    assert(nearly(narrowed.attachments[0].regions[0].w, baseline.attachments[0].regions[0].w - 4)
        && nearly(narrowed.attachments[0].regions[0].h, baseline.attachments[0].regions[0].h - 4),
        "negative padding must inset both frame edges");
    // 零内边距的框线有半个线宽在内容之外，负内边距的框线落在内容之内，外部间距只少了那半个线宽
    assert(narrowed.hosts.every((node, index) =>
        nearly(node.box.x - baseline.hosts[index].box.x, [0, -1, -1, -2][index])
        && nearly(node.box.w, baseline.hosts[index].box.w)
        && nearly(node.box.h, baseline.hosts[index].box.h)),
        "a frame inside the content leaves the content's occupancy; content dimensions and internal spacing stay unchanged");
    expectLayoutError("@box(1,padding=-100px)", "E_BOX_PADDING_TOO_SMALL");
    expectLayoutError("@box({1 2},padding=-12px,width=120px)", "E_BOX_PADDING_TOO_SMALL");
});

test("倚音序列和宿主都预留框占位，前后倚音与嵌套框共用横向约束", () => {
    for (const side of ["pre", "post"]) {
        const layout = layoutOf(`@grace(@box(1,padding=5px,stroke=2px),
            {@box(@box({2 3},padding=3px,stroke=2px),padding=5px,stroke=2px) 4},side=${side})`);
        const composite = layout.hosts[0];
        const node = composite.node;
        assert(node instanceof GraceTemporal, "expected a grace composite");
        const [host, ...graces] = [node.host, ...node.graces].map(member => layout.hostOf(member)!);
        const frames = layout.attachments.filter(item => item.layer === "background").map(item => item.regions[0]);
        const hostFrame = frames.find(item => nearly(item.w, host.box.w + 12))!;
        const graceFrame = frames.find(item => nearly(item.w,
            graces[0].box.w + graces[1].box.w + 20))!;
        assert(hostFrame && graceFrame, "host and nested grace frames must retain their own geometry");
        assert(nearly(graces[1].box.x, graces[0].box.x + graces[0].box.w),
            "frame padding must not enter the enclosed internal gap");
        assert(nearly(graces[2].box.x, graceFrame.x + graceFrame.w),
            "the next local member touches the outer frame, not its content");
        const left = side === "pre" ? graceFrame.x : hostFrame.x;
        const right = side === "pre" ? hostFrame.x + hostFrame.w
            : graces[2].box.x + graces[2].box.w;
        assert(nearly(composite.box.x, left) && nearly(composite.box.x + composite.box.w, right),
            "both external frame edges must be included in the composite width");
        assert(nearly(composite.box.x + composite.ports.lyric.x, host.box.x + host.ports.lyric.x),
            "padding must preserve forwarded host ports");
        const before = [host, ...graces].map(member => ({ ...member.box }));
        placeMembers(composite);
        placeMembers(composite);
        assert([host, ...graces].every((member, index) =>
            nearly(member.box.x, before[index].x) && nearly(member.box.y, before[index].y)),
            "placement must always recompute from saved offsets");
    }
});

test("倚音内的定宽框使用局部零间隙并保留内层约束", () => {
    const source = `@grace(1,{@box(@box({2 3},padding=3px,stroke=2px,width=60px),
        padding=5px,stroke=2px,width=68px)})`;
    const layout = layoutOf(source);
    const composite = layout.hosts[0];
    const node = composite.node;
    assert(node instanceof GraceTemporal, "expected a grace composite");
    const frames = layout.attachments.filter(item => item.layer === "background").map(item => item.regions[0]);
    assert(nearly(frames[0].w, 68) && nearly(frames[1].w, 80),
        "fixed local frame widths must include each layer's own inset exactly once");
    assert(nearly(composite.box.w, 80 + layout.hostOf(node.host)!.box.w + node.ast.size * 0.7 * 0.2),
        "the enclosing composite must retain the whole fixed region");
    expectLayoutError("@grace(1,@box({2 3},width=1px))", "E_BOX_WIDTH_TOO_SMALL");
});

test("同时间多轨框只修改自己的首末成员，不新增列或累加另一轨留白", () => {
    const source = (padding: number) => `@stack(
        {@box({1 2},padding=${padding}px,stroke=0px) 3},
        {@box({4 5},padding=10px,stroke=0px) 6})`;
    const baseline = compileScore(source(0));
    const boxed = compileScore(source(4));
    assert(boxed.lowering.columns.length === 3 && boxed.layout.hosts.length === 6,
        "frames must not create temporal events or boundary columns");
    for (let column = 0; column < boxed.lowering.columns.length; column++) {
        const members = boxed.lowering.columns[column];
        assert(members.length === 2 && members.every((node, index) =>
            node.t.equals(baseline.lowering.columns[column][index].t)
            && node.T.equals(baseline.lowering.columns[column][index].T)),
            "track timing and column membership must remain unchanged");
        const [first, second] = boxed.layout.hosts.slice(column * 2, column * 2 + 2);
        assert(nearly(first.box.x + first.box.anchor, second.box.x + second.box.anchor),
            "parallel frames must retain their shared anchors");
    }
    assert(boxed.layout.hosts.every((node, index) => nearly(node.box.x, baseline.layout.hosts[index].box.x)),
        "the smaller frame must not increase the larger parallel frame's reservation");
});

test("窄页只压缩外层横排，嵌套倚音内的自然占位保持不变", () => {
    const source = "@grace(@grace(1,@box({2 3},padding=8px)),{4 5},side=post) 6 7";
    const wideLayout = layoutOf(source);
    const narrowLayout = layoutOf("@page(width=130px,left=10px,right=10px) " + source);
    const [wide, narrow] = [wideLayout.hosts[0], narrowLayout.hosts[0]];
    assert(wide.node instanceof GraceTemporal && narrow.node instanceof GraceTemporal,
        "expected nested grace composites");
    assert(nearly(wide.box.w, narrow.box.w), "page width must not change local natural width");
    const wideMembers = [wide.node.host, ...wide.node.graces].map(member => wideLayout.hostOf(member)!);
    const narrowMembers = [narrow.node.host, ...narrow.node.graces].map(member => narrowLayout.hostOf(member)!);
    assert(wideMembers.every((member, index) =>
        nearly(member.box.x - wide.box.x, narrowMembers[index].box.x - narrow.box.x)),
        "all saved local offsets must survive outer compression");
});

test("single-column fixed boxes reserve width without resizing their contents", () => {
    for (const content of ["1", "1^3", "@box(1,padding=3px,stroke=2px)"]) {
        const layout = layoutOf(`@box(${content},width=100px,padding=5px,stroke=2px) 4`);
        const frame = layout.attachments.filter(item => item.layer === "background").at(-1)!.regions[0];
        assert(nearly(frame.w, 112), "fixed width must exclude the frame's own padding and stroke");
        assert(nearly(layout.hosts[0].box.x + layout.hosts[0].box.w / 2, frame.x + frame.w / 2),
            "single-column content must be centered without changing its intrinsic box");
        assert(layout.hosts[1].box.x >= frame.x + frame.w,
            "the following note must clear the fixed frame");
    }
});

test("folded host boxes execute local width and padding constraints", () => {
    for (const source of [
        "@box(1,width=100px,padding=5px,stroke=2px)^3 4",
        "@box(1,width=100px,padding=5px,stroke=2px)_3 4",
        "{@box(1,width=100px,padding=5px,stroke=2px)^3}^5 4",
    ]) {
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.layer === "background")!.regions[0];
        assert(nearly(frame.w, 112) && nearly(layout.hosts[0].box.w, 112),
            "the folded host must retain the complete local frame width");
        assert(nearly(frame.x, layout.hosts[0].box.x), "the frame and composite must share the left occupied edge");
        assert(layout.hosts[1].box.x >= frame.x + frame.w, "the following note must clear the folded frame");
    }
    expectLayoutError("@box(1,width=1px)^3", "E_BOX_WIDTH_TOO_SMALL");
    expectLayoutError("1^@box(3,width=1px)", "E_BOX_WIDTH_TOO_SMALL");
});

test("drawn relations without occupancy still assign their endpoints to the box", () => {
    // 跨轨滑音画出几何但不申请空间：两端的轨仍归框所有，纵向排版收敛，跨行仍报错
    const layout = layoutOf("1@a @stack(2,3@b) @box({4 @gliss(a,b)})");
    const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
    assert(frame.h < 40, "the frame must not grow on every vertical pass");
    expectLayoutError("1@a @br() @stack(2,3@b) @box(@gliss(a,b))", "E_BOX_CROSS_LINE");
});
test("框的上下沿按关系实际占用的轨归属，端点只在关系不申请空间时补位", () => {
    const layout = compileScore("@page(height=500px) @stack({1@a 2@b},3) @box(@volta(a,b,1))").layout;
    strictEqual(layout.diagnostics.length, 0);
    const [frame] = layout.attachments.find(item => item.kind === "box")!.regions;
    const [house] = layout.attachments.find(item => item.kind === "volta")!.regions;
    assert(frame.y <= house.y && frame.y + frame.h >= house.y + house.h && frame.h < house.h + 10, "框只包住括线，轨距不被撑开");
});

test("多主体的框把作用域内报给成员的墨迹并入成员的占用：框不划过邻音", () => {
    const { lowering } = lowerScore("0 @box({1@a 2@b @tie(a,b)}) 3");
    const tie = lowering.attachments.find(attachment => isLayoutAttachment(attachment) && attachment.kind === "tie");
    const end = lowering.columns.flat().filter(node => node.kind === "note")[2];
    // 末端上报一段向右伸出 30px 的墨迹，并画在那里
    const layout = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            relation: attachment => attachment === tie ? {
                reads: () => [end],
                reserve: host => host.node === end ? { x: 0, y: 0, w: host.box.w + 30, h: 1 } : undefined,
                createGeometry: ({ hostOf }) => {
                    const { box } = hostOf(end);
                    return { regions: [{ x: box.x, y: box.y, w: box.w + 30, h: 1 }], paint() {} };
                },
            } : undefined,
        }),
    });
    const [frame] = layout.attachments.find(item => item.kind === "box")!.regions;
    const next = layout.hosts[layout.hosts.length - 1].box;
    assert(frame.x + frame.w <= next.x + 1e-6, `${frame.x + frame.w} ${next.x}`);
});

test("跨轨的框边是一道连续的墙：相邻的框不论挨着哪条轨都被推开，独立声部里的框不互相累加", () => {
    const frames = (source: string) => layoutOf(source).attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
    for (const source of [
        "@box(@stack(1,{2 3}),padding=12px) @box(4,padding=12px)",
        "@box(4,padding=12px) @box(@stack(1,{2 3}),padding=12px)",
        "@box(@voices(@voice(1),@voice(2)),padding=12px) @box(4,padding=12px)",
        "@box({@stack(1@a,{2 3@b}) @volta(a,b,1)},padding=12px) @box(4,padding=12px)",
    ]) {
        const [a, b] = frames(source).sort((p, q) => p.x - q.x);
        assert(a.x + a.w <= b.x + 1e-6, `${source}: ${a.x + a.w} ${b.x}`);
    }
    const [a, b] = frames("@voices(@voice({@box(@stack(1,2),padding=12px) 3}),@voice({4 @box(5,padding=12px)}))");
    assert(b.x - (a.x + a.w) < 5, "另一声部的框不在这道墙后面");
});

test("连谱号只读成员声部：框住分组的框留在外层，照样推开相邻的声部与叠行", () => {
    for (const source of [
        "@voices(@voice(1),@voice(@box(@voices(@voice(2),@voice(3)),padding=30px)))",
        "@stack(1,@box(@voices(@voice(2),@voice(3)),padding=30px))",
    ]) {
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
        const note = layout.hosts.find(host => (host.node.ast as { name?: unknown }).name === "1")!.box;
        assert(note.y + note.h <= frame.y + 1e-6 || frame.y + frame.h <= note.y + 1e-6, `${source}: ${note.y} ${frame.y}`);
    }
});

test("框墙只是为框让出的占用：别的定宽框按成员自身的范围定宽，真正过宽的成员照样报错", () => {
    const wall = "@stack({0 @box(@voices(@voice(1),@voice(@adjust(2,dr=125px))))},@box({4 5},width=WIDTH))";
    const layout = layoutOf(wall.replace("WIDTH", "250px"));
    const fixed = layout.attachments.filter(item => item.kind === "box").map(item => item.regions[0]).find(frame => nearly(frame.w, 251))!;
    const last = layout.hosts.find(host => (host.node.ast as { name?: unknown }).name === "5")!.box;
    assert(nearly(fixed.x + fixed.w - (last.x + last.w), 0.5), `末音贴着定宽框的内沿: ${fixed.x + fixed.w - (last.x + last.w)}`);
    layoutOf(wall.replace("WIDTH", "100px"));
    expectLayoutError("@stack({0 @box(@voices(@voice(1),@voice(2)))},@box({4 @adjust(5,dr=125px)},width=100px))", "E_BOX_WIDTH_TOO_SMALL");
});

test("框按作用域取墨迹：框内的歌词、组名与标点撑框，框外的歌词、房子与滑音只推邻居", () => {
    const frameOf = (layout: ReturnType<typeof layoutOf>) => layout.attachments.find(item => item.kind === "box")!.regions[0];
    const inks = (layout: ReturnType<typeof layoutOf>, kind: string) => layout.attachments.filter(item => item.kind === kind).flatMap(item => item.regions);
    const within = (outer: Rect, inner: Rect) => contains({ x: outer.x - 1e-6, y: outer.y - 1e-6, w: outer.w + 2e-6, h: outer.h + 2e-6 }, inner);
    for (const [source, kind] of [
        [`@box(@voice({1 2},,"Longestword x"),width=230px,stroke=0px)`, "lyrics"],
        [`@box(@voice({1 2},,"“ha ha。”"),width=230px,stroke=0px)`, "lyrics"],
        [`@box(@voices(@voice(1),@voice(2),connect="{1-2:LongGroup}"),width=230px,stroke=0px)`, "voices"],
    ]) {
        const layout = layoutOf(source);
        assert(inks(layout, kind).every(ink => within(frameOf(layout), ink)), `框内的文字必须在框里: ${source}`);
    }
    // 同样的歌词写在框外：框贴着音符，文字越出框
    const outside = layoutOf(`@voice(@box({1 2},width=230px,stroke=0px),,"Longestword x")`);
    assert(nearly(frameOf(outside).x, outside.hosts[0].box.x) && inks(outside, "lyrics")[0].x < frameOf(outside).x, "框外的歌词不撑框");
    // 框外的端头与滑音不算作框的内容，定宽照常
    for (const source of [
        "@box({1 2@a},width=40px,padding=0px,stroke=0px) @volta(a,a,1,2,3,4,5,6,7,8,9,10)",
        "@slide(@box({1 2},width=25px,padding=0px,stroke=0px),side=pre)",
        "@meter(2,4) @box({| @rest(4) |},width=200px,padding=0px,stroke=0px)",
    ]) assert(compileScore(source).layout.diagnostics.length === 0, source);
    // 单主体框也认它容不下的框内歌词
    expectLayoutError(`@box(@voice(1,,"Longestword"),width=42px,stroke=0px)`, "E_BOX_WIDTH_TOO_SMALL");
    // 自适应框包住框内歌词后，与邻框照样不相交
    const [a, b] = layoutOf(`@box(@voice(1,,"Longestword"),padding=32px) @box(2,padding=8px)`).attachments
        .filter(item => item.kind === "box").map(item => item.regions[0]).sort((p, q) => p.x - q.x);
    assert(a.x + a.w <= b.x + 1e-6, `${a.x + a.w} ${b.x}`);
});

test("框线是墨迹而不是额外空隙：正内边距不在已有的让位上加宽，负内边距不侵蚀别人的下界", () => {
    const lyricsOf = (source: string) => layoutOf(source).attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
    // 框外的歌词已经撑开的距离里，框边只是被容下；正文与倚音的私有序列相同
    for (const wrap of ["SCORE", "@grace(5,{SCORE})"]) {
        const words = lyricsOf(wrap.replace("SCORE", `@voice({1 {2 3} 4},,"x Longestword Nextword y")`));
        for (const padding of [-5, 0, 5]) {
            const framed = lyricsOf(wrap.replace("SCORE", `@voice({1 @box({2 3},padding=${padding}px,stroke=0px) 4},,"x Longestword Nextword y")`));
            assert(framed.every((word, index) => nearly(word.x, words[index].x)), `${wrap} padding=${padding}px`);
        }
    }
    // 收进内容的框线不让框外的音符挤进房子
    const third = (padding: number) => {
        const layout = layoutOf(`@box({1^3 2@a},padding=${padding}px,stroke=0px) @volta(a,a,1,2,3,4,5,6,7,8,9,10) 3`);
        const house = layout.attachments.find(item => item.kind === "volta")!.regions[0];
        const { box } = layout.hosts.at(-1)!;
        return [box.x, house.x + house.w];
    };
    const [x, house] = third(-15);
    assert(nearly(x, third(0)[0]) && x >= house, `${x} ${house}`);
});

test("跨越定宽框的长词按框锁住的实际距离分配，不越过下一个词", () => {
    for (const source of [
        `@voice({@box({1 2},width=60px,stroke=0px) 3},,"{internationalization@} last")`,
        `@voice({@box({1 2},width=60px,stroke=0px) 3 4},,"{internationalization@@} last")`,
    ]) {
        const [word, next] = layoutOf(source).attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions).sort((p, q) => p.x - q.x);
        assert(word.x + word.w <= next.x + 1e-6, `${source}: ${word.x + word.w} ${next.x}`);
    }
});
test("从框前跨入定宽框的括线与长词在框定下距离之后只撑开框前的段：框保持定宽，框内不重叠", () => {
    for (const source of [
        `1@a @box({2 3@b 4},width=70px,stroke=0px) @volta(a,b,1,2,3,4,5,6,7,8,9,10,11)`,
        `1@a @box({2 3@b 4 5},width=90px,stroke=0px) @volta(a,b,1,2,3,4,5,6,7,8,9,10,11)`,
        `@voice({1 @box({2 3 4},width=70px,stroke=0px)},,"{communication@@} y")`,
        `@voice({1 @box({2 3 4 5},width=90px,stroke=0px)},,"{communication@@} y")`,
        `@voice({1 1 @box({2 3 4},width=70px,stroke=0px)},,"{internationalization@@@} y")`,
        `@voice({1 @box({2 3 4},width=70px,stroke=0px)},,"{internationalization@@} y")`,
    ]) {
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
        assert(nearly(frame.w, Number(/width=(\d+)px/.exec(source)![1])), `${source}: 框宽 ${frame.w}`);
        const notes = layout.hosts.filter(host => host.node.visual).map(host => getLayoutBounds(host)).sort((p, q) => p.x - q.x);
        notes.slice(1).forEach((note, i) => assert(note.x >= notes[i].x + notes[i].w - 1e-6, `${source}: 音符重叠于 ${note.x}`));
        const words = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions).sort((p, q) => p.x - q.x);
        strictEqual(words.length, source.startsWith("@voice") ? 2 : 0);
        words.slice(1).forEach((word, i) => assert(words[i].x + words[i].w <= word.x + 1e-6, `${source}: ${words[i].x + words[i].w} ${word.x}`));
    }
});
test("单主体定宽框的左右沿由横排一次定下：晚到的悬挂标点只让内容偏心，同宽套框重合，两侧照常只隔自然间隙", () => {
    const nested = layoutOf(`@box(@box(@voice(1,,"“ha"),width=100px,stroke=0px),width=100px,stroke=0px)`);
    const [inner, outer] = nested.attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
    assert(nearly(inner.x, outer.x) && nearly(inner.w, outer.w), `${inner.x} ${outer.x}`);
    const gapAfter = (word: string) => {
        const source = `@box(@voice(1,,"${word}"),width=60px,padding=0px,stroke=0px) 2`;
        const layout = layoutOf(source);
        const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
        const next = getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.lastIndexOf("2"))!);
        return [frame.x, next.x - frame.x - frame.w];
    };
    const [x, gap] = gapAfter("一");
    for (const word of ["“一", "一”"]) {
        const [framed, after] = gapAfter(word);
        assert(nearly(framed, x) && nearly(after, gap), `${word}: ${framed} ${after}`);
    }
});

test("框按作用域内容记下的真实锚点投影：零词身的标点、内列的悬挂标点都在框里，跨槽的标点不虚占末音之后", () => {
    const frameOf = (layout: ReturnType<typeof layoutOf>) => layout.attachments.find(item => item.kind === "box")!.regions[0];
    const words = (layout: ReturnType<typeof layoutOf>) => layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
    for (const source of [
        `@box(@voice({1 2},,"。"),width=160px,stroke=0px)`,
        `@box(@voice({1 2},,"……"),width=160px,stroke=0px)`,
        `@box(@voice({1 2 3},,"x ““““y z"),width=130px,stroke=0px)`,
        `@box(@voice({1 2 3},,"x y。。。。 z"),width=130px,stroke=0px)`,
    ]) {
        const layout = layoutOf(source);
        const frame = frameOf(layout);
        assert(words(layout).every(word => word.x >= frame.x - 1e-6 && word.x + word.w <= frame.x + frame.w + 1e-6), source);
    }
    // 标点长过词身也只是首音上的墨迹：两音照常排开，不相叠
    const [first, second] = layoutOf(`@box(@voice({1 2},,"{a！！！@}"),width=60px,stroke=0px)`).hosts.map(host => getLayoutBounds(host));
    assert(second.x >= first.x + first.w, `${first.x + first.w} ${second.x}`);
});

test("定宽框压得比内容窄时越出框线的歌词照样推开框外的邻居；容不下其间的紧排距离时报过窄", () => {
    const source = `@box(@voice({1 2},,"{SuperLongWord@}"),width=80px,padding=0px,stroke=0px) 3`;
    const layout = layoutOf(source);
    const word = layout.attachments.find(item => item.kind === "lyrics")!.regions[0];
    const next = getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.lastIndexOf("3"))!);
    assert(next.x >= word.x + word.w - 1e-6, `${word.x + word.w} ${next.x}`);
    expectLayoutError("@meter(2,4) @box({| @rest(4) | 1},width=40px,padding=0px,stroke=0px)", "E_BOX_WIDTH_TOO_SMALL");
});

test("定宽框里内列越出的内容只是段距：不在框外虚占，压缩时先于音符让步，不误报过窄", () => {
    const parts = (source: string) => {
        const layout = layoutOf(source);
        const notes = layout.hosts.filter(host => host.node.kind === "note").map(host => getLayoutBounds(host));
        const words = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
        return { frame: layout.attachments.find(item => item.kind === "box")!.regions[0], notes, words, diagnostics: layout.diagnostics };
    };
    // 首音上的长词越出窄框：框外的邻音只让开框与词尾
    const plain = parts("0 @box({1 2},width=45px,padding=0px,stroke=0px) 4");
    const gap = plain.notes[3].x - (plain.frame.x + plain.frame.w);
    const long = parts(`0 @box(@voice({1 2},,"{SuperLongWord@}"),width=45px,padding=0px,stroke=0px) 4`);
    const [word] = long.words;
    assert(long.notes[3].x <= Math.max(long.frame.x + long.frame.w, word.x + word.w) + gap + 1e-6, `${long.notes[3].x} ${word.x + word.w}`);
    // 内列的长前缀让它留在框里，压到比它窄时音符照样排开
    for (const width of [80, 75]) {
        const { notes, diagnostics } = parts(`0 @box(@voice({1 2 3},,"x ““““““一 z"),width=${width}px,padding=0px,stroke=0px) 4`);
        assert(diagnostics.length === 0 && [1, 2].every(i => notes[i + 1].x >= notes[i].x + notes[i].w - 1e-6), `${width}: ${JSON.stringify(notes)}`);
    }
});

test("越出定宽框的内容推开框外的一切：内层自适应框的框线按实际间距投影，跨轨框的外溢让开每条轨", () => {
    for (const padding of [13, 20]) {
        const source = `@box(@box(@voice({1 2},,"{SuperLongWord@}"),padding=${padding}px),width=100px,padding=0px,stroke=0px) 4`;
        const layout = layoutOf(source);
        const right = Math.max(...layout.attachments.filter(item => item.kind === "box").map(({ regions: [frame] }) => frame.x + frame.w));
        const next = getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.lastIndexOf("4"))!);
        assert(next.x >= right - 1e-6, `padding=${padding}px: ${right} ${next.x}`);
    }
    const layout = layoutOf(`@box(@stack(@voice({1 2},,"{SuperLongWord@}"),{4 5 6 7}),width=80px,padding=0px,stroke=0px) @box(1,padding=16px)`);
    const word = layout.attachments.find(item => item.kind === "lyrics")!.regions[0];
    const [, after] = layout.attachments.filter(item => item.kind === "box").map(item => item.regions[0]).sort((p, q) => p.x - q.x);
    assert(after.x >= word.x + word.w - 1e-6, `${word.x + word.w} ${after.x}`);
});

test("确定画不出的框不占横向空间：内层框与不画的关系不算内容，真正画出的关系照样撑框", () => {
    const empty = "@adjust(1,dl=-99px,dr=-99px,dt=-99px,db=-99px)";
    const hide = { notation: () => ({ relation: (attachment: { kind?: string }) => attachment.kind === "slide" ? {} : undefined }) };
    const layouts = [
        `@box(${empty},width=80px,stroke=0px)`,
        `@box(@box(${empty}),width=80px,stroke=0px)`,
        `@box(@box(@box(${empty}),width=100px),width=80px,stroke=0px)`,
        `@box(@slide(${empty}),width=80px,stroke=0px)`,
    ].map(box => compileScore(`0 ${box} 2`, hide).layout);
    const x = layouts.map(layout => layout.hosts.at(-1)!.box.x);
    assert(layouts.every(layout => !layout.diagnostics.length && !layout.attachments.some(item => item.kind === "box" && item.regions.length)) && x.every(v => nearly(v, x[0])), x.join(" "));
    const tied = layoutOf(`0 @box({${empty}@a ${empty}@b @tie(a,b)},width=80px,padding=10px,stroke=0px) 2`);
    assert(tied.attachments.some(item => item.kind === "box" && item.regions.length) && tied.hosts.at(-1)!.box.x > x[0] + 80, "缩空的音符之间画出的连音线撑框");
});

test("休止两侧的小节线各是一条紧缝：框外多一根小节线不改变框内的最小宽度", () => {
    const required = (source: string) => Number(expectLayoutError(source, "E_BOX_WIDTH_TOO_SMALL").params?.required);
    const left = required("@meter(2,4) @box({| @rest(4)},width=55px,stroke=0px)");
    assert(nearly(required("@meter(2,4) @box({| @rest(4)},width=55px,stroke=0px) |"), left), "框外的右栏不算框内");
    // 左栏与休止之间的列间隔在框外，框内只算休止与右栏的紧缝
    const right = required("@meter(2,4) | @box({@rest(4) |},width=55px,stroke=0px)");
    assert(right > 55 && right < left, `${right} ${left}`);
});

test("嵌套定宽框逐层投影内层的内容，层数多时照样精确定宽", () => {
    let source = "@box(1,width=50px,padding=0px,stroke=0px)";
    for (let i = 2; i <= 16; i++) source = i % 2 ? `@box({2 ${source}},width=${50 * i}px,padding=0px,stroke=0px)` : `@box({${source} 2},width=${50 * i}px,padding=0px,stroke=0px)`;
    const widths = layoutOf(source).attachments.filter(item => item.kind === "box").map(item => item.regions[0].w);
    deepStrictEqual(widths.map(Math.round), Array.from({ length: 16 }, (_, i) => 50 * (i + 1)));
});

test("内层定宽框锁定了整段时，外层定宽框与单列时一样在两侧均分余量", () => {
    for (const content of ["1", "{1 2}"]) {
        const source = `@box(@box(${content},padding=0px,stroke=0px,width=60px),padding=0px,stroke=0px,width=80px)`;
        const [inner, outer] = layoutOf(source).attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
        assert(nearly(inner.w, 60) && nearly(outer.w, 80) && nearly(inner.x - outer.x, 10), source);
    }
});
test("锁定之后写进定宽区间内侧的占用照样推开区间外的邻居：推迟的跨入者与之后的框", () => {
    const span = (source: string) => {
        const layout = layoutOf(source);
        const frames = layout.attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
        const notes = new Map(layout.hosts.map(host => [source.slice(host.node.ast.sourceSpan.start, host.node.ast.sourceSpan.end), host.box]));
        return { frames, notes };
    };
    // 自适应框跨入同列另一轨的定宽框，推迟到它之后才留出右边距：框外的 7 仍在框线之外
    const deferred = span("@stack({@box({1 2},padding=50px) 3 7},{4 @box({5 6},width=30px,padding=0px) 8})");
    assert(deferred.notes.get("7")!.x >= deferred.frames[0].x + deferred.frames[0].w - 1e-6, "deferred");
    // 从锁定末列起的框之后才留出左边距：框外的 4 让开，框不越出左页边
    const later = span("@stack({0 @box({1 2},width=30px,padding=0px) 3},{4 5 @box({6 7},padding=50px)})");
    const frame = later.frames.find(item => item.w > 100)!;
    const four = later.notes.get("4")!;
    assert(four.x + four.w <= frame.x + 1e-6 && frame.x >= 40 - 1e-6, "later");
});
test("定宽框的内容一次换算成自由段的段距：镜像对称，紧排的休止不被拉开，放得下时不越出框线", () => {
    const parts = (source: string) => {
        const layout = layoutOf(source);
        const anchors = (kind: string) => layout.hosts.filter(host => host.node.kind === kind).map(host => host.box.x + host.box.anchor);
        const [frame] = layout.attachments.filter(item => item.kind === "box").map(item => item.regions[0]).sort((p, q) => q.w - p.w);
        const words = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
        const inside = words.length > 0 && words.every(word => word.x >= frame.x - 1e-6 && word.x + word.w <= frame.x + frame.w + 1e-6);
        return { anchors, inside, layout };
    };
    // 墙外的余量不挤压框内：比内容的自然宽度宽时词都在框里
    assert(parts(`0 @box(@voice({1 2 3},,"x ““““““一 z"),width=140px,padding=0px,stroke=0px) 4`).inside, "wide box");
    // 后缀与前缀互为镜像时间距也互为镜像，不随先处理哪一侧多收空间
    const gaps = (source: string) => {
        const [a, b, c] = parts(source).anchors("note");
        return [b - a, c - b];
    };
    const [p, q] = gaps(`@box(@voice({1 2 3},,"一。。。。。。 一。。。。 一"),width=132px,padding=0px,stroke=0px)`);
    const [r, s] = gaps(`@box(@voice({1 2 3},,"一 ““““一 ““““““一"),width=132px,padding=0px,stroke=0px)`);
    assert(nearly(p, s) && nearly(q, r), `${p} ${q} / ${r} ${s}`);
    // 有自由段时休止与小节线照旧紧排，悬挂的标点由自由段容下
    const rest = (lyric: string) => {
        const { anchors, inside } = parts(`@meter(2,4) 0 @box({| @rest(4) | @voice({1 2},,"${lyric}")},width=190px,padding=0px,stroke=0px) 3`);
        const [bar] = anchors("bar"), [at] = anchors("rest");
        return { inside, seam: at - bar };
    };
    const plain = rest("x y"), hanging = rest("““““““““一 y");
    assert(hanging.inside && nearly(hanging.seam, plain.seam), `${hanging.seam} ${plain.seam}`);
    // 首末的内层定宽框随首末列整体移动，其中非首末列的内容也由框线包住，包不下时报过窄
    const late = (width: number) => `0 @box(@voice({1 @box({2 3},width=60px,padding=0px,stroke=0px)},,"x {SuperLongWord@}"),width=${width}px,padding=0px,stroke=0px) 4`;
    const early = `0 @box(@voice({@box({1 2},width=60px,padding=0px,stroke=0px) 3},,"x ““““““““一 y"),width=200px,padding=0px,stroke=0px) 4`;
    const tail = `0 @box(@voice({1 @box({2 3},width=60px,padding=0px,stroke=0px)},,"x 一。。。。。。。。 y"),width=200px,padding=0px,stroke=0px) 4`;
    assert([late(150), early, tail].every(source => parts(source).inside), "end groups");
    expectLayoutError(late(110), "E_BOX_WIDTH_TOO_SMALL");
});

test("画不出东西的歌词不占空间，没有墨迹的成员不撑开自适应框", () => {
    const empty = "@adjust(1,dl=-99px,dr=-99px,dt=-99px,db=-99px)";
    const last = (source: string) => layoutOf(source).hosts.at(-1)!.box.x;
    for (const lyric of ["", "@"]) {
        assert(nearly(last(`2 @box(@voice(${empty},,"${lyric}"),width=130px,padding=0px,stroke=0px) 3`), last(`2 @box(${empty},width=130px,padding=0px,stroke=0px) 3`)), JSON.stringify(lyric));
        assert(nearly(last(`0 @box(@voice(${empty},,"${lyric}"),padding=10px) 2`), last(`0 @box(${empty},padding=10px) 2`)), JSON.stringify(lyric));
    }
    // 歌词行名称只画在有本轨目标的那一行上
    const named = `@adjust(@voice(|,,verse="@"),dl=-99px,dr=-99px,dt=-99px,db=-99px)`;
    assert(nearly(last(`2 @box(${named},width=130px,padding=0px,stroke=0px) 4`), last(`2 ${named} 4`)), "named row without targets");
    assert(layoutOf(`@voice(1,,verse="@")`).attachments.some(item => item.kind === "lyrics" && item.regions.length), "named row");
    // 框边贴着有墨迹的成员：框两侧与邻居的距离相同
    const layout = layoutOf(`0 @box({${empty} 2},padding=20px,stroke=0px) 3`);
    const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
    const [before, , , after] = layout.hosts.map(host => getLayoutBounds(host));
    assert(nearly(frame.x - (before.x + before.w), after.x - (frame.x + frame.w)), `${frame.x - (before.x + before.w)} ${after.x - (frame.x + frame.w)}`);
});

test("占列的单主体框不提前在主体上留白：框内歌词与房子不被多推，框外照常避让，复合体成员仍留白", () => {
    const gap = (source: string, kind: "lyrics" | "volta") => {
        const layout = layoutOf(source);
        const note = layout.hosts[0].box;
        const att = layout.attachments.find(item => item.kind === kind)!.regions[0];
        return kind === "lyrics" ? att.y - (note.y + note.h) : note.y - (att.y + att.h);
    };
    assert(nearly(gap(`@box(@voice(1,,"Longestword"),padding=24px)`, "lyrics"), gap(`@voice(1,,"Longestword")`, "lyrics")), "框内歌词与旋律间距不变");
    assert(nearly(gap(`@box({1@a @volta(a,a,1)},padding=24px)`, "volta"), gap(`1@a @volta(a,a,1)`, "volta")), "框内房子与旋律间距不变");
    // 框外歌词仍被框的占用推到框底之外
    const outer = layoutOf(`@voice(@box(1,padding=24px),,"Longestword")`);
    const frame = outer.attachments.find(item => item.kind === "box")!.regions[0];
    const lyric = outer.attachments.find(item => item.kind === "lyrics")!.regions[0];
    assert(lyric.y >= frame.y + frame.h - 1e-6, "框外歌词落在框外");
    // 复合体内部不占列的成员仍在预留时留白，和弦下音不压进内框
    const chord = layoutOf(`@up(1,@box(3,padding=10px))`);
    const chordFrame = chord.attachments.find(item => item.kind === "box")!.regions[0];
    const lower = chord.hosts[0].members![0].host.box;
    assert(lower.y >= chordFrame.y + chordFrame.h - 1e-6, "和弦下音避让成员上的框");
});