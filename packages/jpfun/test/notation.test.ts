import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { NotationFactory } from "../src/layout/notation.js";
import { isLayoutAttachment, type HostPainter, type LayoutAttachment } from "../src/layout/types.js";
import { lowerScore } from "../src/pipeline.js";
import { layoutContext, recordCommands } from "./helpers.js";

const notes = (layout: DocumentLayoutResult) => layout.hosts.filter(host => host.node.kind === "note");

/** 不画任何东西的 10×10 方块画法 */
const square: HostPainter = {
    prepareLayout({ box }) { Object.assign(box, { w: 10, h: 10, anchor: 5, visualAxis: 10 }); },
};

test("覆盖画法后，关系与微调登记的主体钩子照常生效，且不影响默认排版", () => {
    const { lowering } = lowerScore("@box(1) @adjust({2}, dw=10px)");
    const before = recordCommands(layoutDocument(lowering, layoutContext));
    const notation: NotationFactory = () => ({ host: node => node.kind === "note" ? square : undefined });
    const layout = layoutDocument(lowering, layoutContext, { notation });
    const [boxed, adjusted] = notes(layout);

    strictEqual(boxed.box.w, 10);
    ok(getLayoutBounds(boxed).h > boxed.box.h, "box 的留白钩子应作用于覆盖画法");
    const [frame] = layout.attachments.find(attachment => attachment.kind === "box")!.regions;
    ok(frame.x < boxed.box.x && frame.y < boxed.box.y);
    strictEqual(adjusted.box.w, 20);
    deepStrictEqual(recordCommands(layoutDocument(lowering, layoutContext)), before);
});

test("改画或丢弃附件：它登记的钩子随之失效，依赖它的查询读到新几何", () => {
    const { lowering } = lowerScore("@box({1@a 1@b @tie(a,b)})");
    const clearance = (layout: DocumentLayoutResult) => notes(layout)[0].decorations.length;
    strictEqual(clearance(layoutDocument(lowering, layoutContext)), 1);

    const dropped = layoutDocument(lowering, layoutContext, {
        notation: () => ({ relation: attachment => attachment.kind === "tie" ? null : undefined }),
    });
    strictEqual(clearance(dropped), 0);
    ok(!dropped.attachments.some(attachment => attachment.kind === "tie"));

    const arcTop = ({ box }: { box: { y: number } }) => box.y - 30;
    const redrawn = layoutDocument(lowering, layoutContext, {
        notation: () => ({
            relation: attachment => attachment.kind === "tie" ? {
                createGeometry(context) {
                    const host = context.hostOf(attachment.endPoints![0]);
                    return { regions: [{ x: host.box.x, y: arcTop(host), w: 1, h: 1 }], paint() {} };
                },
            } : undefined,
        }),
    });
    strictEqual(clearance(redrawn), 0);
    const [frame] = redrawn.attachments.find(attachment => attachment.kind === "box")!.regions;
    ok(frame.y < arcTop(notes(redrawn)[0]), "box 的内容边界应包含改画后的几何");
});

test("丢弃只影响被丢弃的附件：共享端点的连音线保留留白，歌词不再依赖丢弃的背景框", () => {
    const ties = lowerScore("1@a 1@b 1@c @tie(a,b) @tie(b,c)").lowering;
    const [first] = ties.attachments.filter(isLayoutAttachment).filter(attachment => attachment.kind === "tie");
    const layout = layoutDocument(ties, layoutContext, { notation: () => ({ relation: attachment => attachment === first ? null : undefined }) });
    strictEqual(notes(layout)[1].decorations.length, 1);

    const { lowering } = lowerScore(`@voice({@box({1 2}) 3}, A, "la la la")`);
    const framed = layoutDocument(lowering, layoutContext, {
        notation: () => ({ relation: attachment => attachment.kind === "box" ? null : undefined }),
    });
    deepStrictEqual(framed.attachments.map(attachment => attachment.kind), ["lyrics"]);
});

test("记谱法附件先于文档附件测量；画法可去掉它不画的装饰", () => {
    const { lowering } = lowerScore("1/@a 1@b @tie(a,b)");
    const staff: LayoutAttachment = {
        kind: "staff",
        layer: "background",
        createGeometry: () => ({ regions: [{ x: 0, y: 0, w: 1, h: 1 }], paint() {} }),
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
                    seen = context.getAttachmentBox(staff);
                    return { regions: [], paint() {} };
                },
            } : undefined,
        }),
    });
    ok(seen);
    deepStrictEqual(layout.attachments.map(attachment => attachment.kind), ["staff", "tie"]);
    strictEqual(notes(layout)[0].decorations.length, 0);
});