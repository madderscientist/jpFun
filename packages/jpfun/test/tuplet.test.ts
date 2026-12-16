import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";

import type { TemporalNodeBase } from "../src/functions/temporal.js";
import {
    assert,
    attachmentCommands,
    expectCompileError,
    layoutContext,
    layoutOf,
    lower,
    nearly,
} from "./helpers.js";

/** 显示单位数 5 的 tuplet 括线 */
function bracketOf(result: ReturnType<typeof layoutOf>) {
    return result.attachments.find(item =>
        attachmentCommands(item).some(command => command.kind === "text" && command.text === "5"));
}

test("tuplet 从内容推导单位数并精确缩放时间", () => {
    const result = lower(`@tuplet({1/23},4) 4`);
    const events = result.columns.map(column => column[0]);
    deepStrictEqual(events.map(event => [event.t.toString(), event.T.toString()]),
        [["0", "2/5"], ["2/5", "4/5"], ["6/5", "4/5"], ["2", "1"]]);
    assert(result.duration.equals(3), "the following event must start at the rewritten cursor");
    const metered = lower(`@meter(2,4) @tuplet({1/23},4) |`);
    assert(!metered.diagnostics.some(diagnostic => diagnostic.code === "W_METER_MISMATCH"),
        "meter must validate the tuplet's rewritten 2 QN duration");
});

test("tuplet 支持等长、扩张与嵌套比例", () => {
    const triplet = lower(`@tuplet({1/2/3/},2)`);
    assert(triplet.columns.every(column => column[0].T.equals(1, 3)),
        "three eighth notes in two units must each last 1/3 QN");
    assert(triplet.attachments.length === 2,
        "three divided tuplet members must create one automatic beam plus one tuplet bracket");

    const duplet = lower(`@tuplet({12},3)`);
    assert(duplet.duration.equals(3) && duplet.columns[1][0].t.equals(3, 2),
        "two quarter notes in three units must expand to 3/2 QN each");

    const nested = lower(`@tuplet({@tuplet({1/2/3/},2) 4},3)`);
    assert(nested.duration.equals(1), "nested tuplets must compose from inner to outer using exact fractions");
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

    const grace = lower(`@tuplet({2>1 3},3)`).columns[0][0] as TemporalNodeBase & {
        host: TemporalNodeBase;
        graces: readonly TemporalNodeBase[];
    };
    assert(grace.T.equals(3, 2) && grace.host.T.equals(3, 2),
        "the grace host must receive the rewritten composite duration");
    assert(grace.graces[0].T.equals(1, 2), "grace members must preserve their written duration");
});

test("tuplet 在整组上方绘制居中的单位数与括线", () => {
    const result = layoutOf(`@tuplet({1/23},4)`);
    const attachment = bracketOf(result);
    assert(attachment, "tuplet must create an attachment that displays the inferred actual count");

    const commands = attachmentCommands(attachment);
    const number = commands.find(command => command.kind === "text" && command.text === "5");
    const lines = commands.filter(command => command.kind === "line");
    const members = result.hosts;
    const memberLeft = members[0].box.x + (members[0].ports["body.left"]?.x ?? 0);
    const memberRight = members.at(-1)!.box.x
        + (members.at(-1)!.ports["body.right"]?.x ?? members.at(-1)!.box.w);
    assert(number?.kind === "text", "tuplet must draw its actual count as text");
    assert(lines.length === 4, "tuplet must draw two horizontal segments and two end hooks");
    assert(nearly(number.x, (memberLeft + memberRight) / 2),
        "the tuplet number must be centered over the member span");
    assert(attachment.regions[0].y < Math.min(...members.map(member => member.box.y)),
        "the tuplet bracket must reserve space above its members");
});

test("短跨度的单位数比括线宽时，区域与包住它的框都盖住整个数字", () => {
    for (const source of ["@box(@tuplet({1 2//////////},2),padding=0px)", "@box(@tuplet({1 @adjust(2,dx=-28px)},1),padding=0px)"]) {
        const result = layoutOf(source);
        const tuplet = result.attachments.find(item => attachmentCommands(item).some(command => command.kind === "text"))!;
        const number = attachmentCommands(tuplet).find(command => command.kind === "text")!;
        assert(number.kind === "text", source);
        const { w } = layoutContext.textMeasurer.measureText(number.text, number.style);
        const [region] = tuplet.regions;
        const [frame] = result.attachments.find(item => item.kind === "box")!.regions;
        for (const { x, w: width } of [region, frame]) {
            assert(x <= number.x - w / 2 + 1e-6 && x + width >= number.x + w / 2 - 1e-6, `${source}: ${x} ${width}`);
        }
    }
});

test("单位数比括线宽时撑开端点的距离：数字不越出括线，包住它的框不划过邻音", () => {
    const result = layoutOf("0/// @box(@tuplet({1 2//////////},2),padding=8px) 3///");
    const [frame] = result.attachments.find(item => item.kind === "box")!.regions;
    const [before, , , after] = result.hosts.map(host => host.box);
    assert(frame.x >= before.x + before.w && frame.x + frame.w <= after.x, `${before.x + before.w} ${frame.x} ${frame.x + frame.w} ${after.x}`);
});

test("单位数撑开的距离按各段自然间距分摊：多音的连音组等时值等距，自然跨度够宽时不撑开", () => {
    const gaps = (source: string) => {
        const anchors = layoutOf(source).hosts.filter(host => host.node.kind === "note").map(host => host.box.x + host.box.anchor);
        return anchors.slice(1).map((x, i) => x - anchors[i]);
    };
    for (const source of ["@tuplet({1 2 3 4////////////////},2)", "@tuplet({1 2 3 4 5//////////},2)"]) {
        const spacing = gaps(source);
        assert(spacing.every(gap => nearly(gap, spacing[0])), `${source}: ${spacing}`);
    }
    deepStrictEqual(gaps("@tuplet({1 2 3 4 5//////////},2)"), gaps("@tuplet({1 2 3 4 5//////////},4)"));
});

test("tuplet 括线只避让自己盖住的列，区间外的高对象顶不起它", () => {
    // 括线到首个成员的相对距离才是不变量：行内的高对象会把整轨的视觉轴一起压低
    const bracketGap = (source: string) => {
        const result = layoutOf(source);
        const region = bracketOf(result)!.regions[0];
        return result.hosts[0].box.y - (region.y + region.h);
    };
    assert(nearly(bracketGap(`@tuplet({1/23},4) 3`), bracketGap(`@tuplet({1/23},4) 3^4^5`)),
        "content outside the tuplet range must not push the bracket away from its members");
});

test("嵌套 tuplet 的外层括线排在内层括线之外", () => {
    const result = layoutOf(`@tuplet({@tuplet({1/2/3/},2) 4},3)`);
    const brackets = result.attachments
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
        const bracket = bracketOf(result)!.regions[0];
        assert(bracket.y + bracket.h <= Math.min(...result.hosts.map(host => host.box.y)) + 1e-6,
            `the bracket must stay above adjusted hosts: ${adjustment}`);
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
    assert(nearly(single.bounds.h, repeated.bounds.h),
        "independent local sequences must retain the same height under horizontal compression");
});

test("括线端钩的半个线宽也落在端点的占用之内：定宽框照样包住它", () => {
    const layout = layoutOf("0 @box(@tuplet({1 2},3),width=50px,stroke=0px) 3");
    const [frame] = layout.attachments.find(item => item.kind === "box")!.regions;
    const [bracket] = layout.attachments.find(item => item.kind === "tuplet")!.regions;
    assert(frame.x <= bracket.x + 1e-6 && bracket.x + bracket.w <= frame.x + frame.w + 1e-6, `${frame.x} ${frame.w} ${bracket.x} ${bracket.w}`);
});