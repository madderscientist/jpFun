import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { GraceTemporal } from "../src/functions/grace/index.js";
import type { TemporalNodeBase } from "../src/functions/temporal.js";
import type { DocumentLayoutResult } from "../src/layout/engine.js";
import {
    anchorX, assert, assertNear, attachmentCommands, compileValid, expectCompileError, firstRegion, layoutContext, layoutOf, lower, nearly,
} from "./helpers.js";

function bracketOf(layout: DocumentLayoutResult, label?: string) {
    const bracket = layout.attachments.find(item => item.kind === "tuplet");
    assert(bracket, "缺少连音组括线");
    const commands = attachmentCommands(bracket);
    const number = commands.find(command => command.kind === "text");
    assert(number, "括线缺少单位数");
    if (label !== undefined) strictEqual(number.text, label);
    return { region: bracket.regions[0], number, commands };
}

test("tuplet 从内容推导单位数，缩放时间并在成员上方居中绘制括线", () => {
    const group = "@tuplet({1/23},4)";
    const { lowering, layout } = compileValid(`${group} 4`);
    deepStrictEqual(lowering.columns.map(([event]) => [event.t.toString(), event.T.toString()]),
        [["0", "2/5"], ["2/5", "4/5"], ["6/5", "4/5"], ["2", "1"]]);
    assert(lowering.duration.equals(3));
    compileValid(`@meter(2,4) ${group} |`);

    const { region, number, commands } = bracketOf(layout, "5");
    const [first, , last] = layout.hosts;
    const left = first.box.x + (first.ports["body.left"]?.x ?? 0);
    const right = last.box.x + (last.ports["body.right"]?.x ?? last.box.w);
    strictEqual(commands.filter(command => command.kind === "line").length, 4, "两段横线、两个端钩");
    assertNear(number.x, (left + right) / 2);
    assert(layout.hosts.slice(0, 3).every(host => region.y < host.box.y));

    const tall = layoutOf(`${group} 3^4^5`);
    const bracket = bracketOf(tall, "5").region;
    assertNear(tall.hosts[0].box.y - bracket.y - bracket.h, first.box.y - region.y - region.h, "区间外的高音不影响括线");
});

test("tuplet 支持等长与扩张比例", () => {
    const triplet = lower(`@tuplet({1/2/3/},2)`);
    assert(triplet.columns.every(column => column[0].T.equals(1, 3)),
        "three eighth notes in two units must each last 1/3 QN");
    assert(triplet.attachments.length === 2,
        "three divided tuplet members must create one automatic beam plus one tuplet bracket");

    const duplet = lower(`@tuplet({12},3)`);
    assert(duplet.duration.equals(3) && duplet.columns[1][0].t.equals(3, 2),
        "two quarter notes in three units must expand to 3/2 QN each");
});

test("tuplet 拒绝无时值、非法比例与并行内容", () => {
    expectCompileError(`@tuplet({@text(A)},2)`, "E_TUPLET_EMPTY");
    deepStrictEqual(expectCompileError(`@tuplet({1/. 2/},2)`, "E_TUPLET_NON_INTEGRAL_UNITS").params,
        { total: "5/4", shortest: "1/2", units: "5/2" });
    expectCompileError(`@tuplet({12},2)`, "E_TUPLET_INVALID_RATIO");
    expectCompileError(`@tuplet({1&2},3)`, "E_TUPLET_PARALLEL_CONTENT");
    expectCompileError(`@tuplet({12},0)`, "E_TUPLET_INVALID_NORMAL");
    expectCompileError(`@tuplet({1 @br() 2},3)`, "E_TUPLET_CROSS_LINE");
});

test("tuplet 在 onTimeState 向 up 与 grace 的隐藏成员同步最终宿主时值", () => {
    const up = lower(`@tuplet({@up(1.,3) 2.},1)`).columns[0][0] as TemporalNodeBase & {
        members: readonly TemporalNodeBase[];
    };
    assert(up.T.equals(3, 4) && up.members.every(member => member.T.equals(3, 4)),
        "up members must receive the rewritten chord duration");

    const grace = lower("@tuplet({2>1 3},3)").columns[0][0];
    assert(grace instanceof GraceTemporal);
    assert(grace.T.equals(3, 2) && grace.host.T.equals(3, 2),
        "the grace host must receive the rewritten composite duration");
    assert(grace.graces[0].T.equals(1, 2), "grace members must preserve their written duration");
});

test("短跨度的单位数比括线宽时，区域与包住它的框都盖住整个数字", () => {
    for (const source of ["@box(@tuplet({1 2//////////},2),padding=0px)", "@box(@tuplet({1 @adjust(2,dx=-28px)},1),padding=0px)"]) {
        const result = layoutOf(source);
        const { region, number } = bracketOf(result);
        const { w } = layoutContext.textMeasurer.measureText(number.text, number.style);
        for (const { x, w: width } of [region, firstRegion(result, "box")]) {
            assert(x <= number.x - w / 2 + 1e-6 && x + width >= number.x + w / 2 - 1e-6, `${source}: ${x} ${width}`);
        }
    }
});

test("单位数比括线宽时撑开端点的距离：数字不越出括线，包住它的框不划过邻音", () => {
    const result = layoutOf("0/// @box(@tuplet({1 2//////////},2),padding=8px) 3///");
    const frame = firstRegion(result, "box");
    const [before, , , after] = result.hosts.map(host => host.box);
    assert(frame.x >= before.x + before.w && frame.x + frame.w <= after.x, `${before.x + before.w} ${frame.x} ${frame.x + frame.w} ${after.x}`);
});

test("单位数撑开的距离按各段自然间距分摊：多音的连音组等时值等距，自然跨度够宽时不撑开", () => {
    const gaps = (source: string) => {
        const anchors = layoutOf(source).hosts.filter(host => host.node.kind === "note").map(anchorX);
        return anchors.slice(1).map((x, i) => x - anchors[i]);
    };
    const natural = gaps("@tuplet({1 2 3 4 5//////////},2)");
    for (const spacing of [gaps("@tuplet({1 2 3 4////////////////},2)"), natural]) {
        assert(spacing.every(gap => nearly(gap, spacing[0])), String(spacing));
    }
    deepStrictEqual(natural, gaps("@tuplet({1 2 3 4 5//////////},4)"));
});

test("嵌套 tuplet 从内到外缩放时值并依次避让括线", () => {
    const { lowering, layout } = compileValid("@tuplet({@tuplet({1/2/3/},2) 4},3)");
    assert(lowering.duration.equals(1));
    const brackets = layout.attachments
        .filter(item => attachmentCommands(item).some(command => command.kind === "text"))
        .map(item => item.regions[0])
        .sort((left, right) => left.y - right.y);
    assert(brackets.length === 2, "nested tuplets must draw two brackets");
    const [outer, inner] = brackets;
    assert(outer.y + outer.h <= inner.y + 1e-6,
        "the outer bracket must clear the inner one instead of overlapping it");
});

test("tuplet 主体横移或纵移后仍按最终位置避让", () => {
    for (const adjustment of ["dx=200px", "dy=-40px"]) {
        const result = layoutOf(`@adjust({@tuplet({1/23},4)}, ${adjustment})`);
        const { region } = bracketOf(result, "5");
        assert(region.y + region.h <= Math.min(...result.hosts.map(host => host.box.y)) + 1e-6, adjustment);
    }
});

test("folded tuplets clear nested brackets and enclosed frames", () => {
    for (const content of [
        "@tuplet({@tuplet({2/3/4/},2) 5},3)",
        "@tuplet(@box({2 3 4},padding=12px),2)",
    ]) {
        const result = layoutOf(`@grace(1,${content})`);
        const attachments = result.attachments.filter(item =>
            item.layer === "background" || attachmentCommands(item).some(command => command.kind === "text"));
        const [inner, outer] = attachments.map(item => item.regions[0]);
        assert(attachments.length === 2, "expected the inner frame or bracket and the outer tuplet bracket");
        assert(outer.y + outer.h <= inner.y,
            "folded tuplets must clear previously placed attachments inside their scope");
    }
});

test("separate compressed grace groups do not stack their tuplet brackets", () => {
    const source = "@grace(1,@tuplet({2 3 4},2))";
    const single = layoutOf(source);
    const repeated = layoutOf(Array(40).fill(source).join(" "));
    assertNear(repeated.bounds.h, single.bounds.h);
});

test("括线端钩的半个线宽也落在端点的占用之内：定宽框照样包住它", () => {
    const layout = layoutOf("0 @box(@tuplet({1 2},3),width=50px,stroke=0px) 3");
    const frame = firstRegion(layout, "box");
    const bracket = firstRegion(layout, "tuplet");
    assert(frame.x <= bracket.x + 1e-6 && bracket.x + bracket.w <= frame.x + frame.w + 1e-6, `${frame.x} ${frame.w} ${bracket.x} ${bracket.w}`);
});
