import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { adjustLayout, getLayoutBounds } from "../src/layout/host.js";
import { isLayoutAttachment, type AttachmentGeometry, type LayoutAttachment, type PlacedAttachment, type Rect } from "../src/layout/types.js";
import { compileScore } from "../src/pipeline.js";
import { assert, attachmentCommands, commandsOfKind, expectLayoutError, layoutContext, layoutOf, lower, nearly, recordCommands } from "./helpers.js";

test("dx/dy 在排版之后平移，邻居完全不动", () => {
    const base = layoutOf(`1 2`);
    const moved = layoutOf(`@adjust({1}, dx=3px, dy=-4px) 2`);
    assert(nearly(moved.hosts[0].box.x, base.hosts[0].box.x + 3)
        && nearly(moved.hosts[0].box.y, base.hosts[0].box.y - 4), "dx/dy 必须精确平移目标");
    deepStrictEqual(moved.hosts[1].box, base.hosts[1].box);
});

test("四边增减在排版之前生效，邻居会让开", () => {
    const base = layoutOf(`1 2`);
    const wider = layoutOf(`@adjust({1}, dl=4px, dr=10px) 2`);
    assert(nearly(wider.hosts[0].box.x, base.hosts[0].box.x + 4), "dl 只把目标自己推向右边");
    assert(nearly(wider.hosts[1].box.x, base.hosts[1].box.x + 14), "左右增量一起把右邻推开");

    const raised = layoutOf(`@adjust({1}, dt=10px) 2`);
    assert(nearly(raised.hosts[1].box.y, base.hosts[1].box.y + 10), "dt 必须把整行从页顶推开同样的距离");
    const twoLines = layoutOf(`1 @br() 2`);
    const taller = layoutOf(`@adjust({1}, db=10px) @br() 2`);
    assert(nearly(taller.hosts[1].box.y, twoLines.hosts[1].box.y + 10), "db 必须把下一行推开同样的距离");
});

test("括住多个对象时逐个施加同一增量", () => {
    const base = layoutOf(`1 2 3`);
    const moved = layoutOf(`@adjust({1 2 3}, dy=-4px)`);
    strictEqual(moved.hosts.length, 3);
    assert(moved.hosts.every((object, i) => nearly(object.box.y, base.hosts[i].box.y - 4)
        && nearly(object.box.x, base.hosts[i].box.x)), "每个对象都必须一起纵向平移");
});

test("嵌套 adjust 的位置与尺寸增量逐层叠加", () => {
    const base = layoutOf(`1 2`);
    const nested = layoutOf(`@adjust(@adjust(1, dx=2px, dy=-3px, dl=1px, dr=3px, dt=2px, db=5px), dx=7px, dy=-11px, dl=2px, dr=4px, dt=1px, db=8px) 2`);
    const [from, to] = [base.hosts[0], nested.hosts[0]];
    const [size, resized] = [getLayoutBounds(from), getLayoutBounds(to)];
    // 墨迹随累计的 dl/dt 右移、下移
    assert(nearly(to.box.x - from.box.x, 9 + 3) && nearly(to.box.y - from.box.y, -14 + 3)
        && nearly(resized.w - size.w, 10) && nearly(resized.h - size.h, 16), "嵌套的位置与尺寸增量必须叠加");
    assert(nearly(nested.hosts[1].box.x, base.hosts[1].box.x + 10), "右邻只受累计的左右增量影响");
});

test("尺寸增减不改墨迹", () => {
    const offsets = (source: string) => {
        const result = layoutOf(source);
        const commands = recordCommands(result);
        const digit = commands.find(command => command.kind === "text")!;
        const dot = commands.find(command => command.kind === "circle")!;
        assert(digit.kind === "text" && dot.kind === "circle", "必须画出数字与附点");
        return [dot.cx - digit.x, tieStart(result).x - digit.x];
    };
    const [base, wider] = [offsets(`1.@a 2@b @tie(a,b)`), offsets(`@adjust(1.@a, dl=10px, dr=10px) 2@b @tie(a,b)`)];
    assert(base.every((offset, i) => nearly(offset, wider[i])), "附点与连音线必须随数字平移");

    const barHeight = (source: string) => commandsOfKind(source, "rect")[0].h;
    assert(nearly(barHeight(`1 @adjust(|, dt=10px, db=10px) 2`), barHeight(`1 | 2`)), "增高不能拉长小节线");
});

test("框按增减后的尺寸包住目标，与嵌套顺序无关", () => {
    const base = frameOf(layoutOf(`@box(1, stroke=0px)`));
    const delta = "dl=4px, dr=6px, dt=2px, db=4px";
    for (const source of [`@box(@adjust(1, ${delta}), stroke=0px)`, `@adjust(@box(1, stroke=0px), ${delta})`]) {
        const frame = frameOf(layoutOf(source));
        assert(nearly(frame.w, base.w + 10) && nearly(frame.h, base.h + 6), `框必须包含四边增量：${source}`);
    }
    // 微调不画图，框仍为和弦成员预留上下留白，留白随增量外移
    const height = (source: string) => layoutOf(source).hosts[0].box.h;
    const reserved = height(`1 ^ @box(3, padding=10px)`);
    assert(nearly(height(`1 ^ @box(@adjust(3, dr=1px), padding=10px)`), reserved), "框内的微调不能取消框的预留");
    assert(nearly(height(`1 ^ @box(@adjust(3, dt=4px), padding=10px)`), reserved + 4), "增量不能吞掉框的预留");
});

test("折叠成员也能微调：@up 的上方标记与倚音", () => {
    // 和弦成员不进入全局 columns，只能从绘制结果观察
    const chordBase = textCommands(`1 ^ @tempo(94)`);
    const chordMoved = textCommands(`1 ^ @adjust(@tempo(94), dy=-4px)`);
    const chordCancelled = textCommands(`1 ^ @adjust(@adjust(@tempo(94), dy=-4px), dy=4px)`);
    assert(nearly(findText(chordMoved, "94").y, findText(chordBase, "94").y - 4), "@up 的非首成员必须能被微调");
    assert(nearly(findText(chordMoved, "1").y, findText(chordBase, "1").y), "同一和弦的其他成员不受影响");
    assert(nearly(findText(chordCancelled, "94").y, findText(chordBase, "94").y), "折叠成员上的嵌套反向 dy 必须互相抵消");

    const graceBase = textCommands(`2>1`);
    const graceMoved = textCommands(`@adjust(2, dy=-3px)>1`);
    assert(nearly(findText(graceMoved, "2").y, findText(graceBase, "2").y - 3), "倚音成员必须能被微调");
    assert(nearly(findText(graceMoved, "1").y, findText(graceBase, "1").y), "宿主不受影响");
});

test("adjust 外包 fold 时成员跟随当前 anchor", () => {
    const barOffset = (source: string) => {
        const result = layoutOf(source);
        const line = recordCommands(result).find(command => command.kind === "rect")!;
        return line.x + line.w / 2 - result.hosts[0].box.x - result.hosts[0].box.anchor;
    };

    assert(nearly(barOffset(`@adjust(|, dl=20px)`), 0), "直接调整的小节线必须落在自己的 anchor 上");
    assert(nearly(barOffset(`@adjust(|^"s", dl=20px)`), 0), "fold 内的小节线必须落在复合体当前 anchor 上");
});

test("连音线跟着被微调的端点走", () => {
    const base = layoutOf(`1@x 2@y @tie(x,y)`);
    const moved = layoutOf(`@adjust({1@x}, dy=-4px) 2@y @tie(x,y)`);

    // 连音线抬高后会申报更多上方占用，整行因此下移，所以只有相对关系是不变量
    assert(nearly(moved.hosts[0].box.y - moved.hosts[1].box.y, base.hosts[0].box.y - base.hosts[1].box.y - 4),
        "被微调的音符必须比邻居高 4px");
    assert(nearly(tieStart(moved).y - moved.hosts[0].box.y, tieStart(base).y - base.hosts[0].box.y),
        "弧线起点必须黏在被微调的音符上");
});

test("作用域里没有对象时，平移的是关系对象本身", () => {
    const base = layoutOf(`1@x 2@y @tie(x,y)`);
    const moved = layoutOf(`1@x 2@y @adjust(@tie(x,y), dy=-6px)`);
    assert(nearly(tieOf(moved).regions[0].y - moved.hosts[0].box.y, tieOf(base).regions[0].y - base.hosts[0].box.y - 6),
        "整条连音线必须离主体更远 6px");

    // 框内的关系对象被替换成包装对象，外层 box 必须仍能取到它的边界
    const boxedBase = layoutOf(`@box({1@a 2@b @tie(a,b)}, padding=0px, stroke=1px)`);
    const boxed = layoutOf(`@box({1@a 2@b @adjust(@tie(a,b), dy=-6px)}, padding=0px, stroke=1px)`);
    assert(contains(frameOf(boxed), tieOf(boxed).regions[0]), "框必须包住微调之后的连音线");
    assert(nearly(frameOf(boxed).h, frameOf(boxedBase).h + 6), "框必须跟着微调后的连音线长高");

    // 作用域里的一切都平移：端点在作用域外的关系对象自身平移，与书写顺序无关
    for (const source of [`1@x 2@y @adjust({@tie(x,y) 3}, dx=10px)`, `1@x 2@y @adjust({3 @tie(x,y)}, dx=10px)`]) {
        assert(nearly(tieOf(layoutOf(source)).regions[0].x, tieOf(base).regions[0].x + 10), source);
    }
    // 同一作用域的平移只施加一次：框读到已带着外层平移的连音线，随它移动而不再自身平移；嵌套平移抵消时框随之归位
    const plain = frameOf(layoutOf(`1@a 2@b @box(@tie(a,b))`));
    const cancelled = frameOf(layoutOf(`1@a 2@b @adjust(@box(@adjust(@tie(a,b), dx=10px)), dx=-10px)`));
    assert(nearly(cancelled.x, plain.x) && nearly(cancelled.y, plain.y), "嵌套平移抵消时框应回到原位");
});

test("撑开占用与重复调用 layoutDocument 时平移只施加一次", () => {
    // 高连音线会撑开轨道占用，行随之重排
    const base = layoutOf(`1@a 2@b @tie(a,b,height=60px)`);
    const movedLowering = lower(`@adjust({1@a}, dx=5px, dy=-4px) 2@b @tie(a,b,height=60px)`);
    let calls = 0;
    for (const attachment of movedLowering.attachments) {
        const createGeometry = isLayoutAttachment(attachment) && attachment.createGeometry?.bind(attachment);
        if (createGeometry) attachment.createGeometry = context => (calls++, createGeometry(context));
    }
    const moved = layoutDocument(movedLowering, layoutContext);
    // 定尺寸测一次，平移后测一次绘制几何
    assert(calls === 2, `附件定尺寸与最终几何共测 2 次，实际 ${calls} 次`);
    const movedAgain = layoutDocument(movedLowering, layoutContext);
    assert(nearly(moved.hosts[0].box.x, base.hosts[0].box.x + 5), "两轮放置也只能平移一次");
    deepStrictEqual(movedAgain.hosts[0].box, moved.hosts[0].box);

    // 新放置的布局坐标恰好等于上一轮平移后的坐标（含单轴偏移）时，不能吞掉偏移
    const collidedY = layoutOf(`@box({@adjust(1, dy=10px) 2}, padding=10px, stroke=0px)`);
    assert(nearly(collidedY.hosts[0].box.y - collidedY.hosts[1].box.y, 10),
        "重排纵向增量与单轴 dy 相等时仍须施加 dy");
    const graceBase = textCommands(`@page(left=20px) 2>1`);
    const collidedX = textCommands(`@page(left=20px) @adjust(2, dx=20px)>1`);
    assert(nearly(findText(collidedX, "2").x - findText(graceBase, "2").x, 20),
        "全局放置 x 与子域内平移后的 x 相等时仍须施加 dx");

    const enclosed = layoutOf(`@adjust({1@a 2@b @tie(a,b,height=60px)}, dx=5px)`);
    const start = tieStart(enclosed);
    assert(nearly(start.x, enclosed.hosts[0].box.x + enclosed.hosts[0].box.anchor),
        "内部关系对象在第二轮也只能读取一次偏移后的端点");
});

test("外层依赖子域里平移过的关系对象时，平移仍不参与占用", () => {
    // tie 的端点都在倚音里，由倚音子域认领；外层 box 通过它读取边界
    for (const source of [
        `@box({{2@a 3@b}>1 @adjust(@tie(a,b), dy=-20px) 5}, padding=0px, stroke=1px) @br() 6`,
        `@grace(1, {@box({{2@a 3@b}>4 @adjust(@tie(a,b), dy=-20px) 5}, padding=0px, stroke=1px)}) @br() 6`,
    ]) {
        const moved = layoutOf(source);
        const base = layoutOf(source.replace("dy=-20px", "dy=0px"));
        assert(moved.hosts.every((object, index) => nearly(object.box.y, base.hosts[index].box.y)),
            `平移不能撑高外层占用：${source}`);
    }
});

test("引擎统一施加 adjustLayout 声明的平移，声明方无需自行平移", () => {
    const source = `1@a 2@b @tie(a,b)`;
    const base = layoutOf(source);

    const hostLowered = lower(source);
    adjustLayout(hostLowered.columns.flat().find(node => node.visual)!, { x: 3, y: -4 });
    const host = layoutDocument(hostLowered, layoutContext);
    assert(nearly(host.hosts[0].box.x, base.hosts[0].box.x + 3) && nearly(host.hosts[0].box.y, base.hosts[0].box.y - 4),
        "主体的平移必须在排版后叠加到 box");
    deepStrictEqual(host.hosts[1].box, base.hosts[1].box);

    const tieLowered = lower(source);
    adjustLayout(tieLowered.attachments.find(isLayoutAttachment)!, { x: 2, y: -6 });
    const tie = tieOf(layoutDocument(tieLowered, layoutContext)).regions[0];
    assert(nearly(tie.x, tieOf(base).regions[0].x + 2) && nearly(tie.y, tieOf(base).regions[0].y - 6),
        "attachment 的平移必须由引擎施加到最终几何");
});

test("外包复合函数时保留对象身份与既有布局机制", () => {
    const fixed = layoutOf(`@adjust(@box({1 2 3}, padding=0px, stroke=0px, width=120px), dx=5px) 4`);
    const frame = frameOf(fixed);
    assert(nearly(frame.w, 120), "adjust 外包定宽 box 时不能让其横向约束失效");

    const headBase = textCommands(`@head(left={@text(L)}, center={@text(C)}, right={@text(R)}) @br() 1`);
    const headMoved = textCommands(`@adjust(@head(left={@text(L)}, center={@text(C)}, right={@text(R)}), dx=5px, dy=-2px) @br() 1`);
    for (const text of ["L", "C", "R"]) {
        assert(nearly(findText(headMoved, text).x, findText(headBase, text).x + 5)
            && nearly(findText(headMoved, text).y, findText(headBase, text).y - 2),
        `adjust 外包 head 时 ${text} 的位移必须精确施加一次`);
    }

    const tied = layoutOf(`@adjust(@box({1@a 2@b @tie(a,b)}, padding=0px, stroke=1px), dy=-2px)`);
    assert(contains(frameOf(tied), tieOf(tied).regions[0]), "box 必须仍能读取内部关系对象的边界");
});

test("负增量缩小尺寸，最多缩到锚点与视觉轴；嵌套先累加再截断", () => {
    const base = layoutOf(`1 2`).hosts;
    const { w } = base[0].box;
    // 右邻最多靠拢目标的整个宽度
    const [collapsed, after] = layoutOf(`@adjust(1, dl=-100px, dr=-100px, dt=-100px, db=-100px) 2`).hosts;
    const { x, y, w: width, h } = getLayoutBounds(collapsed);
    const { box } = collapsed;
    assert(nearly(after.box.x, base[1].box.x - w) && nearly(width, 0) && nearly(h, 0), "尺寸增量不能产生负宽高");
    assert(nearly(x, box.x + box.anchor) && nearly(y, box.y + box.visualAxis), "收缩到锚点与视觉轴");

    const restored = layoutOf(`@adjust(@adjust(1, dr=-100px), dr=100px) 2`).hosts;
    assert(nearly(restored[1].box.x, base[1].box.x), "相反的嵌套增量必须互相抵消，与施加顺序无关");
});

test("没有作用对象时报警告，且不绕过 attachment 自身的语义校验", () => {
    const result = lower(`@adjust(@set(div.autobeam=false), dy=-4px)`);
    assert(result.diagnostics.some(item => item.code === "W_ADJUST_NO_TARGET"), "落空的微调必须给出警告");
    expectLayoutError(`@adjust(@tuplet({1 2 @br() 3}, 2))`, "E_TUPLET_CROSS_LINE");
});

function textCommands(source: string) {
    return commandsOfKind(source, "text");
}

function findText(commands: ReturnType<typeof textCommands>, text: string) {
    const command = commands.find(item => item.text.includes(text));
    assert(command, `绘制结果里必须有文本 ${text}`);
    return command;
}

function tieOf(layout: DocumentLayoutResult): PlacedAttachment {
    const tie = layout.attachments.find(item => item.layer === "foreground");
    assert(tie, "必须生成一条连音线");
    return tie;
}

function frameOf(layout: DocumentLayoutResult): Rect {
    const frame = layout.attachments.find(item => item.layer === "background");
    assert(frame, "必须生成一个 box 边框");
    return frame.regions[0];
}

function tieStart(layout: DocumentLayoutResult) {
    const path = attachmentCommands(tieOf(layout)).find(item => item.kind === "path");
    assert(path?.kind === "path", "连音线必须画成路径");
    const move = path.commands[0];
    assert(move.op === "M", "连音线路径必须从起点开始");
    return move;
}

function contains(outer: Rect, inner: Rect) {
    return outer.x <= inner.x
        && outer.y <= inner.y
        && outer.x + outer.w >= inner.x + inner.w
        && outer.y + outer.h >= inner.y + inner.h;
}

test("尺寸增减先于画图附件的留白，与嵌套顺序无关", () => {
    expectLayoutError("@adjust(@box(1,width=20px),dl=40px) 2", "E_BOX_WIDTH_TOO_SMALL");
    const outer = layoutOf("@adjust(@box(1,width=50px),dl=10px) 2").hosts;
    const inner = layoutOf("@box(@adjust(1,dl=10px),width=50px) 2").hosts;
    assert(nearly(outer[1].box.x, inner[1].box.x), "定宽框按增减后的内容校验与居中");
    // 内缩后的滑音仍按最终尺寸让开前一个音
    const lowered = lower("1 {2 @adjust(@slide(3),dl=-10px)}>4");
    const layout = layoutDocument(lowered, layoutContext);
    const slide = layout.attachments.find(item => item.kind === "slide")!.regions[0];
    for (const nodes of lowered.astToTemporal.values()) {
        for (const node of nodes) {
            const box = node.kind === "note" ? layout.hostOf(node)?.box : undefined;
            assert(!box || box.x + box.w <= slide.x + 1e-6 || box.x >= slide.x + slide.w - 1e-6, "滑音不能与音符重叠");
        }
    }
});
test("附件跟着被平移的读取对象走，且只平移一次", () => {
    const region = (source: string, kind: string) => layoutOf(source).attachments.find(item => item.kind === kind)!.regions[0];
    const [moved, still] = [region(`@voice({@adjust(1, dx=300px)}, , "啊")`, "lyrics"), region(`@voice({1}, , "啊")`, "lyrics")];
    assert(nearly(moved.x - still.x, 300) && nearly(moved.y, still.y), "歌词必须横向跟着被平移的音符");
    for (const [source, kind] of [[`{1@a 2@b @volta(a,b,1)}`, "volta"], [`@voice({1}, , "啊")`, "lyrics"], [`{1@a 2@b @dyn(a,b,24)}`, "dyn"]]) {
        const base = region(source, kind);
        const dx = region(`@adjust(${source}, dx=5px)`, kind);
        const dy = region(`@adjust(${source}, dy=7px)`, kind);
        assert(nearly(dx.x - base.x, 5) && nearly(dy.y - base.y, 7), `${kind} 必须随整体恰好平移一次`);
    }
});
const regionsOf = (source: string, kind: string) => layoutOf(source).attachments.filter(a => a.kind === kind).flatMap(a => a.regions);

test("平移逐轴取锚点的公共来源：钉在行尾或小节线的一端不动，外层平移不被内层微调吞掉，同一来源只施加一次", () => {
    const lineRight = (source: string, kind: string) => Math.max(...regionsOf(source, kind).filter(r => r.line === 0).map(r => r.x + r.w));
    for (const relation of ["@tie(a, b)", "@dyn(a, b, 24)", "@ottava(a, b, 1)", "@volta(a, b, 1)", "@gliss(a, b)"]) {
        const kind = relation.slice(1, relation.indexOf("("));
        assert(nearly(lineRight(`@adjust(1@a, dx=60px) 2 3 4\n\n5 6 7 1@b\n${relation}`, kind), lineRight(`1@a 2 3 4\n\n5 6 7 1@b\n${relation}`, kind)),
            `跨行 ${kind} 的首段止于行尾，不随端点右移`);
    }
    const volta = (source: string) => regionsOf(source, "volta").map(({ x, w }) => [x, w]);
    deepStrictEqual(volta(`| @adjust({1@a 2@b}, dx=60px) | @volta(a, b, 1)`), volta(`| {1@a 2@b} | @volta(a, b, 1)`));

    for (const [kind, source] of [
        ["lyrics", `@voice({@adjust(1,dx=2px) 2}, , "A B")`],
        ["dyn", `{ @adjust(1@a,dx=2px) 2@b @dyn(a,b,24) }`],
        ["tuplet", `@tuplet({@adjust(1,dx=2px) 2 3},2)`],
    ]) {
        assert(nearly(regionsOf(`@adjust(${source},dy=20px)`, kind)[0].y, regionsOf(source, kind)[0].y + 20), `外层 dy 照样带动 ${kind}`);
    }

    const at = (source: string, kind: string) => regionsOf(source, kind).map(({ x, y }) => [x, y]);
    const shift = (points: number[][], dx: number, dy: number) => points.map(([x, y]) => [x + dx, y + dy]);
    const near = (left: number[][], right: number[][]) => left.length === right.length && left.every((p, i) => nearly(p[0], right[i][0]) && nearly(p[1], right[i][1]));
    assert(near(at(`@adjust(@grace(1,{2/ 3/}),dx=20px,dy=11px)`, "beam"), shift(at(`@grace(1,{2/ 3/})`, "beam"), 20, 11)), "块内的连梁随块只平移一次");
    assert(near(at(`@adjust({@grace(1,{2@a 3@b}) @tie(a,b)},dx=20px,dy=11px)`, "tie"), shift(at(`{@grace(1,{2@a 3@b}) @tie(a,b)}`, "tie"), 20, 11)), "块认领的连音线只平移一次");
    // 尾端在作用域里，整条关系不再自己平移：首段不动
    deepStrictEqual(at(`1@a @br() @adjust({2@b @tie(a,b)},dx=5px,dy=5px)`, "tie"), at(`1@a @br() @adjust(2@b,dx=5px,dy=5px) @tie(a,b)`, "tie"));
    // 跨行滑音两段共用的切点按布局位置算一次：起点横移时首段止于行尾的一端高度不变
    const vertical = (source: string) => regionsOf(source, "gliss").map(({ y, h }) => [y, h]);
    assert(near(vertical("@adjust(1@a,dx=30px) 2 3 @br() 4 5@b @gliss(a,b)"), vertical("1@a 2 3 @br() 4 5@b @gliss(a,b)")), "切点不随端点横移");
    // 中间行读不到节点：横向钉在行结构上，纵向随附件读到的全部节点
    for (const relation of ["@tie(a,b)", "@dyn(a,b,24)", "@ottava(a,b,1)"]) {
        const kind = relation.slice(1, relation.indexOf("("));
        const middle = (source: string) => at(source, kind).filter((_, i) => regionsOf(source, kind)[i].line === 1);
        const plain = middle(`{1@a @br() 2 @br() 3@b ${relation}}`);
        assert(plain.length > 0 && near(middle(`@adjust({1@a @br() 2 @br() 3@b ${relation}},dx=4px,dy=6px)`), shift(plain, 0, 6)), `${kind} 的中间段随整体纵向平移`);
    }
});
test("附件跟随它读到的全部内容一起平移，不可见的成员不算锚点，平移量的微小差异不让位置跳变", () => {
    const tuplet = (source: string) => regionsOf(source, "tuplet")[0].y;
    for (const content of [`{2 3 4}`, `{@program(1) 2 3 4}`]) {
        assert(nearly(tuplet(`@adjust(@tuplet(${content},2),dy=20px)`), tuplet(`@tuplet(${content},2)`) + 20), `连音括线随 ${content} 下移`);
    }

    const tremolo = (source: string) => regionsOf(source, "tremolo")[0].y;
    assert(nearly(tremolo(`@tremolo({@up(1,@adjust(3,dy=-20px)) @adjust(4,dx=0.01px)})`), tremolo(`@tremolo({@up(1,@adjust(3,dy=-20px)) 4})`)),
        "端点的微小横移不改变斜杠的纵向位置");
    const volta = (dx: string) => regionsOf(`@adjust(1@a,dx=7px) @adjust(2@b,dx=${dx}) | @volta(a,b,1)`, "volta")[0].w;
    assert(Math.abs(volta("7.01px") - volta("7px")) < 0.1, "两端平移量相差极小时房子宽度连续变化");

    const dyn = (source: string) => regionsOf(source, "dyn")[0].y;
    const plain = dyn(`{1@a 2@b @dyn(a,b,24)}`);
    assert(Math.abs(dyn(`@adjust({@adjust({1@a},dy=0.01px) 2@b @dyn(a,b,24)},dy=20px)`) - plain - 20) < 0.1, "内层同轴微调不吞掉外层平移");
    const apart = (dy: string) => dyn(`@adjust({1@a},dy=20px) @adjust({2@b},dy=${dy}) @dyn(a,b,24)`);
    assert(Math.abs(apart("20.01px") - apart("20px")) < 0.1, "两个独立来源的平移量相差极小时位置不跳变");
});
test("段没有本行锚的轴随附件读到的全部节点：它们的平移不一致时在最终坐标里重测", () => {
    for (const [first, last] of [[10, 10], [0, 20], [20, 5]]) {
        const { layout } = compileScore(`@adjust(1,dx=${first}px) @br() 2 @br() @adjust(3,dx=${last}px)`, {
            notation: lowering => {
                const notes = lowering.columns.flat().filter(node => node.kind === "note");
                const ends = [notes[0], notes[2]];
                const probe: LayoutAttachment = {
                    kind: "probe",
                    layer: "foreground",
                    endPoints: ends,
                    // 中间一行只读整行视野，横坐标取两端的平均
                    reads: lines => [...ends, lines[1]],
                    createGeometry: ({ hostOf, line }) => ({
                        regions: line === 1 ? [{ x: (hostOf(ends[0]).box.x + hostOf(ends[1]).box.x) / 2, y: 0, w: 1, h: 1 }] : [],
                        paint() {},
                    }),
                };
                return { attachments: [probe] };
            },
        });
        const [a, , c] = layout.hosts.filter(host => host.node.kind === "note");
        const [middle] = layout.attachments.find(item => item.kind === "probe")!.regions;
        assert(nearly(middle.x, (a.box.x + c.box.x) / 2), `${first} ${last}: ${middle.x} ${(a.box.x + c.box.x) / 2}`);
    }
});
test("跨行互取的两个关系各自声明的平移照样施加", () => {
    const run = (moved?: "A" | "B") => {
        const lowering = lower("@stack({1 @br() 2},{3 @br() 4})");
        const [a, b, c, d] = lowering.columns.flat().filter(node => node.visual);
        const box = (x: number) => ({ regions: [{ x, y: 0, w: 1, h: 1 }], paint() {} });
        const A: LayoutAttachment = { kind: "A", layer: "foreground", reads: () => [a, c, d], createGeometry: context => box(context.line === 1 ? context.regionsOf(B)![0].x : 17) };
        const B: LayoutAttachment = { kind: "B", layer: "foreground", reads: () => [a, b, c], createGeometry: context => box(context.line === 0 ? context.regionsOf(A)![0].x : 19) };
        lowering.attachments.push(A, B);
        if (moved) adjustLayout(moved === "A" ? A : B, { x: 2 });
        const xs = (kind: string) => layoutDocument(lowering, layoutContext).attachments.find(item => item.kind === kind)!.regions.map(region => region.x);
        return [xs("A"), xs("B")];
    };
    deepStrictEqual(run(), [[17, 19], [17, 19]]);
    // 抄写对方的一段也随对方的平移
    deepStrictEqual(run("A"), [[19, 21], [19, 19]]);
    deepStrictEqual(run("B"), [[17, 21], [19, 21]]);
});

test("平移看锚的位移而不是写法：同样的位移结果相同，同一来源只施加一次且与是否声明依赖无关，只读视野不让整组平移变成重测", () => {
    const dyn = (source: string) => regionsOf(source, "dyn")[0].y;
    assert(nearly(dyn(`@adjust(1@a,dy=20px) @adjust(2@b,dy=20px) @dyn(a,b,24)`), dyn(`@adjust({1@a 2@b},dy=20px) @dyn(a,b,24)`)),
        "两端各自下移同样多时与整体下移相同");

    for (const [declared, used] of [[false, false], [false, true], [true, false], [true, true]]) {
        const lowering = lower("1");
        const [h] = lowering.columns.flat().filter(node => node.visual);
        const box = (x: number) => ({ regions: [{ x, y: 0, w: 1, h: 1 }], paint() {} });
        const B: LayoutAttachment = { kind: "B", layer: "foreground", endPoints: [h], createGeometry: () => box(10) };
        const A: LayoutAttachment = {
            kind: "A", layer: "foreground",
            reads: () => declared ? [h, B] : [h],
            createGeometry: context => box(used ? context.regionsOf(B)![0].x : 10),
        };
        lowering.attachments.push(B, A);
        const scope = {};
        for (const attachment of [A, B]) adjustLayout(attachment, { x: 7 }, scope);
        const layout = layoutDocument(lowering, layoutContext);
        deepStrictEqual(["B", "A"].map(kind => layout.attachments.find(item => item.kind === kind)!.regions[0].x), [17, 17], `声明 ${declared}、取用 ${used}`);
    }

    const y = (source: string, kind: string, line: number) => regionsOf(source, kind).find(region => region.line === line)!.y;
    for (const dx of [24, 200]) {
        assert(nearly(y(`@adjust({1@a 2@b @volta(a,b,1)},dx=${dx}px) 3'''' 4'''`, "volta", 0), y(`{1@a 2@b @volta(a,b,1)} 3'''' 4'''`, "volta", 0)),
            `整组横移 ${dx}px 时房子高度不变`);
        assert(nearly(y(`@adjust(@voice({1 @br() 2}, , "la la"),dx=${dx}px) 3,,,,`, "lyrics", 1), y(`@voice({1 @br() 2}, , "la la") 3,,,,`, "lyrics", 1)),
            `跨行歌词整组横移 ${dx}px 时高度不变`);
    }
});

test("重测改变了实际取用时，平移来源按最终取用去重", () => {
    // R 读 a、b 与 A，按端点的横坐标决定取不取 A；a 自己平移，R 因此重测，两条关系还同属一次外层平移
    const source = "@adjust(1@a,dx=80px) 2@b 3@c @adjust({@tie(a,b) @tie(b,c)},dx=11px)";
    const point = (x: number): AttachmentGeometry => ({ regions: [{ x, y: 0, w: 1, h: 1 }], paint() {} });
    const run = (take: (a: number, b: number) => boolean) => {
        let b: LayoutAttachment["endPoints"] & object = [];
        const { layout } = compileScore(source, {
            notation: lowering => {
                const [first, second] = lowering.attachments.filter(isLayoutAttachment).filter(item => item.kind === "tie");
                const [a, middle] = first.endPoints!;
                const c = second.endPoints![1];
                b = [middle];
                return {
                    relation: tie => tie === first ? { reads: () => [c], createGeometry: context => point(context.hostOf(c).box.x) }
                        : tie === second ? {
                            reads: () => [a, middle, first],
                            createGeometry(context) {
                                const x = context.hostOf(a).box.x, y = context.hostOf(middle).box.x;
                                return point(take(x, y) ? context.regionsOf(first)![0].x : y);
                            },
                        } : undefined,
                };
            },
        });
        const [A, R] = layout.attachments.filter(item => item.kind === "tie").map(item => item.regions[0].x);
        return { A, R, b: layout.hostOf(b[0])!.box.x };
    };
    const later = run((x, y) => x > y);
    assert(nearly(later.R, later.A), `首测不取、重测才取 A：A 已带着外层平移，R 不再叠加 (${later.R} vs ${later.A})`);
    const earlier = run((x, y) => x < y);
    assert(nearly(earlier.R, earlier.b + 11), `首测取过、重测不再取 A：R 自己施加外层平移 (${earlier.R} vs ${earlier.b + 11})`);
});
