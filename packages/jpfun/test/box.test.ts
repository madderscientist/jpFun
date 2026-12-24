import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { BoxNode } from "../src/functions/box/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds, placeMembers } from "../src/layout/host.js";
import { isLayoutAttachment, type Rect } from "../src/layout/types.js";
import {
    anchorX, assert, assertNear, axisY, compileValid, contains, expectLayoutError, firstRegion,
    layoutContext, layoutOf, nearly, regionsOf,
} from "./helpers.js";

const rightEdge = (rect: Rect) => rect.x + rect.w;
const byX = (a: Rect, b: Rect) => a.x - b.x;
const fixedBox = (content: string, width: number) => `@box(${content},width=${width}px,padding=0px,stroke=0px)`;
const voiceBox = (notes: string, lyrics: string, width: number) => fixedBox(`@voice(${notes},,"${lyrics}")`, width);
const emptyNote = "@adjust(1,dl=-99px,dr=-99px,dt=-99px,db=-99px)";

const framesOf = (source: string | DocumentLayoutResult) =>
    layoutOf(source).attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
const frameOf = (source: string | DocumentLayoutResult) => firstRegion(source, "box");
const layers = (layout: DocumentLayoutResult, layer: "background" | "foreground") =>
    layout.attachments.filter(item => item.layer === layer).map(item => item.regions[0]);

function expectSeparated(left: Rect, right: Rect, source: string) {
    assert(rightEdge(left) <= right.x + 1e-6, `${source}: ${rightEdge(left)} > ${right.x}`);
}

function lastNoteBounds(layout: DocumentLayoutResult, source: string) {
    return getLayoutBounds(layout.hosts.find(host => host.node.ast.sourceSpan.start === source.length - 1)!);
}

test("关系对象向上让位，box 包含它们的完整范围", () => {
    const layout = layoutOf(`
@box({1@a 2@b @tie(a,b)}, 2px, 1px)
@box({3/@c 4/@d @beam(c,d)}, 2px, 1px)
`);
    const frames = layers(layout, "background");
    const relations = layers(layout, "foreground");
    deepStrictEqual([frames.length, relations.length], [2, 2]);

    const [tie, beam] = relations;
    const [first, , third] = layout.hosts;
    assert(tie.y < first.box.y, "tie must reserve space above its endpoint notes");
    assert(first.box.y > 0, "the track visual axis must move down to include the tie");
    assert(beam.y >= axisY(third), "beam must stay below note visual axes");

    const [frame] = frames;
    assert(frame.x < tie.x && frame.y < tie.y && rightEdge(frame) > rightEdge(tie), "box padding must extend around the tie");
    assert(frame.y + frame.h > first.box.y + first.box.h, "box must include its notes and padding");
});

test("box 的边框覆盖成员自身的图形，只有写在框内的关系才撑框", () => {
    // 减时线是成员自己的装饰，@beam 只是改由谁绘制，写在框内框外都必须落在框里
    for (const source of [
        `@box({1/ 2/},padding=0px,stroke=1px)`,
        `@box({1/@a 2/@b},padding=0px,stroke=1px) @beam(a,b)`,
        `@box(@arp(@up(@grace(4,{@adjust({1@a 2@b},dy=-50px) @beam(a,b)}),5)))`,
    ]) {
        const layout = layoutOf(source);
        const [frame] = layers(layout, "background");
        const [beam] = layers(layout, "foreground");
        assert(frame && beam && contains(frame, beam), source);
    }

    // 连音线拱在主体上方：写在框外时不该把框撑高，写在框内时必须被框住
    for (const [source, captured] of [
        [`@box({1/@a 2/@b},padding=0px,stroke=1px) @tie(a,b)`, false],
        [`@box({1/@a 2/@b @tie(a,b)},padding=0px,stroke=1px)`, true],
    ] as const) {
        const layout = layoutOf(source);
        const [frame] = layers(layout, "background");
        const tie = layout.attachments.find(item => item.sourceSpan?.start === source.indexOf("@tie"));
        assert(frame && tie, source);
        strictEqual(contains(frame, tie.regions[0]), captured, source);
    }

    const nested = layoutOf("@box({1@a @box(@down(2,@grace(4,{3@b @tie(a,b,height=30px)})))})");
    const tie = firstRegion(nested, "tie");
    deepStrictEqual(framesOf(nested).map(frame => contains(frame, tie)), [false, true]);

    for (const mark of ["@box(@text(Long))", "2<{3 4 5}"]) {
        assertNear(framesOf(`@box(@up(1,${mark}))`).at(-1)!.w, frameOf("@box(1)").w, mark);
    }
});

test("固定宽度的 box 约束成员跨度并均匀分配余宽", () => {
    const adaptive = frameOf("@box({1 2 3},padding=0px,stroke=0px)");
    const fixed = "@box({1 2 3},padding=0px,stroke=0px,width=120px)";
    const layout = layoutOf(`${fixed} 4`);
    const frame = frameOf(layout);
    assert(adaptive.w < 120, "negative default box width must preserve natural global layout");
    assertNear(frame.w, 120);
    const [first, second, third, after] = layout.hosts;
    assertNear(first.box.x, frame.x);
    assertNear(rightEdge(third.box), rightEdge(frame));
    assertNear(anchorX(second) - anchorX(first), anchorX(third) - anchorX(second), "spare width must be distributed evenly");
    assert(after.box.x > rightEdge(frame), "objects after a fixed box must remain in the global flow");

    const aligned = layoutOf(`@stack({${fixed}}, {4 5 6})`).hosts.map(anchorX);
    for (let i = 0; i < 3; i++) assertNear(aligned[i * 2], aligned[i * 2 + 1], `column ${i}`);
    // 外轨首末列更宽（升号）时，框仍只按自己的成员定宽
    const wide = layoutOf("@stack(@box({1 2},padding=0px,stroke=0px,width=100px),{#1 #2})");
    deepStrictEqual(wide.diagnostics, []);
    const [wideFrame] = layers(wide, "background");
    const [one, , two] = wide.hosts;
    assertNear(wideFrame.w, 100);
    assertNear(one.box.x, wideFrame.x);
    assertNear(rightEdge(two.box), rightEdge(wideFrame));

    const [inner, outer] = framesOf("@box({1 @box({2 3},padding=0px,stroke=0px,width=60px) 4},padding=0px,stroke=0px,width=140px)");
    assertNear(inner.w, 60);
    assertNear(outer.w, 140);
});

test("框压得比内容窄时，框外的邻居仍让开内部越出框的部分", () => {
    const { hosts } = layoutOf("1 @box({2 @text(XXXXXXXXXXXX) 3},width=32px,padding=0px,stroke=0px) 4");
    const text = hosts.find(host => host.node.kind === "text")!;
    expectSeparated(text.box, hosts.at(-1)!.box, "the following note must clear the overhanging text");
});

test("同一 lowering 改为自适应宽度后重排，不沿用上一轮的定宽结果", () => {
    const compiled = compileScore(`@box({1 2 3},padding=0px,stroke=0px,width=120px)`);
    const box = compiled.ast.content.find(node => node instanceof BoxNode);
    assert(box, "expected a box node");
    box.width = -1;
    const relaid = frameOf(layoutDocument(compiled.lowering, layoutContext));
    const fresh = frameOf("@box({1 2 3},padding=0px,stroke=0px)");
    assertNear(relaid.x, fresh.x);
    assertNear(relaid.w, fresh.w);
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
    compileValid("1 @br() @box(@up({2 @tie()},3))");
    const crossLineSource = `@box({1 @br() 2}, 2px, 1px)`;
    const { span } = expectLayoutError(crossLineSource, "E_BOX_CROSS_LINE");
    assert(crossLineSource.slice(span.start, span.end) === crossLineSource, "a cross-line box diagnostic must point to its declaration");

    const [first, second] = framesOf("@box({1}) @br() @box({2})");
    assert(second.y >= first.y + first.h, "the second box starts on its own line");
});

test("空 box 不伪造对象，边界保持有限", () => {
    const { hosts, bounds } = layoutOf("@box({})");
    strictEqual(hosts.length, 0);
    assert(Object.values(bounds).every(Number.isFinite), "empty box bounds must stay finite");
    // 成员都没有墨迹的框与绘制一样不存在，也不推开邻居
    const z = "@adjust(1,dl=-50px,dr=-50px,dt=-50px,db=-50px)";
    const lastX = (source: string) => {
        const layout = layoutOf(source);
        deepStrictEqual(regionsOf(layout, "box"), [], source);
        return layout.hosts.at(-1)!.box.x;
    };
    const baseline = lastX(`0 ${z} ${z} 3`);
    for (const option of ["padding=10px", "width=120px"]) strictEqual(lastX(`0 @box({${z} ${z}},${option}) 3`), baseline);
});

test("box 首尾留白参与横排，嵌套每层只计一次", () => {
    const plain = layoutOf("1 2 3 4").hosts;
    const expectShift = (source: string, shifts: number[]) => {
        const { layout } = compileValid(source);
        strictEqual(layout.hosts.length, shifts.length, source);
        layout.hosts.forEach(({ box }, i) => assertNear(box.x - plain[i].box.x, shifts[i], source));
        return framesOf(layout);
    };
    const [inner, outer] = expectShift("1 @box(@box({2 3},padding=3px,stroke=2px),padding=5px,stroke=2px) 4", [0, 10, 10, 20]);
    assertNear(outer.x, inner.x - 6, "the outer frame must add only its own inset");
    const [single, wrapper] = expectShift("@box(@box(1,padding=3px,stroke=2px),padding=5px,stroke=2px) 2", [10, 20]);
    assertNear(single.y - wrapper.y, 6);
    assertNear(wrapper.h - single.h, 12);

    const fixed = framesOf("@box(@box({1 2},padding=3px,stroke=2px,width=60px),padding=5px,stroke=2px,width=68px)");
    assertNear(fixed[0].w, 68);
    assertNear(fixed[1].w, 80);
    const tooSmall = expectLayoutError("@box(@box(1,padding=10px),width=20px)", "E_BOX_WIDTH_TOO_SMALL");
    assert(Number(tooSmall.params?.required) > 20 && tooSmall.params?.width === "20", tooSmall.message);
});

test("负 padding 只把框线收进内容，内容的占用不变，过量收缩时报错", () => {
    const baseline = layoutOf("1 @box({2 3},padding=0px,stroke=2px) 4");
    const narrowed = layoutOf("1 @box({2 3},padding=-2px,stroke=2px) 4");
    const before = frameOf(baseline);
    const after = frameOf(narrowed);
    assertNear(after.w, before.w - 4);
    assertNear(after.h, before.h - 4);
    // 零内边距的框线有半个线宽在内容之外，负内边距只少了那半个线宽。
    narrowed.hosts.forEach(({ box }, index) => {
        const original = baseline.hosts[index].box;
        assertNear(box.x - original.x, [0, -1, -1, -2][index]);
        assertNear(box.w, original.w);
        assertNear(box.h, original.h);
    });
    expectLayoutError("@box(1,padding=-100px)", "E_BOX_PADDING_TOO_SMALL");
    expectLayoutError("@box({1 2},padding=-12px,width=120px)", "E_BOX_PADDING_TOO_SMALL");
});

function graceLayout(source: string) {
    const layout = layoutOf(source);
    const [composite] = layout.hosts;
    const { node } = composite;
    assert(node instanceof GraceTemporal, source);
    const members = [node.host, ...node.graces].map(member => layout.hostOf(member)!);
    return { composite, node, members, frames: layers(layout, "background") };
}

test("倚音序列和宿主都预留框占位，前后倚音与嵌套框共用横向约束", () => {
    for (const side of ["pre", "post"]) {
        const { composite, members, frames } = graceLayout(`@grace(@box(1,padding=5px,stroke=2px),
            {@box(@box({2 3},padding=3px,stroke=2px),padding=5px,stroke=2px) 4},side=${side})`);
        const [host, first, second, last] = members;
        const hostFrame = frames.find(item => nearly(item.w, host.box.w + 12));
        const graceFrame = frames.find(item => nearly(item.w, first.box.w + second.box.w + 20));
        assert(hostFrame && graceFrame, "host and nested grace frames must retain their own geometry");
        assertNear(second.box.x, rightEdge(first.box), "frame padding must not enter the enclosed internal gap");
        assertNear(last.box.x, rightEdge(graceFrame), "the next local member touches the outer frame");
        assertNear(composite.box.x, side === "pre" ? graceFrame.x : hostFrame.x);
        assertNear(rightEdge(composite.box), rightEdge(side === "pre" ? hostFrame : last.box));
        assertNear(composite.box.x + composite.ports.lyric.x, host.box.x + host.ports.lyric.x);
        const before = members.map(member => ({ ...member.box }));
        placeMembers(composite);
        placeMembers(composite);
        members.forEach(({ box }, index) => {
            assertNear(box.x, before[index].x, side);
            assertNear(box.y, before[index].y, side);
        });
    }
});

test("倚音内的定宽框使用局部零间隙并保留内层约束", () => {
    const source = `@grace(1,{@box(@box({2 3},padding=3px,stroke=2px,width=60px),
        padding=5px,stroke=2px,width=68px)})`;
    const { composite, node, members, frames } = graceLayout(source);
    assertNear(frames[0].w, 68);
    assertNear(frames[1].w, 80);
    assertNear(composite.box.w, 80 + members[0].box.w + node.ast.size * 0.7 * 0.2);
    expectLayoutError("@grace(1,@box({2 3},width=1px))", "E_BOX_WIDTH_TOO_SMALL");
});

test("同时间多轨框只修改自己的首末成员，不新增列或累加另一轨留白", () => {
    const source = (padding: number) => `@stack(
        {@box({1 2},padding=${padding}px,stroke=0px) 3},
        {@box({4 5},padding=10px,stroke=0px) 6})`;
    const baseline = compileScore(source(0));
    const boxed = compileScore(source(4));
    const { columns } = boxed.lowering;
    const { hosts } = boxed.layout;
    deepStrictEqual(columns.map(column => column.length), [2, 2, 2]);
    strictEqual(hosts.length, 6);
    for (const [index, members] of columns.entries()) {
        const original = baseline.lowering.columns[index];
        assert(members.every((node, i) => node.t.equals(original[i].t) && node.T.equals(original[i].T)),
            "track timing and column membership must remain unchanged");
        assertNear(anchorX(hosts[index * 2]), anchorX(hosts[index * 2 + 1]), `column ${index}`);
    }
    hosts.forEach((host, i) => assertNear(host.box.x, baseline.layout.hosts[i].box.x, `host ${i}`));
});

test("窄页只压缩外层横排，嵌套倚音内的自然占位保持不变", () => {
    const source = "@grace(@grace(1,@box({2 3},padding=8px)),{4 5},side=post) 6 7";
    const wide = graceLayout(source);
    const narrow = graceLayout("@page(width=130px,left=10px,right=10px) " + source);
    assertNear(wide.composite.box.w, narrow.composite.box.w, "page width must not change local natural width");
    wide.members.forEach(({ box }, i) => {
        assertNear(box.x - wide.composite.box.x, narrow.members[i].box.x - narrow.composite.box.x, `member ${i}`);
    });
});

test("single-column fixed boxes reserve width without resizing their contents", () => {
    for (const content of ["1", "1^3", "@box(1,padding=3px,stroke=2px)"]) {
        const layout = layoutOf(`@box(${content},width=100px,padding=5px,stroke=2px) 4`);
        const frame = layers(layout, "background").at(-1)!;
        const [contentBox, after] = layout.hosts.map(host => host.box);
        assertNear(frame.w, 112, content);
        assertNear(contentBox.x + contentBox.w / 2, frame.x + frame.w / 2, content);
        assert(after.x >= rightEdge(frame), content);
    }
});

test("folded host boxes execute local width and padding constraints", () => {
    const box = "@box(1,width=100px,padding=5px,stroke=2px)";
    for (const source of [`${box}^3 4`, `${box}_3 4`, `{${box}^3}^5 4`]) {
        const layout = layoutOf(source);
        const [frame] = layers(layout, "background");
        const [composite, next] = layout.hosts.map(host => host.box);
        assertNear(frame.w, 112, source);
        assertNear(composite.w, 112, source);
        assertNear(frame.x, composite.x, source);
        assert(next.x >= rightEdge(frame), source);
    }
    for (const source of ["@box(1,width=1px)^3", "1^@box(3,width=1px)"]) expectLayoutError(source, "E_BOX_WIDTH_TOO_SMALL");
});

test("drawn relations without occupancy still assign their endpoints to the box", () => {
    // 跨轨滑音画出几何但不申请空间：两端的轨仍归框所有，纵向排版收敛，跨行仍报错
    const frame = firstRegion("1@a @stack(2,3@b) @box({4 @gliss(a,b)})", "box");
    assert(frame.h < 40, "the frame must not grow on every vertical pass");
    expectLayoutError("1@a @br() @stack(2,3@b) @box(@gliss(a,b))", "E_BOX_CROSS_LINE");
});

test("框的上下沿按关系实际占用的轨归属，端点只在关系不申请空间时补位", () => {
    const layout = layoutOf("@page(height=500px) @stack({1@a 2@b},3) @box(@volta(a,b,1))");
    deepStrictEqual(layout.diagnostics, []);
    const frame = frameOf(layout);
    const house = firstRegion(layout, "volta");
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
    expectSeparated(frameOf(layout), layout.hosts.at(-1)!.box, "末端墨迹");
});

test("跨轨的框边是一道连续的墙：相邻的框不论挨着哪条轨都被推开，独立声部里的框不互相累加", () => {
    for (const source of [
        "@box(@stack(1,{2 3}),padding=12px) @box(4,padding=12px)",
        "@box(4,padding=12px) @box(@stack(1,{2 3}),padding=12px)",
        "@box(@voices(@voice(1),@voice(2)),padding=12px) @box(4,padding=12px)",
        "@box({@stack(1@a,{2 3@b}) @volta(a,b,1)},padding=12px) @box(4,padding=12px)",
    ]) {
        const [a, b] = framesOf(source).sort(byX);
        expectSeparated(a, b, source);
    }
    const [a, b] = framesOf("@voices(@voice({@box(@stack(1,2),padding=12px) 3}),@voice({4 @box(5,padding=12px)}))");
    assert(b.x - rightEdge(a) < 5, "另一声部的框不在这道墙后面");
});

test("连谱号只读成员声部：框住分组的框留在外层，照样推开相邻的声部与叠行", () => {
    for (const source of [
        "@voices(@voice(1),@voice(@box(@voices(@voice(2),@voice(3)),padding=30px)))",
        "@stack(1,@box(@voices(@voice(2),@voice(3)),padding=30px))",
    ]) {
        const layout = layoutOf(source);
        const frame = frameOf(layout);
        const note = layout.hosts.find(({ node }) => "name" in node.ast && node.ast.name === "1")!.box;
        assert(note.y + note.h <= frame.y + 1e-6 || frame.y + frame.h <= note.y + 1e-6, `${source}: ${note.y} ${frame.y}`);
    }
});

test("框墙只是为框让出的占用：别的定宽框按成员自身的范围定宽，真正过宽的成员照样报错", () => {
    const wall = (width: number) => `@stack({0 @box(@voices(@voice(1),@voice(@adjust(2,dr=125px))))},@box({4 5},width=${width}px))`;
    const layout = layoutOf(wall(250));
    const fixed = framesOf(layout).find(frame => nearly(frame.w, 251))!;
    const last = layout.hosts.find(({ node }) => "name" in node.ast && node.ast.name === "5")!.box;
    assertNear(rightEdge(fixed) - rightEdge(last), 0.5, "末音贴着定宽框的内沿");
    layoutOf(wall(100));
    expectLayoutError("@stack({0 @box(@voices(@voice(1),@voice(2)))},@box({4 @adjust(5,dr=125px)},width=100px))", "E_BOX_WIDTH_TOO_SMALL");
});

test("框按作用域取墨迹：框内的歌词、组名与标点撑框，框外的歌词、房子与滑音只推邻居", () => {
    const within = (outer: Rect, inner: Rect) => contains({ x: outer.x - 1e-6, y: outer.y - 1e-6, w: outer.w + 2e-6, h: outer.h + 2e-6 }, inner);
    for (const [source, kind] of [
        [`@box(@voice({1 2},,"Longestword x"),width=230px,stroke=0px)`, "lyrics"],
        [`@box(@voice({1 2},,"“ha ha。”"),width=230px,stroke=0px)`, "lyrics"],
        [`@box(@voices(@voice(1),@voice(2),connect="{1-2:LongGroup}"),width=230px,stroke=0px)`, "voices"],
    ]) {
        const layout = layoutOf(source);
        assert(regionsOf(layout, kind).every(ink => within(frameOf(layout), ink)), source);
    }
    // 同样的歌词写在框外：框贴着音符，文字越出框
    const outside = layoutOf(`@voice(@box({1 2},width=230px,stroke=0px),,"Longestword x")`);
    const frame = frameOf(outside);
    assert(nearly(frame.x, outside.hosts[0].box.x) && firstRegion(outside, "lyrics").x < frame.x, "框外的歌词不撑框");
    // 框外的端头与滑音不算作框的内容，定宽照常
    for (const source of [
        "@box({1 2@a},width=40px,padding=0px,stroke=0px) @volta(a,a,1,2,3,4,5,6,7,8,9,10)",
        "@slide(@box({1 2},width=25px,padding=0px,stroke=0px),side=pre)",
        "@meter(2,4) @box({| @rest(4) |},width=200px,padding=0px,stroke=0px)",
    ]) deepStrictEqual(layoutOf(source).diagnostics, [], source);
    // 单主体框也认它容不下的框内歌词
    expectLayoutError(`@box(@voice(1,,"Longestword"),width=42px,stroke=0px)`, "E_BOX_WIDTH_TOO_SMALL");
    // 自适应框包住框内歌词后，与邻框照样不相交
    const [a, b] = framesOf('@box(@voice(1,,"Longestword"),padding=32px) @box(2,padding=8px)').sort(byX);
    expectSeparated(a, b, "自适应框");
});

test("框线是墨迹而不是额外空隙：正内边距不在已有的让位上加宽，负内边距不侵蚀别人的下界", () => {
    // 框外的歌词已经撑开的距离里，框边只是被容下；正文与倚音的私有序列相同
    for (const wrap of ["SCORE", "@grace(5,{SCORE})"]) {
        const words = (middle: string) => regionsOf(wrap.replace("SCORE", `@voice({1 ${middle} 4},,"x Longestword Nextword y")`), "lyrics");
        const plain = words("{2 3}");
        for (const padding of [-5, 0, 5]) {
            const framed = words(`@box({2 3},padding=${padding}px,stroke=0px)`);
            framed.forEach((word, i) => assertNear(word.x, plain[i].x, `${wrap} padding=${padding}px`));
        }
    }
    // 收进内容的框线不让框外的音符挤进房子
    const third = (padding: number) => {
        const layout = layoutOf(`@box({1^3 2@a},padding=${padding}px,stroke=0px) @volta(a,a,1,2,3,4,5,6,7,8,9,10) 3`);
        return [layout.hosts.at(-1)!.box.x, rightEdge(firstRegion(layout, "volta"))];
    };
    const [x, house] = third(-15);
    assert(nearly(x, third(0)[0]) && x >= house, `${x} ${house}`);
});

test("跨越定宽框的长词按框锁住的实际距离分配，不越过下一个词", () => {
    for (const source of [
        `@voice({@box({1 2},width=60px,stroke=0px) 3},,"{internationalization@} last")`,
        `@voice({@box({1 2},width=60px,stroke=0px) 3 4},,"{internationalization@@} last")`,
    ]) {
        const [word, next] = regionsOf(source, "lyrics").sort(byX);
        expectSeparated(word, next, source);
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
        const width = Number(/width=(\d+)px/.exec(source)![1]);
        assertNear(frameOf(layout).w, width, source);
        const notes = layout.hosts.filter(host => host.node.visual).map(host => getLayoutBounds(host));
        const words = regionsOf(layout, "lyrics");
        strictEqual(words.length, source.startsWith("@voice") ? 2 : 0);
        for (const items of [notes, words]) {
            items.sort(byX);
            for (let i = 1; i < items.length; i++) expectSeparated(items[i - 1], items[i], source);
        }
    }
});

test("单主体定宽框的左右沿由横排一次定下：晚到的悬挂标点只让内容偏心，同宽套框重合，两侧照常只隔自然间隙", () => {
    const [inner, outer] = framesOf('@box(@box(@voice(1,,"“ha"),width=100px,stroke=0px),width=100px,stroke=0px)');
    assert(nearly(inner.x, outer.x) && nearly(inner.w, outer.w), `${inner.x} ${outer.x}`);
    const gapAfter = (word: string) => {
        const source = `${voiceBox("1", word, 60)} 2`;
        const layout = layoutOf(source);
        const frame = frameOf(layout);
        return [frame.x, lastNoteBounds(layout, source).x - rightEdge(frame)];
    };
    const [x, gap] = gapAfter("一");
    for (const word of ["“一", "一”"]) {
        const [framed, after] = gapAfter(word);
        assert(nearly(framed, x) && nearly(after, gap), `${word}: ${framed} ${after}`);
    }
});

test("框按作用域内容记下的真实锚点投影：零词身的标点、内列的悬挂标点都在框里，跨槽的标点不虚占末音之后", () => {
    for (const source of [
        `@box(@voice({1 2},,"。"),width=160px,stroke=0px)`,
        `@box(@voice({1 2},,"……"),width=160px,stroke=0px)`,
        `@box(@voice({1 2 3},,"x ““““y z"),width=130px,stroke=0px)`,
        `@box(@voice({1 2 3},,"x y。。。。 z"),width=130px,stroke=0px)`,
    ]) {
        const layout = layoutOf(source);
        const frame = frameOf(layout);
        assert(regionsOf(layout, "lyrics").every(word => word.x >= frame.x - 1e-6 && rightEdge(word) <= rightEdge(frame) + 1e-6), source);
    }
    // 标点长过词身也只是首音上的墨迹：两音照常排开，不相叠
    const [first, second] = layoutOf(`@box(@voice({1 2},,"{a！！！@}"),width=60px,stroke=0px)`).hosts.map(host => getLayoutBounds(host));
    assert(second.x >= first.x + first.w, `${first.x + first.w} ${second.x}`);
});

test("定宽框压得比内容窄时越出框线的歌词照样推开框外的邻居；容不下其间的紧排距离时报过窄", () => {
    const source = `${voiceBox("{1 2}", "{SuperLongWord@}", 80)} 3`;
    const layout = layoutOf(source);
    expectSeparated(firstRegion(layout, "lyrics"), lastNoteBounds(layout, source), source);
    expectLayoutError("@meter(2,4) @box({| @rest(4) | 1},width=40px,padding=0px,stroke=0px)", "E_BOX_WIDTH_TOO_SMALL");
});

test("定宽框里内列越出的内容只是段距：不在框外虚占，压缩时先于音符让步，不误报过窄", () => {
    const parts = (source: string) => {
        const layout = layoutOf(source);
        const notes = layout.hosts.filter(host => host.node.kind === "note").map(host => getLayoutBounds(host));
        return { frame: frameOf(layout), notes, words: regionsOf(layout, "lyrics"), diagnostics: layout.diagnostics };
    };
    // 首音上的长词越出窄框：框外的邻音只让开框与词尾
    const plain = parts(`0 ${fixedBox("{1 2}", 45)} 4`);
    const gap = plain.notes[3].x - rightEdge(plain.frame);
    const long = parts(`0 ${voiceBox("{1 2}", "{SuperLongWord@}", 45)} 4`);
    const end = Math.max(rightEdge(long.frame), rightEdge(long.words[0]));
    assert(long.notes[3].x <= end + gap + 1e-6, "末音只让开框与词尾");
    // 内列的长前缀让它留在框里，压到比它窄时音符照样排开
    for (const width of [80, 75]) {
        const source = `0 ${voiceBox("{1 2 3}", "x ““““““一 z", width)} 4`;
        const { notes, diagnostics } = parts(source);
        deepStrictEqual(diagnostics, [], source);
        for (const i of [1, 2]) expectSeparated(notes[i], notes[i + 1], source);
    }
});

test("越出定宽框的内容推开框外的一切：内层自适应框的框线按实际间距投影，跨轨框的外溢让开每条轨", () => {
    for (const padding of [13, 20]) {
        const source = `@box(@box(@voice({1 2},,"{SuperLongWord@}"),padding=${padding}px),width=100px,padding=0px,stroke=0px) 4`;
        const layout = layoutOf(source);
        const right = Math.max(...framesOf(layout).map(rightEdge));
        assert(lastNoteBounds(layout, source).x >= right - 1e-6, source);
    }
    const layout = layoutOf(`@box(@stack(@voice({1 2},,"{SuperLongWord@}"),{4 5 6 7}),width=80px,padding=0px,stroke=0px) @box(1,padding=16px)`);
    const [, after] = framesOf(layout).sort(byX);
    expectSeparated(firstRegion(layout, "lyrics"), after, "跨轨框");
});

test("确定画不出的框不占横向空间：内层框与不画的关系不算内容，真正画出的关系照样撑框", () => {
    const hide = { notation: () => ({ relation: (attachment: { kind?: string }) => attachment.kind === "slide" ? {} : undefined }) };
    const positions = [emptyNote, `@box(${emptyNote})`, `@box(@box(${emptyNote}),width=100px)`, `@slide(${emptyNote})`]
        .map(content => {
            const { layout } = compileScore(`0 @box(${content},width=80px,stroke=0px) 2`, hide);
            deepStrictEqual(layout.diagnostics, [], content);
            deepStrictEqual(regionsOf(layout, "box"), [], content);
            return layout.hosts.at(-1)!.box.x;
        });
    positions.forEach(x => assertNear(x, positions[0]));
    const tied = layoutOf(`0 @box({${emptyNote}@a ${emptyNote}@b @tie(a,b)},width=80px,padding=10px,stroke=0px) 2`);
    assert(regionsOf(tied, "box").length && tied.hosts.at(-1)!.box.x > positions[0] + 80, "缩空的音符之间画出的连音线撑框");
});

test("休止两侧的小节线各是一条紧缝：框外多一根小节线不改变框内的最小宽度", () => {
    const required = (source: string) => Number(expectLayoutError(source, "E_BOX_WIDTH_TOO_SMALL").params?.required);
    const source = "@meter(2,4) @box({| @rest(4)},width=55px,stroke=0px)";
    const left = required(source);
    assertNear(required(`${source} |`), left, "框外的右栏不算框内");
    // 左栏与休止之间的列间隔在框外，框内只算休止与右栏的紧缝
    const right = required("@meter(2,4) | @box({@rest(4) |},width=55px,stroke=0px)");
    assert(right > 55 && right < left, `${right} ${left}`);
});

test("嵌套定宽框逐层投影内层的内容，层数多时照样精确定宽", () => {
    let source = fixedBox("1", 50);
    for (let i = 2; i <= 16; i++) {
        const notes = i % 2 ? `2 ${source}` : `${source} 2`;
        source = fixedBox(`{${notes}}`, 50 * i);
    }
    deepStrictEqual(framesOf(source).map(frame => Math.round(frame.w)), Array.from({ length: 16 }, (_, i) => 50 * (i + 1)));
});

test("内层定宽框锁定了整段时，外层定宽框与单列时一样在两侧均分余量", () => {
    for (const content of ["1", "{1 2}"]) {
        const source = `@box(@box(${content},padding=0px,stroke=0px,width=60px),padding=0px,stroke=0px,width=80px)`;
        const [inner, outer] = framesOf(source);
        assert(nearly(inner.w, 60) && nearly(outer.w, 80) && nearly(inner.x - outer.x, 10), source);
    }
});

test("锁定之后写进定宽区间内侧的占用照样推开区间外的邻居：推迟的跨入者与之后的框", () => {
    const span = (source: string) => {
        const layout = layoutOf(source);
        const notes = new Map(layout.hosts.map(host => [source.slice(host.node.ast.sourceSpan.start, host.node.ast.sourceSpan.end), host.box]));
        return { frames: framesOf(layout), notes };
    };
    // 自适应框跨入同列另一轨的定宽框，推迟到它之后才留出右边距：框外的 7 仍在框线之外
    const deferred = span("@stack({@box({1 2},padding=50px) 3 7},{4 @box({5 6},width=30px,padding=0px) 8})");
    expectSeparated(deferred.frames[0], deferred.notes.get("7")!, "deferred");
    // 从锁定末列起的框之后才留出左边距：框外的 4 让开，框不越出左页边
    const later = span("@stack({0 @box({1 2},width=30px,padding=0px) 3},{4 5 @box({6 7},padding=50px)})");
    const frame = later.frames.find(item => item.w > 100)!;
    expectSeparated(later.notes.get("4")!, frame, "later");
    assert(frame.x >= 40 - 1e-6, "左侧页边");
});

test("定宽框的内容一次换算成自由段的段距：镜像对称，紧排的休止不被拉开，放得下时不越出框线", () => {
    const parts = (source: string) => {
        const layout = layoutOf(source);
        const anchors = (kind: string) => layout.hosts.filter(host => host.node.kind === kind).map(anchorX);
        const [frame] = framesOf(layout).sort((a, b) => b.w - a.w);
        const words = regionsOf(layout, "lyrics");
        const inside = words.length > 0 && words.every(word => word.x >= frame.x - 1e-6 && rightEdge(word) <= rightEdge(frame) + 1e-6);
        return { anchors, inside };
    };
    // 墙外的余量不挤压框内：比内容的自然宽度宽时词都在框里
    assert(parts(`0 ${voiceBox("{1 2 3}", "x ““““““一 z", 140)} 4`).inside, "wide box");
    // 后缀与前缀互为镜像时间距也互为镜像，不随先处理哪一侧多收空间
    const gaps = (lyrics: string) => {
        const [a, b, c] = parts(voiceBox("{1 2 3}", lyrics, 132)).anchors("note");
        return [b - a, c - b];
    };
    const [p, q] = gaps("一。。。。。。 一。。。。 一");
    const [r, s] = gaps("一 ““““一 ““““““一");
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
    const nested = (notes: string, lyrics: string, width = 200) => `0 ${voiceBox(notes, lyrics, width)} 4`;
    const tail = `{1 ${fixedBox("{2 3}", 60)}}`;
    const early = `{${fixedBox("{1 2}", 60)} 3}`;
    const late = (width: number) => nested(tail, "x {SuperLongWord@}", width);
    for (const source of [late(150), nested(early, "x ““““““““一 y"), nested(tail, "x 一。。。。。。。。 y")]) {
        assert(parts(source).inside, source);
    }
    expectLayoutError(late(110), "E_BOX_WIDTH_TOO_SMALL");
});

test("画不出东西的歌词不占空间，没有墨迹的成员不撑开自适应框", () => {
    const last = (source: string) => layoutOf(source).hosts.at(-1)!.box.x;
    const fixed = (content: string) => last(`2 ${fixedBox(content, 130)} 3`);
    const padded = (content: string) => last(`0 @box(${content},padding=10px) 2`);
    for (const lyric of ["", "@"]) {
        const voice = `@voice(${emptyNote},,"${lyric}")`;
        assertNear(fixed(voice), fixed(emptyNote), voice);
        assertNear(padded(voice), padded(emptyNote), voice);
    }
    // 歌词行名称只画在有本轨目标的那一行上
    const named = '@adjust(@voice(|,,verse="@"),dl=-99px,dr=-99px,dt=-99px,db=-99px)';
    assertNear(last(`2 ${fixedBox(named, 130)} 4`), last(`2 ${named} 4`), "named row without targets");
    assert(regionsOf('@voice(1,,verse="@")', "lyrics").length > 0, "named row");
    // 框边贴着有墨迹的成员：框两侧与邻居的距离相同
    const layout = layoutOf(`0 @box({${emptyNote} 2},padding=20px,stroke=0px) 3`);
    const frame = frameOf(layout);
    const [before, , , after] = layout.hosts.map(host => getLayoutBounds(host));
    assertNear(frame.x - rightEdge(before), after.x - rightEdge(frame));
});

test("单主体框的留白不改变框内歌词、房子与旋律的间距", () => {
    const gap = (source: string, kind: "lyrics" | "volta") => {
        const layout = layoutOf(source);
        const note = layout.hosts[0].box;
        const att = firstRegion(layout, kind);
        return kind === "lyrics" ? att.y - (note.y + note.h) : note.y - (att.y + att.h);
    };
    assertNear(gap(`@box(@voice(1,,"Longestword"),padding=24px)`, "lyrics"), gap(`@voice(1,,"Longestword")`, "lyrics"), "框内歌词与旋律间距不变");
    assertNear(gap(`@box({1@a @volta(a,a,1)},padding=24px)`, "volta"), gap(`1@a @volta(a,a,1)`, "volta"), "框内房子与旋律间距不变");
});
