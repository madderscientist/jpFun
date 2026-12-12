import { test } from "node:test";

import { BoxNode } from "../src/functions/box/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { compileScore } from "../src/pipeline.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import type { Rect } from "../src/layout/types.js";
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
    const outsideSource = `@box({1/@a 2/@b},padding=0px,stroke=1px) @tie(a,b)`;
    const outside = layoutOf(outsideSource);
    const outsideFrame = outside.attachments.find(item => item.layer === "background")!;
    assert(!contains(outsideFrame.regions[0], tieOf(outside, outsideSource).regions[0]),
        "a tie declared outside the box must not be captured merely because its endpoints are inside");

    const insideSource = `@box({1/@a 2/@b @tie(a,b)},padding=0px,stroke=1px)`;
    const inside = layoutOf(insideSource);
    const insideFrame = inside.attachments.find(item => item.layer === "background")!;
    assert(contains(insideFrame.regions[0], tieOf(inside, insideSource).regions[0]),
        "a tie declared inside the box must be captured");
});

function contains(outer: Rect, inner: Rect) {
    return outer.x <= inner.x
        && outer.y <= inner.y
        && outer.x + outer.w >= inner.x + inner.w
        && outer.y + outer.h >= inner.y + inner.h;
}

function tieOf(layout: DocumentLayoutResult, source: string) {
    const tie = layout.attachments.find(item => item.sourceSpan?.start === source.indexOf("@tie"));
    assert(tie, `${source} must create a tie`);
    return tie;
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

    const nestedFixedBoxes = layoutOf(
        `@box({1 @box({2 3},padding=0px,stroke=0px,width=60px) 4},padding=0px,stroke=0px,width=140px)`,
    ).attachments;
    assert(nearly(nestedFixedBoxes[0].regions[0].w, 60), "the inner fixed box must keep its exact width");
    assert(nearly(nestedFixedBoxes[1].regions[0].w, 140), "the outer fixed box must preserve the nested constraint");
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

test("矛盾、交叉与过窄的 box 各自报告到它的声明处", () => {
    // 交叉约束只要求指向引入交叉的那个 box，其余都指向整个外层声明
    for (const [source, code, whole] of [
        [`@box(@box({1 2},padding=0px,stroke=0px,width=60px),padding=0px,stroke=0px,width=80px)`, "E_BOX_CONSTRAINT_CONFLICT", true],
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

test("负 padding 收窄边框与占位，过量收缩时报错", () => {
    const baseline = layoutOf("1 @box({2 3},padding=0px,stroke=2px) 4");
    const narrowed = layoutOf("1 @box({2 3},padding=-2px,stroke=2px) 4");
    assert(nearly(narrowed.attachments[0].regions[0].w, baseline.attachments[0].regions[0].w - 4)
        && nearly(narrowed.attachments[0].regions[0].h, baseline.attachments[0].regions[0].h - 4),
        "negative padding must inset both frame edges");
    assert(narrowed.hosts.every((node, index) =>
        nearly(node.box.x - baseline.hosts[index].box.x, [0, -2, -2, -4][index])
        && nearly(node.box.w, baseline.hosts[index].box.w)
        && nearly(node.box.h, baseline.hosts[index].box.h)),
        "only external spacing changes; content dimensions and internal spacing stay unchanged");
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
        node.onPlaced(composite);
        node.onPlaced(composite);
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
