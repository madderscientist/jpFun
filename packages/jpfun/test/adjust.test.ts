import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { adjustLayout, getLayoutBounds } from "../src/layout/host.js";
import { isLayoutAttachment, type Rect } from "../src/layout/types.js";
import {
    anchorX, assert, assertNear, attachmentCommands, axisY, commandsOfKind, contains, countMeasurements, expectLayoutError,
    firstRegion, layoutContext, layoutOf, lower, nearly, recordCommands, regionsOf,
} from "./helpers.js";

function expectShift(from: Pick<Rect, "x" | "y">, to: typeof from, dx: number, dy: number, message?: string) {
    assertNear(to.x, from.x + dx, message);
    assertNear(to.y, from.y + dy, message);
}

function textPositions(source: string) {
    const commands = commandsOfKind(source, "text");
    return (text: string) => {
        const command = commands.find(item => item.text.includes(text));
        assert(command, `${source} 必须画出 ${text}`);
        return command;
    };
}

function attachment(source: string | DocumentLayoutResult, layer: "background" | "foreground") {
    const item = layoutOf(source).attachments.find(item => item.layer === layer);
    assert(item, `缺少 ${layer} 附件`);
    return item;
}

const frameOf = (source: string | DocumentLayoutResult) => attachment(source, "background").regions[0];
const tieOf = (source: string | DocumentLayoutResult) => attachment(source, "foreground").regions[0];

function tieStart(layout: DocumentLayoutResult) {
    const path = attachmentCommands(attachment(layout, "foreground")).find(item => item.kind === "path");
    assert(path, "连音线必须画成路径");
    const [move] = path.commands;
    assert(move.op === "M", "连音线路径必须从起点开始");
    return move;
}

const boxesOf = (source: string) => layoutOf(source).hosts.map(host => host.box);

test("dx/dy 在排版之后平移，邻居完全不动", () => {
    const [first, second] = boxesOf("1 2");
    const [moved, neighbor] = boxesOf("@adjust({1}, dx=3px, dy=-4px) 2");
    expectShift(first, moved, 3, -4);
    deepStrictEqual(neighbor, second);
});

test("四边增减在排版之前生效，邻居会让开", () => {
    const [first, second] = boxesOf("1 2");
    const [wider, neighbor] = boxesOf("@adjust({1}, dl=4px, dr=10px) 2");
    assertNear(wider.x, first.x + 4, "dl 只把目标自己推向右边");
    assertNear(neighbor.x, second.x + 14, "左右增量一起把右邻推开");
    assertNear(boxesOf("@adjust({1}, dt=10px) 2")[1].y, second.y + 10, "dt 把整行从页顶推开");
    assertNear(boxesOf("@adjust({1}, db=10px) @br() 2")[1].y, boxesOf("1 @br() 2")[1].y + 10, "db 把下一行推开");
});

test("括住多个对象时逐个施加同一增量", () => {
    const base = boxesOf("1 2 3");
    const moved = boxesOf("@adjust({1 2 3}, dy=-4px)");
    strictEqual(moved.length, 3);
    moved.forEach((box, i) => expectShift(base[i], box, 0, -4, `对象 ${i}`));
});

test("嵌套 adjust 的位置与尺寸增量逐层叠加", () => {
    const [from, neighbor] = layoutOf("1 2").hosts;
    const [to, after] = layoutOf("@adjust(@adjust(1, dx=2px, dy=-3px, dl=1px, dr=3px, dt=2px, db=5px), dx=7px, dy=-11px, dl=2px, dr=4px, dt=1px, db=8px) 2").hosts;
    const [size, resized] = [getLayoutBounds(from), getLayoutBounds(to)];
    // 墨迹随累计的 dl/dt 右移、下移
    expectShift(from.box, to.box, 9 + 3, -14 + 3);
    assertNear(resized.w - size.w, 10);
    assertNear(resized.h - size.h, 16);
    assertNear(after.box.x, neighbor.box.x + 10, "右邻只受累计的左右增量影响");
});

test("尺寸增减不改墨迹", () => {
    const offsets = (source: string) => {
        const result = layoutOf(source);
        const commands = recordCommands(result);
        const digit = commands.find(command => command.kind === "text");
        const dot = commands.find(command => command.kind === "circle");
        assert(digit && dot, "必须画出数字与附点");
        return [dot.cx - digit.x, tieStart(result).x - digit.x];
    };
    const [base, wider] = [offsets(`1.@a 2@b @tie(a,b)`), offsets(`@adjust(1.@a, dl=10px, dr=10px) 2@b @tie(a,b)`)];
    assert(base.every((offset, i) => nearly(offset, wider[i])), "附点与连音线必须随数字平移");

    const barHeight = (source: string) => commandsOfKind(source, "rect")[0].h;
    assertNear(barHeight(`1 @adjust(|, dt=10px, db=10px) 2`), barHeight(`1 | 2`), "增高不能拉长小节线");
});

test("框按增减后的尺寸包住目标，与嵌套顺序无关", () => {
    const base = frameOf("@box(1, stroke=0px)");
    const delta = "dl=4px, dr=6px, dt=2px, db=4px";
    for (const source of [`@box(@adjust(1, ${delta}), stroke=0px)`, `@adjust(@box(1, stroke=0px), ${delta})`]) {
        const frame = frameOf(source);
        assert(nearly(frame.w, base.w + 10) && nearly(frame.h, base.h + 6), `框必须包含四边增量：${source}`);
    }
    // 微调不画图，框仍为和弦成员预留上下留白，留白随增量外移
    const height = (member: string) => boxesOf(`1 ^ @box(${member}, padding=10px)`)[0].h;
    const reserved = height("3");
    assertNear(height("@adjust(3, dr=1px)"), reserved, "框内的微调不能取消框的预留");
    assertNear(height("@adjust(3, dt=4px)"), reserved + 4, "增量不能吞掉框的预留");
});

test("折叠成员也能微调：@up 的上方标记与倚音", () => {
    // 和弦成员不进入全局 columns，只能从绘制结果观察
    const base = textPositions("1 ^ @tempo(94)");
    const moved = textPositions("1 ^ @adjust(@tempo(94), dy=-4px)");
    const cancelled = textPositions("1 ^ @adjust(@adjust(@tempo(94), dy=-4px), dy=4px)");
    assertNear(moved("94").y, base("94").y - 4);
    assertNear(moved("1").y, base("1").y);
    assertNear(cancelled("94").y, base("94").y, "反向 dy 必须互相抵消");

    const grace = textPositions("2>1");
    const shifted = textPositions("@adjust(2, dy=-3px)>1");
    assertNear(shifted("2").y, grace("2").y - 3);
    assertNear(shifted("1").y, grace("1").y);
});

test("adjust 外包 fold 时成员跟随当前 anchor", () => {
    for (const source of ["@adjust(|, dl=20px)", '@adjust(|^"s", dl=20px)']) {
        const layout = layoutOf(source);
        const [line] = commandsOfKind(layout, "rect");
        assertNear(line.x + line.w / 2, anchorX(layout.hosts[0]), source);
    }
});

test("连音线跟着被微调的端点走", () => {
    const base = layoutOf(`1@x 2@y @tie(x,y)`);
    const moved = layoutOf(`@adjust({1@x}, dy=-4px) 2@y @tie(x,y)`);

    // 连音线抬高后会申报更多上方占用，整行因此下移，所以只有相对关系是不变量
    const gap = ({ hosts: [first, second] }: DocumentLayoutResult) => first.box.y - second.box.y;
    const offset = (layout: DocumentLayoutResult) => tieStart(layout).y - layout.hosts[0].box.y;
    assertNear(gap(moved), gap(base) - 4, "被微调的音符必须比邻居高 4px");
    assertNear(offset(moved), offset(base), "弧线起点必须黏在被微调的音符上");
});

test("作用域里没有对象时，平移的是关系对象本身", () => {
    const base = layoutOf(`1@x 2@y @tie(x,y)`);
    const moved = layoutOf(`1@x 2@y @adjust(@tie(x,y), dy=-6px)`);
    assertNear(tieOf(moved).y - moved.hosts[0].box.y, tieOf(base).y - base.hosts[0].box.y - 6);

    // 作用域里有可见对象时只平移它们，关系对象不因书写顺序而自身平移
    for (const source of [`1@x 2@y @adjust({@tie(x,y) 3}, dx=10px)`, `1@x 2@y @adjust({3 @tie(x,y)}, dx=10px)`]) {
        assertNear(tieOf(source).x, tieOf(base).x, source);
    }
});

test("撑开占用与重复调用 layoutDocument 时平移只施加一次", () => {
    // 高连音线会撑开轨道占用，行随之重排
    const base = layoutOf(`1@a 2@b @tie(a,b,height=60px)`);
    const movedLowering = lower(`@adjust({1@a}, dx=5px, dy=-4px) 2@b @tie(a,b,height=60px)`);
    const calls = countMeasurements(movedLowering);
    const moved = layoutDocument(movedLowering, layoutContext);
    // 定尺寸测一次，平移后测一次绘制几何
    strictEqual(calls(), 2);
    const movedAgain = layoutDocument(movedLowering, layoutContext);
    assertNear(moved.hosts[0].box.x, base.hosts[0].box.x + 5, "两轮放置也只能平移一次");
    deepStrictEqual(movedAgain.hosts[0].box, moved.hosts[0].box);

    // 新放置的布局坐标恰好等于上一轮平移后的坐标（含单轴偏移）时，不能吞掉偏移
    const [first, second] = boxesOf("@box({@adjust(1, dy=10px) 2}, padding=10px, stroke=0px)");
    assertNear(first.y - second.y, 10, "重排纵向增量与单轴 dy 相等时仍须施加 dy");
    const graceBase = textPositions("@page(left=20px) 2>1");
    const collidedX = textPositions("@page(left=20px) @adjust(2, dx=20px)>1");
    assertNear(collidedX("2").x - graceBase("2").x, 20, "全局与子域的 x 重合时仍须施加 dx");

    const enclosed = layoutOf(`@adjust({1@a 2@b @tie(a,b,height=60px)}, dx=5px)`);
    assertNear(tieStart(enclosed).x, anchorX(enclosed.hosts[0]), "内部关系对象在第二轮也只读取一次偏移后的端点");
});

test("外层依赖子域里平移过的关系对象时，平移仍不参与占用", () => {
    // tie 的端点都在倚音里，由倚音子域认领；外层 box 通过它读取边界
    for (const source of [
        `@box({{2@a 3@b}>1 @adjust(@tie(a,b), dy=-20px) 5}, padding=0px, stroke=1px) @br() 6`,
        `@grace(1, {@box({{2@a 3@b}>4 @adjust(@tie(a,b), dy=-20px) 5}, padding=0px, stroke=1px)}) @br() 6`,
    ]) {
        const base = boxesOf(source.replace("dy=-20px", "dy=0px"));
        boxesOf(source).forEach((box, i) => assertNear(box.y, base[i].y, source));
    }
});

test("引擎统一施加 adjustLayout 声明的平移，声明方无需自行平移", () => {
    const source = `1@a 2@b @tie(a,b)`;
    const base = layoutOf(source);

    const hostLowered = lower(source);
    adjustLayout(hostLowered.columns.flat().find(node => node.visual)!, { x: 3, y: -4 });
    const host = layoutDocument(hostLowered, layoutContext);
    expectShift(base.hosts[0].box, host.hosts[0].box, 3, -4);
    deepStrictEqual(host.hosts[1].box, base.hosts[1].box);

    const tieLowered = lower(source);
    adjustLayout(tieLowered.attachments.find(isLayoutAttachment)!, { x: 2, y: -6 });
    expectShift(tieOf(base), tieOf(layoutDocument(tieLowered, layoutContext)), 2, -6);
});

test("外包复合函数时保留对象身份与既有布局机制", () => {
    const fixed = frameOf("@adjust(@box({1 2 3}, padding=0px, stroke=0px, width=120px), dx=5px) 4");
    assertNear(fixed.w, 120, "adjust 外包定宽 box 时不能让其横向约束失效");

    const head = "@head(left={@text(L)}, center={@text(C)}, right={@text(R)})";
    const before = textPositions(`${head} @br() 1`);
    const after = textPositions(`@adjust(${head}, dx=5px, dy=-2px) @br() 1`);
    for (const text of ["L", "C", "R"]) expectShift(before(text), after(text), 5, -2, text);

    const tied = layoutOf(`@adjust(@box({1@a 2@b @tie(a,b)}, padding=0px, stroke=1px), dy=-2px)`);
    assert(contains(frameOf(tied), tieOf(tied)), "box 必须仍能读取内部关系对象的边界");
});

test("负增量缩小尺寸，最多缩到锚点与视觉轴；嵌套先累加再截断", () => {
    const [first, second] = boxesOf("1 2");
    // 右邻最多靠拢目标的整个宽度
    const [collapsed, after] = layoutOf(`@adjust(1, dl=-100px, dr=-100px, dt=-100px, db=-100px) 2`).hosts;
    const { x, y, w: width, h } = getLayoutBounds(collapsed);
    assertNear(after.box.x, second.x - first.w);
    assert(nearly(width, 0) && nearly(h, 0), "尺寸增量不能产生负宽高");
    assert(nearly(x, anchorX(collapsed)) && nearly(y, axisY(collapsed)), "收缩到锚点与视觉轴");

    const restored = boxesOf("@adjust(@adjust(1, dr=-100px), dr=100px) 2");
    assertNear(restored[1].x, second.x, "相反的嵌套增量必须互相抵消，与施加顺序无关");
});

test("没有作用对象时报警告，且不绕过 attachment 自身的语义校验", () => {
    const result = lower(`@adjust(@set(div.autobeam=false), dy=-4px)`);
    assert(result.diagnostics.some(item => item.code === "W_ADJUST_NO_TARGET"), "落空的微调必须给出警告");
    expectLayoutError(`@adjust(@tuplet({1 2 @br() 3}, 2))`, "E_TUPLET_CROSS_LINE");
});

test("尺寸增减先于画图附件的留白，与嵌套顺序无关", () => {
    expectLayoutError("@adjust(@box(1,width=20px),dl=40px) 2", "E_BOX_WIDTH_TOO_SMALL");
    const outer = layoutOf("@adjust(@box(1,width=50px),dl=10px) 2").hosts;
    const inner = layoutOf("@box(@adjust(1,dl=10px),width=50px) 2").hosts;
    assertNear(outer[1].box.x, inner[1].box.x, "定宽框按增减后的内容校验与居中");
    // 内缩后的滑音仍按最终尺寸让开前一个音
    const lowered = lower("1 {2 @adjust(@slide(3),dl=-10px)}>4");
    const layout = layoutDocument(lowered, layoutContext);
    const slide = firstRegion(layout, "slide");
    for (const node of [...lowered.astToTemporal.values()].flat()) {
        const box = node.kind === "note" ? layout.hostOf(node)?.box : undefined;
        assert(!box || box.x + box.w <= slide.x + 1e-6 || box.x >= slide.x + slide.w - 1e-6, "滑音不能与音符重叠");
    }
});

test("附件跟着被平移的读取对象走，且只平移一次", () => {
    const lyrics = '@voice({1}, , "啊")';
    const moved = firstRegion('@voice({@adjust(1, dx=300px)}, , "啊")', "lyrics");
    expectShift(firstRegion(lyrics, "lyrics"), moved, 300, 0);
    for (const [source, kind] of [["{1@a 2@b @volta(a,b,1)}", "volta"], [lyrics, "lyrics"], ["{1@a 2@b @dyn(a,b,24)}", "dyn"]]) {
        const base = firstRegion(source, kind);
        assertNear(firstRegion(`@adjust(${source}, dx=5px)`, kind).x - base.x, 5, kind);
        assertNear(firstRegion(`@adjust(${source}, dy=7px)`, kind).y - base.y, 7, kind);
    }
});

test("平移逐轴取锚点的公共来源：钉在行尾或小节线的一端不动，外层平移不被内层微调吞掉，同一来源只施加一次", () => {
    for (const relation of ["@tie(a, b)", "@dyn(a, b, 24)", "@ottava(a, b, 1)", "@volta(a, b, 1)", "@gliss(a, b)"]) {
        const kind = relation.slice(1, relation.indexOf("("));
        const lineRight = (start: string) => Math.max(...regionsOf(`${start} 2 3 4\n\n5 6 7 1@b\n${relation}`, kind)
            .filter(region => region.line === 0).map(region => region.x + region.w));
        assertNear(lineRight("@adjust(1@a, dx=60px)"), lineRight("1@a"), kind);
    }
    const volta = (source: string) => regionsOf(source, "volta").map(({ x, w }) => [x, w]);
    deepStrictEqual(volta(`| @adjust({1@a 2@b}, dx=60px) | @volta(a, b, 1)`), volta(`| {1@a 2@b} | @volta(a, b, 1)`));

    for (const [kind, source] of [
        ["lyrics", `@voice({@adjust(1,dx=2px) 2}, , "A B")`],
        ["dyn", `{ @adjust(1@a,dx=2px) 2@b @dyn(a,b,24) }`],
        ["tuplet", `@tuplet({@adjust(1,dx=2px) 2 3},2)`],
    ]) {
        assertNear(firstRegion(`@adjust(${source},dy=20px)`, kind).y, firstRegion(source, kind).y + 20, kind);
    }

    for (const [kind, source] of [["beam", "@grace(1,{2/ 3/})"], ["tie", "{@grace(1,{2@a 3@b}) @tie(a,b)}"]]) {
        const before = regionsOf(source, kind);
        const after = regionsOf(`@adjust(${source},dx=20px,dy=11px)`, kind);
        strictEqual(after.length, before.length, source);
        before.forEach((region, i) => expectShift(region, after[i], 20, 11, source));
    }
    // 尾端在作用域里，整条关系不再自己平移：首段不动
    const at = (source: string) => regionsOf(source, "tie").map(({ x, y }) => [x, y]);
    deepStrictEqual(at("1@a @br() @adjust({2@b @tie(a,b)},dx=5px,dy=5px)"), at("1@a @br() @adjust(2@b,dx=5px,dy=5px) @tie(a,b)"));
    // 跨行滑音两段共用的切点按布局位置算一次：起点横移时首段止于行尾的一端高度不变
    const gliss = (start: string) => regionsOf(`${start} 2 3 @br() 4 5@b @gliss(a,b)`, "gliss");
    const plain = gliss("1@a");
    const moved = gliss("@adjust(1@a,dx=30px)");
    strictEqual(moved.length, plain.length);
    assert(moved.every(({ y, h }, i) => nearly(y, plain[i].y) && nearly(h, plain[i].h)), "切点不随端点横移");
});

const dynY = (source: string) => firstRegion(source, "dyn").y;

test("附件跟随它读到的全部内容一起平移，不可见的成员不算锚点，平移量的微小差异不让位置跳变", () => {
    for (const content of ["{2 3 4}", "{@program(1) 2 3 4}"]) {
        const source = `@tuplet(${content},2)`;
        assertNear(firstRegion(`@adjust(${source},dy=20px)`, "tuplet").y, firstRegion(source, "tuplet").y + 20, content);
    }

    const tremolo = (last: string) => firstRegion(`@tremolo({@up(1,@adjust(3,dy=-20px)) ${last}})`, "tremolo").y;
    assertNear(tremolo("@adjust(4,dx=0.01px)"), tremolo("4"), "端点的微小横移不改变斜杠的纵向位置");
    const volta = (dx: string) => firstRegion(`@adjust(1@a,dx=7px) @adjust(2@b,dx=${dx}) | @volta(a,b,1)`, "volta").w;
    assert(Math.abs(volta("7.01px") - volta("7px")) < 0.1, "两端平移量相差极小时房子宽度连续变化");

    const plain = dynY(`{1@a 2@b @dyn(a,b,24)}`);
    assert(Math.abs(dynY(`@adjust({@adjust({1@a},dy=0.01px) 2@b @dyn(a,b,24)},dy=20px)`) - plain - 20) < 0.1, "内层同轴微调不吞掉外层平移");
    const apart = (dy: string) => dynY(`@adjust({1@a},dy=20px) @adjust({2@b},dy=${dy}) @dyn(a,b,24)`);
    assert(Math.abs(apart("20.01px") - apart("20px")) < 0.1, "两个独立来源的平移量相差极小时位置不跳变");
});

test("读到别的附件时在最终坐标里重测：随它的锚移动，也随它相对读者自己声明的平移", () => {
    const base = layoutOf("1@a 2@b @box(@tie(a,b))");
    const moved = layoutOf("@adjust({1@a 2@b},dx=20px) @box(@tie(a,b))");
    for (const region of [tieOf, frameOf]) assertNear(region(moved).x - region(base).x, 20);
    for (const source of [
        "@box({1@a 2@b @adjust(@tie(a,b),dy=-20px)})",
        "1@a 2@b @box(@adjust(@tie(a,b),dy=-20px))",
        "1@a 2@b @adjust(@box(@adjust(@tie(a,b),dy=-10px)),dy=-20px)",
    ]) {
        const layout = layoutOf(source);
        const tie = tieOf(layout);
        const frame = frameOf(layout);
        assert(frame.y <= tie.y && tie.y + tie.h <= frame.y + frame.h, `框包住自己平移过的连音线: ${source}`);
    }
    const chained = (last: string) => {
        const layout = layoutOf(`@page(barNumbering="1") 1 | @br()\n@stack({1@a 2@b},@box({3 @adjust(@tie(a,b),dy=-40px)})) ${last}`);
        const number = layout.attachments.find(item => item.kind === "bar-number" && item.regions[0].line === 1)!.regions[0];
        return [number.y + number.h, frameOf(layout).y];
    };
    const [[bottom, top], [nudged]] = [chained("4"), chained("@adjust(4,dx=0.001px)")];
    assert(bottom <= top + 1e-6 && Math.abs(nudged - bottom) < 0.1, `读框的小节号随框重测，不因无关的极小横移跳变: ${bottom} ${nudged} ${top}`);
    const frame = (dx: string) => frameOf(`@box({@adjust(1@a,dx=${dx}) 2@b @adjust(@tie(a,b),dy=-6px)})`);
    assert(Math.abs(frame("0.001px").h - frame("0px").h) < 0.1, "端点的极小横移不让框读到的连音线跳变");
    const tuplet = (dx: string) => firstRegion(`@tuplet({@adjust(1,dx=${dx}) 2@a 3@b @adjust(@tie(a,b),dy=-20px)},2)`, "tuplet").y;
    assert(Math.abs(tuplet("0.001px") - tuplet("0px")) < 0.1, "括线不因极小横移跳变");
});

test("平移看锚的位移而不是写法：同样的位移结果相同，整组横移不让高度变化", () => {
    assertNear(dynY("@adjust(1@a,dy=20px) @adjust(2@b,dy=20px) @dyn(a,b,24)"), dynY("@adjust({1@a 2@b},dy=20px) @dyn(a,b,24)"));

    for (const [source, suffix, kind, line] of [
        ["{1@a 2@b @volta(a,b,1)}", "3'''' 4'''", "volta", 0],
        ['@voice({1 @br() 2}, , "la la")', "3,,,,", "lyrics", 1],
    ] as const) {
        const y = (body: string) => regionsOf(`${body} ${suffix}`, kind).find(region => region.line === line)!.y;
        for (const dx of [24, 200]) assertNear(y(`@adjust(${source},dx=${dx}px)`), y(source), `${kind} dx=${dx}`);
    }
});
