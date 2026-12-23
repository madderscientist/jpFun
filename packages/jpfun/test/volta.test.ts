import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { getLayoutBounds } from "../src/layout/host.js";
import { secondsToScoreTime, scoreTimeToSeconds } from "../src/playback/time.js";
import {
    anchorX, assert, assertNear, attachmentCommands, axisY, expectCompileError, expectDiagnostics, expectLayoutError,
    firstRegion, layoutContext, layoutOf, lower, nearly, notesOf, playbackOf, playedNotes, regionsOf,
} from "./helpers.js";

/** 这些反复谱例每拍一个音，核对音高顺序和连续起音时间。 */
function expectBeats(source: string, pitches: number[]) {
    const notes = notesOf(source);
    deepStrictEqual(notes.map(note => note.midi), pitches, source);
    deepStrictEqual(notes.map(note => note.start.toString()), pitches.map((_, i) => String(i)), source);
}

type Layout = ReturnType<typeof layoutOf>;
type House = Layout["attachments"][number];

const houseOf = (layout: Layout, source: string) =>
    layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@volta"))!;
const linesOf = (house: House) => attachmentCommands(house).filter(command => command.kind === "line");
const horizontalsOf = (house: House) => linesOf(house).filter(line => nearly(line.y1, line.y2));

test("反复线把段落展开成多遍播放", () => {
    expectBeats(`1 ||| 2`, [60, 62]);
    expectBeats(`|: 1 2 :|`, [60, 62, 60, 62]);
    expectBeats(`1 :| 2`, [60, 60, 62]);
    expectBeats(`|: 1 |: 2 :| 3 :|`, [60, 62, 62, 64, 62, 64]);
});

test("房子只在自己那一遍播放，末尾房子天然落在段外", () => {
    expectBeats(`|: 1 2@a :| 3@b || @volta(a, a, 1) @volta(b, b, 2)`, [60, 62, 60, 64]);
    expectBeats(`|: 1 2@a :| 3@b :| 4@c || @volta(a, a, 1) @volta(b, b, 2) @volta(c, c, 3)`, [60, 62, 60, 64, 60, 65]);

    expectBeats(`|: 1 2@a 3@b :| 5@c 6@d | 7 @volta(a, b, 1) @volta(c, d, 2)`, [60, 62, 64, 60, 67, 69, 71]);
});

test("每个反复段的遍数各自从第一遍数起", () => {
    expectBeats(`|: 1 3@a :| 5@b || |: 2 6@c :| 7@d || @volta(a,a,1) @volta(b,b,2) @volta(c,c,1) @volta(d,d,2)`,
        [60, 64, 60, 67, 62, 69, 62, 71]);
    expectBeats(`|: 1 :| |: 2 3@a :| 5@b || @volta(a,a,1) @volta(b,b,2)`, [60, 60, 62, 64, 62, 67]);
});

test("一个房子可以承担多遍", () => {
    for (const passes of ["1, 2", "2, 1"]) {
        expectBeats(`|: 1 2@a :| :| 3@b || @volta(a, a, ${passes}) @volta(b, b, 3)`, [60, 62, 60, 62, 60, 64]);
    }
    expectBeats(`|: 1 2@a :| 3@b || @volta(a, a, 1, 9) @volta(b, b, 2)`, [60, 62, 60, 64]);
    expectBeats(`|: 1 2@a :| 3@b || @volta(a, a, 8, 9) @volta(b, b, 2)`, [60, 60, 64]);
});

test("D.C./D.S. 跳回后各反复段只走最后一遍", () => {
    expectBeats(`|: 1 2@a :| 3@b $fine || 4 $dc @volta(a,a,1) @volta(b,b,2)`, [60, 62, 60, 64, 65, 60, 64]);
    expectBeats(`|: 1 2@a :| 3@b :| 4@c || 5 $dc @volta(a,a,1) @volta(b,b,2) @volta(c,c,3)`,
        [60, 62, 60, 64, 60, 65, 67, 60, 65, 67]);
    expectBeats(`|: 1 $segno 2@a :| 3@b || 5 $ds @volta(a,a,1) @volta(b,b,2)`, [60, 62, 60, 64, 67, 64, 67]);
    expectBeats(`1 2@a $dc 3@b || @volta(a,a,1) @volta(b,b,2)`, [60, 62, 60, 64]);
    expectBeats(`$segno 1 2@a $ds 3@b || @volta(a,a,1) @volta(b,b,2)`, [60, 62, 60, 64]);
});

test("反复让谱面进度回退，演奏时间继续前进", () => {
    const sameTempo = playbackOf("@tempo(110) |: 1 :| 2");
    deepStrictEqual(secondsToScoreTime(sameTempo, 60 / 110), 0, "同速跳转的精确边界属于新一遍");
    const tuplets = playbackOf("|: 1@a @tuplet({2 3@b 4},1) :| 5 @volta(a,a,2) @volta(b,b,2)");
    deepStrictEqual(scoreTimeToSeconds(tuplets, 4 / 3), 1, "三连音右端点落在第二遍首次可达的位置");
    const lowering = lower(`|: 1 2 :|`);
    const plan = playbackOf(lowering);
    assert(lowering.duration.equals(2) && plan.performanceDuration.equals(4),
        "反复只增加演奏时长，不改变乐谱时长");
    assertNear(secondsToScoreTime(plan, 0.5), 1, "第一遍第二拍对应谱面第 1 拍");
    assertNear(secondsToScoreTime(plan, 1.0), 0, "跳回后谱面进度应回到段首");
    assertNear(secondsToScoreTime(plan, 1.5), 1, "第二遍与第一遍映射到同一段谱面");

    // 点谱面起播应落在第一遍，而不是最后一遍
    assertNear(scoreTimeToSeconds(plan, 1), 0.5, "谱面第 1 拍应定位到第一遍");
    for (const score of [0, 0.5, 1, 1.5]) {
        assertNear(secondsToScoreTime(plan, scoreTimeToSeconds(plan, score)), score,
            `谱面位置 ${score} 的正反查询应往返自洽`);
    }
    // 第一遍只覆盖到 2 拍，所以它之后的位置得落到第二遍
    const tail = playbackOf(`|: 1 2 :| 3`);
    assertNear(scoreTimeToSeconds(tail, 2), 2, "反复段之后的音符应定位到两遍之后");
});

test("房子按时间列生效，覆盖同一时刻的所有声部", () => {
    // 房子只写在上方声部里，伴奏声部的同时刻内容也跟着被跳过
    const notes = notesOf(`@stack({|: 1 3@a :| 5@b ||}, {|: 6 7 :| 2 ||}) @volta(a, a, 1) @volta(b, b, 2)`);
    strictEqual(notes.filter(note => note.start.equals(1)).length, 2);
    const second = notes.filter(note => note.start.compare(2) >= 0);
    strictEqual(second.length, 4);

    // 同一列被两个房子标成互斥的遍数，任一要求跳过即跳过，于是它一遍都轮不上
    const conflict = playbackOf(
        `|: @stack({1@a}, {5@b}) :| @volta(a, a, 1) @volta(b, b, 2)`);
    assert(playedNotes(conflict).length === 0, "被标成互斥遍数的一列不会发声");
    assert(conflict.diagnostics.some(item => item.code === "W_PLAYBACK_COLUMN_NEVER_PLAYED"),
        "一遍都轮不上的列应报诊断");
});

test("永久跳过的谱面区间定位到下一可达位置", () => {
    const plan = playbackOf(`1 2@a 3@b 4 @volta(a,b,2)`);
    const next = scoreTimeToSeconds(plan, 3);
    for (const score of [1, 1.5, 2, 2.5]) {
        assertNear(scoreTimeToSeconds(plan, score), next,
            `不可达谱面位置 ${score} 应定位到下一段实际播放内容`);
    }
    assertNear(secondsToScoreTime(plan, next), 3,
        "从不可达区间定位后应反查到下一可达谱面位置");
});

test("房子按普通音符的完整时值覆盖内部时间列", () => {
    const plan = playbackOf(
        "@stack({|: 1.@a :| 2}, {|: 3/ 4/ 5/ :| 6}) @volta(a,a,1)");
    const notes = playedNotes(plan);
    assert(plan.performanceDuration.equals(2.5), "second pass must skip all three half-beat columns");
    assert(notes.map(note => `${note.midi}@${note.start}`).join(" ")
        === "60@0 64@0 65@1/2 67@1 62@3/2 69@3/2",
        "the following events at the endpoint's finish must remain outside the ending");
    assert(notes[0].duration.equals(1.5), "the endpoint note must retain its full duration");
});

test("房子端点顺序不影响多小节区间且不吞掉结束反复线", () => {
    for (const labels of ["a,b", "b,a"]) {
        const plan = playbackOf(
            `@meter(4,4) |: 1234 | @rest(1)@a | @rest(4)@b :| 5671 | @volta(${labels},1)`);
        assert(plan.performanceDuration.equals(32), "the entire 20-beat ending must play once");
        assert(playedNotes(plan).map(note => note.start.toString()).join(" ")
            === "0 1 2 3 24 25 26 27 28 29 30 31",
            "the repeat and following measure must still execute");
    }
});

test("反复段起点是标记，写进和弦里一样找得到", () => {
    // `|:` 折叠进和弦后不在时间列里，游标要沿宿主上溯才能把它当成跳转目标
    expectBeats(`1 @up(3, @bar(3)) 5 :|`, [60, 64, 67, 64, 67]);
    expectBeats(`1 @up(3@a,@bar(3)) 5 :| @volta(a,a,2)`, [60, 67, 64, 67]);
});

test("括线两端贴在相邻的小节线上", () => {
    const layout = layoutOf(`|: 1 2 | 3@a 4@b :| 5@c 6@d || @volta(a, b, 1) @volta(c, d, 2)`);
    const anchors = layout.hosts
        .filter(host => host.node.ast.toString("").startsWith("@bar"))
        .map(anchorX);
    strictEqual(anchors.length, 4);

    const [first, second] = layout.attachments.map(attachment => linesOf(attachment)[0]);

    // 右沿正压在小节线上，左沿右移一小段让开它；让开多少是可调的视觉参数
    assertNear(first.x2, anchors[2]);
    assertNear(second.x2, anchors[3]);
    const gap = first.x1 - anchors[1];
    assert(gap > 0 && gap < anchors[2] - anchors[1],
        "第一房子的左沿应在中间的小节线右侧一小段处");
    assertNear(second.x1 - anchors[2], gap,
        "第二房子的左沿应让开反复线同样的距离");

    // 两侧都没有小节线时仍按内容取边
    const bare = layoutOf(`1 2 3@a 4@b 5 @volta(a, b, 1)`);
    const line = linesOf(bare.attachments[0])[0];
    const notes = bare.hosts;
    assert(line.x1 > notes[1].box.x + notes[1].box.w && line.x2 < notes[4].box.x,
        "没有相邻小节线时括线只覆盖自己的内容");
});

test("房子标到增时线时完整覆盖延音、按整列跳过其他声部且不自动跨过后续对象", () => {
    const source = `|: 1 2@a 3 -@b :| 5 @volta(a,b,1)`;
    const layout = layoutOf(source);
    const top = linesOf(houseOf(layout, source))[0];
    const bar = layout.hosts.at(-2)!;
    assertNear(top.x2, anchorX(bar), "the labeled dash must snap to the adjacent repeat bar");
    const plan = playbackOf(source);
    assert(playedNotes(plan).map(n => n.midi).join() === "60,62,64,60,67" && plan.performanceDuration.equals(6),
        "the second pass must skip the entire ending");

    const stopLayout = layoutOf(`|: 1@a 6 -@b 2 :| @volta(a,b,1)`);
    const stopTop = linesOf(stopLayout.attachments[0])[0];
    assertNear(stopTop.x2, stopLayout.hosts.at(-3)!.box.x + stopLayout.hosts.at(-3)!.box.w,
        "the volta must stop at the labeled dash");

    const multiVoice = playbackOf(`@stack({|: 1 6@a -@b :|}, {|: 3 5 - :|}) @volta(a,b,1)`);
    assert(multiVoice.performanceDuration.equals(4), "all voices must skip the ending on the second pass");
});

test("跨谱面行时逐行补满，只有真正的首尾下折", () => {
    const layout = layoutOf(`|: 1 2 | 3@a @br() 4 @br() 5@b :| 5 5 || @volta(a, b, 1)`);
    const house = layout.attachments[0];
    strictEqual(house.regions.length, 3);

    const lines = linesOf(house);
    const horizontal = lines.filter(command => nearly(command.y1, command.y2));
    const hostsOn = (line: number) => layout.hosts.filter(host => layout.lineOf(host.node) === line);
    const firstTimedOn = (line: number) => hostsOn(line).find(host => !host.node.T.isZero())!;
    const visualRightOn = (line: number) => Math.max(...hostsOn(line).map(host => host.box.x + host.box.w));
    assert(nearly(horizontal[0].x2, visualRightOn(0)) && nearly(horizontal[1].x2, visualRightOn(1)),
        "跨行首段和中间段应止于各自系统的视觉最右边");
    assert(nearly(horizontal[1].x1, firstTimedOn(1).box.x)
        && nearly(horizontal[2].x1, firstTimedOn(2).box.x),
        "跨行中间段和末段应从各自系统的首个正时值主体起笔");

    const vertical = lines.filter(command => nearly(command.x1, command.x2));
    strictEqual(vertical.length, 2);

    // 中间整行空白时没有主体可参照，仍要补上这一段；后声明的房子在这一行也排在外层
    const [inner, outer] = layoutOf("1@a @br() @br() @adjust(2@b,dy=1px) | @volta(a,b,1,open=b) @volta(a,b,1,open=b)").attachments;
    assert(inner.regions.length === 3 && outer.regions.length === 3, "空白行也要补一段");
    assert(inner.regions[1].w > inner.regions[0].w && inner.regions[1].w > inner.regions[2].w,
        "空白中间行仍应回退到完整内容区宽度");
    for (const i of [1, 2]) {
        assert(outer.regions[i].y + outer.regions[i].h <= inner.regions[i].y + 1e-6, "空行和重测的开放尾段都要让开前一条线");
    }

    // 跨轨的连音线在中间行只挂在一行上，先写的它在这一行与房子按书写顺序避让
    const crossing = layoutOf(`1@a @br() 3@x 4@y @br() @stack(5,6@b) @tie(a,b,height=18px) @volta(x,y,1)`);
    const tie = regionsOf(crossing, "tie").find(region => region.line === 1)!;
    const roof = firstRegion(crossing, "volta");
    assert(roof.y + roof.h <= tie.y + 1e-6, "the house must clear the tie continuing through its line");
});

test("房子端点横移越过另一端时仍产生有效边界", () => {
    const layout = layoutOf(`@adjust({1@a}, dx=700px) 2@b @volta(a,b,1)`);
    const house = layout.attachments[0];
    assert(house.regions.every(region => region.w >= 0),
        "reversed drawing endpoints must not produce negative layout regions");
    const label = attachmentCommands(house).find(command => command.kind === "text");
    const region = house.regions[0];
    assert(label?.kind === "text" && label.x >= region.x && label.x <= region.x + region.w,
        "the volta label must remain inside its reported layout box");
});

test("房子端点换到另一轨时仍跨到终点所在行", () => {
    const source = `1@x

N: 2@y 3
N: 45

@volta(x,y,1)`;
    const layout = layoutOf(source);
    const house = houseOf(layout, source);
    const lastRegion = house.regions.at(-1)!;
    strictEqual(house.regions.length, 2);
    const lineTop = Math.min(...layout.hosts
        .filter(host => layout.lineOf(host.node) === lastRegion.line)
        .map(host => host.box.y));
    const lastLineTop = horizontalsOf(house).at(-1)!;
    assert(lastLineTop.y1 < lineTop, "跨行房子应画在 voices 全部主体的上方");
    const firstTimedHost = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("2@y"))!;
    assertNear(lastLineTop.x1, firstTimedHost.box.x,
        "跨行房子的续行入口应跳过声部名，从本轨首个正时值主体起笔");

    const lowerSource = `1@x

N: @set(fontsize=2em) 2 @set(fontsize=1em) 3
N: 4@y 5

@volta(x,y,1)`;
    const lowerLayout = layoutOf(lowerSource);
    const topHost = lowerLayout.hosts.find(host => host.node.ast.sourceSpan.start === lowerSource.indexOf("2 @set"))!;
    assertNear(horizontalsOf(houseOf(lowerLayout, lowerSource)).at(-1)!.x2,
        topHost.box.x + (topHost.ports["body.right"]?.x ?? topHost.box.w),
        "终点标签在下声部时，房子右端仍应取该列最上面的对象");
});

test("括线高度只看房子覆盖的列", () => {
    // 高标记会把整行的轴一起压低，所以只能比相对距离
    const clearance = (source: string) => {
        const layout = layoutOf(source);
        const end = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("3@b"))!;
        return end.box.y - horizontalsOf(houseOf(layout, source))[0].y1;
    };

    const plain = clearance(`|: 1 2@a 3@b :| 4 5 || @volta(a, b, 1)`);
    const outside = clearance(`|: 1 2@a 3@b :| 4 ^ @tempo(120) 5 || @volta(a, b, 1)`);
    assertNear(plain, outside, `区间外的高标记不该抬高括线，${plain} vs ${outside}`);

    const inside = clearance(`|: 1 2@a ^ @tempo(120) 3@b :| 4 5 || @volta(a, b, 1)`);
    assert(inside > plain + 1, `区间内的高标记应把括线顶上去，${inside} vs ${plain}`);
});

test("房子中间只为横线留白，两端分别避让折钩和编号，open 的终点不避让竖钩", () => {
    const size = 24;
    const gap = size * 0.2;
    const halfStroke = size * 0.055 / 2;
    const inspect = (notes: string, args = "1") => {
        const layout = layoutOf(`${notes} @volta(a,b,${args}) @br() 6`, size);
        const house = layout.attachments[0];
        const lines = linesOf(house);
        return { layout, top: lines[0], hook: lines[1].y2 - lines[1].y1 };
    };
    const middle = inspect("1@a 2 3'''' 4 5@b");
    assertNear(getLayoutBounds(middle.layout.hosts[2]).y - middle.top.y1, gap + halfStroke,
        "a tall interior note must clear only the horizontal stroke plus the gap");
    const without = layoutOf("1@a 2 3'''' 4 5@b @br() 6", size);
    assertNear(middle.layout.hosts.at(-1)!.box.y - without.hosts.at(-1)!.box.y, gap + 2 * halfStroke,
        "line spacing must reserve only the actual added height, not the hook height");

    for (const [notes, index] of [["1''''@a 2 3 4 5@b", 0], ["1@a 2 3 4 5''''@b", 4]] as const) {
        const ending = inspect(notes);
        const host = ending.layout.hosts[index];
        assert(getLayoutBounds(host).y - ending.top.y1 >= ending.hook + gap + halfStroke - 1e-6,
            "a tall endpoint must clear the full vertical hook");
    }
    const open = inspect("1@a 2 3 4 5''''@b", "1,open=b");
    assertNear(getLayoutBounds(open.layout.hosts[4]).y - open.top.y1, gap + halfStroke,
        "an open end must clear only the horizontal stroke plus the gap");
    const label = inspect("1@a 2 3'''' 4 5@b", "1,2,3,4,5,6,7,8,9");
    assert(getLayoutBounds(label.layout.hosts[2]).y - label.top.y1 > gap + halfStroke + 1,
        "a long pass label must avoid tall notes underneath its actual width");
});

test("房子画出上方括线、两端下折和遍数标签", () => {
    const layout = layoutOf(`|: 1 2@a :| 3@b || @volta(a, a, 1) @volta(b, b, 2)`);
    strictEqual(layout.attachments.length, 2);

    const lines = linesOf(layout.attachments[0]);
    strictEqual(lines.length, 3);
    const [top, left, right] = lines;
    assert(nearly(top.y1, top.y2) && top.x2 > top.x1, "第一条应是水平的顶线");
    assert(nearly(left.x1, left.x2) && left.y2 > left.y1 && nearly(right.x1, right.x2) && right.y2 > right.y1,
        "两端应向下折");
    assert(nearly(left.x1, top.x1) && nearly(right.x1, top.x2), "两个折角应落在顶线两端");

    const labelsOf = (house: House) =>
        attachmentCommands(house).filter(command => command.kind === "text");
    const [label, ...extra] = labelsOf(layout.attachments[0]);
    assert(extra.length === 0 && label.text === "1." && label.y > top.y1 && label.x > left.x1,
        "第一房子应在括线内侧写出一个 1. 标签");
    deepStrictEqual(labelsOf(layout.attachments[1]).map(command => command.text), ["2."]);
    const shared = layoutOf(`|: 1 2@a :| :| 3@b || @volta(a, a, 1, 2) @volta(b, b, 3)`);
    deepStrictEqual(labelsOf(shared.attachments[0]).map(command => command.text), ["1.2."], "共用房子的标签应把遍数依次写出");
});

test("范围占用计入主体留白，括线越过加宽的框", () => {
    const layout = layoutOf("1@a @box(@adjust(2,dl=18px,dt=20px)) 3@b @volta(a,b,1,2,3)");
    const frame = firstRegion(layout, "box");
    const house = firstRegion(layout, "volta");
    assert(house.x + house.w > frame.x, "样例须让括线与框横向重叠");
    assert(house.y + house.h <= frame.y + 1e-6, "括线必须位于框之上");
});

test("跨节点的房子容下自己的标签，单节点的标签报给主体：包住它的框都不划过邻音", () => {
    for (const source of [
        "0 @box({1@a @volta(a,a,1,2)}) 3",
        "0/// @box({1///@a @volta(a,a,1,2,3,4)}, padding=10px) 3///",
        "0/// @box({1///@a @ottava(a,a,15)}, padding=10px) 3///",
        "0 @box({@stack(1@a,2@b) @volta(a,b,1,2)}) 3",
        "0 @box({1@a 2@b @volta(a,b,1,2,3,4)}) 3",
        "0 @box({1@a 2@b | @volta(a,b,1,2,3,4,5,6)}) 3",
        "0 @box({@voices(@voice(1@a), @voice(2 3@b)) @volta(a, b, 1)}, width=60px, stroke=0px) 4",
        // 单节点的标签在准备时就报给单主体框；右端按真实端点的元素让出
        "0 @box({1@a @volta(a,a,1,2)}, width=33px, stroke=0px) 3",
        "0 @box({1@a @ottava(a,a,2)}, padding=12px) 3",
        "0 @box({@stack(1,{2@a 3@b}) @volta(a,b,1)}, width=95px, stroke=0px) 3",
    ]) {
        const layout = layoutOf(source);
        const frame = firstRegion(layout, "box");
        const [mark] = layout.attachments.find(item => item.kind === "volta" || item.kind === "ottava")!.regions;
        const next = layout.hosts.at(-1)!.box;
        const right = frame.x + frame.w;
        assert(mark.x >= frame.x - 1e-6 && mark.x + mark.w <= right + 1e-6 && right <= next.x + 1e-6, source);
    }
    // 套框：内框连同它报出的标签都在外框之内
    const nested = layoutOf("0 @box({1@a @box({2@b @volta(b,b,1,2)}, padding=5px)}, width=95px, stroke=0px) 3");
    const [inner, outer] = nested.attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
    assert(inner.x + inner.w <= outer.x + outer.w + 1e-6, `${inner.x + inner.w} ${outer.x + outer.w}`);
    expectLayoutError("0 @box({1@a @volta(a,a,1,2,3,4)}, width=30px, stroke=0px) 3", "E_BOX_WIDTH_TOO_SMALL");
    // 不画的标号（复合体自己排列的成员不占列）不撑开框，也不撑开复合体
    const plain = firstRegion("@up(@box({1@a}, padding=5px), 4)", "box");
    for (const mark of ["@volta(a,a,1,2)", "@ottava(a,a,2)"]) {
        const box = firstRegion(`@up(@box({1@a ${mark}}, padding=5px), 4)`, "box");
        assertNear(box.w, plain.w, mark);
    }
});

test("跨列括线的标号落在两端钩的内沿之间", () => {
    for (const source of [
        "1@a 2@b @volta(a,b,1,2,3,4)", "1@a 2@b | @volta(b,a,1,2,3,4,5,6)", "@set(fontsize=3.2px) 1@a 2@b @volta(a,b,1,2)",
        "@tuplet({1 2//////////},2)", "1@a 2@b @set(fontsize=48px) @ottava(a,b,2)",
    ]) {
        const commands = attachmentCommands(layoutOf(source).attachments.find(item => ["volta", "tuplet", "ottava"].includes(item.kind!))!);
        const text = commands.find(command => command.kind === "text")!;
        const hooks = commands.filter(command => command.kind === "line")
            .filter(line => line.x1 === line.x2)
            .map(line => ({ x: line.x1, half: (line.style?.strokeWidth ?? 1) / 2 }));
        const w = layoutContext.textMeasurer.measureText(text.text, text.style).w;
        const left = text.style.textAlign === "center" ? text.x - w / 2 : text.x;
        const end = hooks.reduce((a, b) => a.x > b.x ? a : b);
        assert(left + w <= end.x - end.half + 1e-6, `${source}: ${left + w} ${end.x - end.half}`);
        const start = hooks.reduce((a, b) => a.x < b.x ? a : b);
        if (hooks.length > 1) assert(left >= start.x + start.half - 1e-6, `${source}: ${left} ${start.x + start.half}`);
    }
});

test("倚音块里的反复房子照常绘制", () => {
    const houses = regionsOf(`@grace(1, {2@a 3@b @volta(a,b,1)})`, "volta");
    assert(houses.length === 1 && houses[0].w > 0, "块内的房子必须画出");
});

test("开放房子和跨行各段保持当前行顶轨的最小高度，并与相邻闭合房子齐平", () => {
    const barGap = (layout: Layout, line: number) =>
        layout.hosts.filter(host => layout.lineOf(host.node) === line).at(-1)!.box.y - horizontalsOf(layout.attachments[0])[line].y1;

    // 单行开放左钩不掉进左小节线空隙，且最小高度与闭合一致
    const closed = layoutOf(`| 1@a 23| 123@b @volta(a,b,1)`);
    const open = layoutOf(`| 1@a 23| 123@b @volta(a,b,1,open=b)`);
    const [top, left, extra] = linesOf(open.attachments[0]);
    const closedGap = closed.hosts[0].box.y - horizontalsOf(closed.attachments[0])[0].y1;
    assert(!extra && left.y2 < open.hosts[0].box.y && nearly(open.hosts[0].box.y - top.y1, closedGap),
        "开放房子无右钩且最小高度应与闭合一致");

    // 跨三行含末行字号变大：首段、中间段与开放末段均不塌陷
    const multi = `| 1@a 2 | @br() 3 4 | @br() { @set(fontsize=48px) 5 6@b | }`;
    const multiClosed = layoutOf(`${multi} @volta(a,b,1)`);
    const multiOpen = layoutOf(`${multi} @volta(a,b,1,open=b)`);
    assertNear(barGap(multiOpen, 0), closedGap);
    for (const line of [1, 2]) assertNear(barGap(multiOpen, line), barGap(multiClosed, line));

    const pair = layoutOf(`|: 1 2 | 3@a 4@b :| 5@c 6@d | 7 @volta(a,b,1) @volta(c,d,2,open=d)`);
    assertNear(horizontalsOf(pair.attachments[0])[0].y1, horizontalsOf(pair.attachments[1])[0].y1, "相邻一二房高度应对齐");

    // 区间外大元素与下轨放大/长小节线均不得抬高顶轨房子
    const topClearance = (source: string) => {
        const layout = layoutOf(source);
        const note = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("1@a"))!;
        return axisY(note) - horizontalsOf(houseOf(layout, source))[0].y1;
    };
    assertNear(
        topClearance(`N: | 1@a 2@b |\nN: { | 3 4 | }\n\n@volta(a,b,1,open=b)`),
        topClearance(`N: @text("BIG", size=48px) | 1@a 2@b |\nN: { @set(fontsize=48px) | 3 4 @bar(0, 90px) }\n\n@volta(a,b,1,open=b)`),
        "区间外大字与下轨放大不得抬高顶轨开放房子",
    );
});

test("open 标签指定开放视觉终点而不改播放区间，非法或缺失时按规则拦截或回退", () => {
    // 跨行截短到首行贴小节线，播放仍跳过完整 a..b
    const cut = `|: 1 2 | 3@a 4@v | 5 6 @br() 7 1'@b :| 2' 3' || @volta(a, b, 1, open=v)`;
    expectBeats(cut, [60, 62, 64, 65, 67, 69, 71, 72, 60, 62, 74, 76]);
    const cutLayout = layoutOf(cut);
    const cutHouse = houseOf(cutLayout, cut);
    const cutLines = linesOf(cutHouse);
    const barAfterV = cutLayout.hosts.find(host => host.node.ast.sourceSpan.start === cut.indexOf("| 5"))!;
    strictEqual(cutHouse.regions.length, 1);
    strictEqual(cutLines.length, 2);
    assertNear(cutLines[0].x2, anchorX(barAfterV));

    // 逆序半小节截断、单音短檐与超出 to 延长绘制
    for (const [source, needle] of [
        [`| 1@a 2@v 3 4 | 5 6@b | @volta(b, a, 1, open=v)`, "2@v"],
        [`| 1@a 2 3 4@b | @volta(a, b, 2, open=a)`, "1@a"],
    ] as const) {
        const layout = layoutOf(source), target = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf(needle))!;
        const lines = linesOf(houseOf(layout, source));
        assert(lines.length === 2 && nearly(lines[0].x2, target.box.x + (target.ports["body.right"]?.x ?? target.box.w)), source);
    }
    const beyond = `|: 1 | 2@a 3@b :| 4 5@v | @volta(a, b, 1, open=v)`;
    const beyondLayout = layoutOf(beyond), beyondBar = beyondLayout.hosts.at(-1)!;
    expectBeats(beyond, [60, 62, 64, 60, 65, 67]);
    assertNear(horizontalsOf(houseOf(beyondLayout, beyond))[0].x2, anchorX(beyondBar));

    for (const invalid of [
        `1@x 2@a 3@b @volta(a, b, 1, open=x)`, `1@x 2@a 3@b @volta(b, a, 1, open=x)`,
        `1@x @br() 2@a 3@b @volta(a, b, 1, open=x)`, `@grace(1, {2@x 3@a 4@b @volta(a, b, 1, open=x)})`,
    ]) expectLayoutError(invalid, "E_VOLTA_INVALID_OPEN");

    // 具名空值复位、未知标签警告与 lowering 期缺失均回退闭合且不丢播放流
    assert(linesOf(layoutOf(`1@a 2@b @volta(a, b, 1, open=b, open=)`).attachments[0]).length === 3, "open= 应恢复闭合");
    const bad = expectDiagnostics(`|: 1 2@a :| 3@b @volta(a, b, 1, open=missing)`, "W_UNKNOWN_LABEL");
    assert(linesOf(bad.layout.attachments.find(a => a.kind === "volta")!).length === 3, "无效 open 应回退闭合");
    expectCompileError(`@set(strict=true) 1@a 2@b @volta(a, b, 1, open=missing)`, "E_UNKNOWN_LABEL");

    const unresolved = expectDiagnostics(`|: 1 2@a 3@b :| @grace(4@v, {5 6 @volta(a, b, 1, open=v)})`, "W_UNRESOLVED_ENDPOINT");
    assert(notesOf(unresolved.lowering).filter(note => note.midi === 62 || note.midi === 64).length === 2
        && linesOf(unresolved.layout.attachments.find(a => a.kind === "volta")!).length === 3, "open 未解析时应保留播放并回退闭合");
});
