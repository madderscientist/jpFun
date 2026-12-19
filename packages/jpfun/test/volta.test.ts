import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";

import { getLayoutBounds } from "../src/layout/host.js";
import { compileScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { secondsToScoreTime, scoreTimeToSeconds } from "../src/playback/time.js";
import { assert, attachmentCommands, expectDiagnostic, expectLayoutError, layoutContext, layoutOf, lower, nearly, playedNotes } from "./helpers.js";
/** 用相对 C4 的半音数（C4 记作 1）表示演奏序列，断言失败时比 MIDI 号好读 */
function played(source: string) {
    return playedNotes(compilePlayback(lower(source)))
        .map(note => `${note.midi - 59}@${note.start}`).join(" ");
}

type Layout = ReturnType<typeof layoutOf>;
const houseOf = (layout: Layout, source: string) =>
    layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@volta"))!;
const horizontalsOf = (house: Layout["attachments"][number]) => attachmentCommands(house)
    .filter(command => command.kind === "line")
    .filter(command => nearly(command.y1, command.y2));

test("反复线把段落展开成多遍播放", () => {
    assert(played(`1 ||| 2`) === "1@0 3@1", "终止线只改变样式，不得进入反复播放控制流");
    assert(played(`|: 1 2 :|`) === "1@0 3@1 1@2 3@3", "|: :| 之间的内容应播两遍且演奏时间连续");
    assert(played(`1 :| 2`) === "1@0 1@1 3@2", "没有 |: 时 :| 应回到曲首");
    assert(played(`|: 1 |: 2 :| 3 :|`) === "1@0 3@1 3@2 5@3 3@4 5@5",
        "结束反复线应回到此前最近的开始线，与 MuseScore 的 122323 语义一致");
});

test("房子只在自己那一遍播放，末尾房子天然落在段外", () => {
    assert(played(`|: 1 2@a :| 3@b || @volta(a, a, 1) @volta(b, b, 2)`) === "1@0 3@1 1@2 5@3",
        "第一房子只在第一遍播，第二房子只在第二遍播");
    assert(played(`|: 1 2@a :| 3@b :| 4@c || @volta(a, a, 1) @volta(b, b, 2) @volta(c, c, 3)`)
        === "1@0 3@1 1@2 5@3 1@4 6@5",
        "写几条反复线就是几遍，同一个 |: 被连续的房子共用");

    assert(played(`|: 1 2@a 3@b :| 5@c 6@d | 7 @volta(a, b, 1) @volta(c, d, 2)`)
        === "1@0 3@1 5@2 1@3 8@4 10@5 12@6",
        "区间可以跨多个音，房子之后的内容不得被吹进去");
});

test("每个反复段的遍数各自从第一遍数起", () => {
    assert(played(`|: 1 3@a :| 5@b || |: 2 6@c :| 7@d || @volta(a,a,1) @volta(b,b,2) @volta(c,c,1) @volta(d,d,2)`)
        === "1@0 5@1 1@2 8@3 3@4 10@5 3@6 12@7",
        "后一个反复段的房子不能因为前面已经反复过而被跳过");
    assert(played(`|: 1 :| |: 2 3@a :| 5@b || @volta(a,a,1) @volta(b,b,2)`) === "1@0 1@1 3@2 5@3 3@4 8@5",
        "前置的无房子反复段不得影响后面那段的遍数计数");
});

test("一个房子可以承担多遍", () => {
    assert(played(`|: 1 2@a :| :| 3@b || @volta(a, a, 1, 2) @volta(b, b, 3)`) === "1@0 3@1 1@2 3@3 1@4 5@5",
        "前两遍都应走第一个房子，第三遍才换房子");
    assert(played(`|: 1 2@a :| :| 3@b || @volta(a, a, 2, 1) @volta(b, b, 3)`) === "1@0 3@1 1@2 3@3 1@4 5@5",
        "遍数乱序或重复不改变行为");
    assert(played(`|: 1 2@a :| 3@b || @volta(a, a, 1, 9) @volta(b, b, 2)`) === "1@0 3@1 1@2 5@3",
        "多余的遍数不影响够得着的那些");
    assert(played(`|: 1 2@a :| 3@b || @volta(a, a, 8, 9) @volta(b, b, 2)`) === "1@0 1@1 5@2",
        "遍数一遍都够不着时该房子就不发声，不做扯回来的保底");
});

test("D.C./D.S. 跳回后各反复段只走最后一遍", () => {
    assert(played(`|: 1 2@a :| 3@b $fine || 4 $dc @volta(a,a,1) @volta(b,b,2)`)
        === "1@0 3@1 1@2 5@3 6@4 1@5 5@6",
        "D.C. 后应跳过第一房子、不再反复，进第二房子并在 Fine 收尾");
    assert(played(`|: 1 2@a :| 3@b :| 4@c || 5 $dc @volta(a,a,1) @volta(b,b,2) @volta(c,c,3)`)
        === "1@0 3@1 1@2 5@3 1@4 6@5 8@6 1@7 6@8 8@9",
        "三遍的反复段跳回后直接进第三房子");
    assert(played(`|: 1 $segno 2@a :| 3@b || 5 $ds @volta(a,a,1) @volta(b,b,2)`)
        === "1@0 3@1 1@2 5@3 8@4 5@5 8@6",
        "D.S. 落在反复段中间时同样只走最后一遍");
    assert(played(`1 2@a $dc 3@b || @volta(a,a,1) @volta(b,b,2)`) === "1@0 3@1 1@2 5@3",
        "没有 :| 时 D.C. 本身就是反复，跳回后应进第二房子");
    assert(played(`$segno 1 2@a $ds 3@b || @volta(a,a,1) @volta(b,b,2)`) === "1@0 3@1 1@2 5@3",
        "没有 :| 时 D.S. 同理");
});

test("反复让谱面进度回退，演奏时间继续前进", () => {
    const lowering = lower(`|: 1 2 :|`);
    const plan = compilePlayback(lowering);
    assert(lowering.duration.equals(2) && plan.performanceDuration.equals(4),
        "反复只增加演奏时长，不改变乐谱时长");
    assert(nearly(secondsToScoreTime(plan, 0.5), 1), "第一遍第二拍对应谱面第 1 拍");
    assert(nearly(secondsToScoreTime(plan, 1.0), 0), "跳回后谱面进度应回到段首");
    assert(nearly(secondsToScoreTime(plan, 1.5), 1), "第二遍与第一遍映射到同一段谱面");

    // 点谱面起播应落在第一遍，而不是最后一遍
    assert(nearly(scoreTimeToSeconds(plan, 1), 0.5), "谱面第 1 拍应定位到第一遍");
    for (const score of [0, 0.5, 1, 1.5]) {
        assert(nearly(secondsToScoreTime(plan, scoreTimeToSeconds(plan, score)), score),
            `谱面位置 ${score} 的正反查询应往返自洽`);
    }
    // 第一遍只覆盖到 2 拍，所以它之后的位置得落到第二遍
    const tail = compilePlayback(lower(`|: 1 2 :| 3`));
    assert(nearly(scoreTimeToSeconds(tail, 2), 2), "反复段之后的音符应定位到两遍之后");
});

test("房子按时间列生效，覆盖同一时刻的所有声部", () => {
    // 房子只写在上方声部里，伴奏声部的同时刻内容也跟着被跳过
    const plan = compilePlayback(lower(
        `@stack({|: 1 3@a :| 5@b ||}, {|: 6 7 :| 2 ||}) @volta(a, a, 1) @volta(b, b, 2)`));
    const notes = playedNotes(plan);
    assert(notes.filter(note => note.start.equals(1)).length === 2,
        "第一遍的房子位置上两个声部都应发声");
    const second = notes.filter(note => note.start.compare(2) >= 0);
    assert(second.length === 4, `第二遍应该只剩主体与第二房子共四个音，实际 ${second.length}`);

    // 同一列被两个房子标成互斥的遍数，任一要求跳过即跳过，于是它一遍都轮不上
    const conflict = compilePlayback(lower(
        `|: @stack({1@a}, {5@b}) :| @volta(a, a, 1) @volta(b, b, 2)`));
    assert(playedNotes(conflict).length === 0, "被标成互斥遍数的一列不会发声");
    assert(conflict.diagnostics.some(item => item.code === "W_PLAYBACK_COLUMN_NEVER_PLAYED"),
        "一遍都轮不上的列应报诊断");
});

test("永久跳过的谱面区间定位到下一可达位置", () => {
    const plan = compilePlayback(lower(`1 2@a 3@b 4 @volta(a,b,2)`));
    const next = scoreTimeToSeconds(plan, 3);
    for (const score of [1, 1.5, 2, 2.5]) {
        assert(nearly(scoreTimeToSeconds(plan, score), next),
            `不可达谱面位置 ${score} 应定位到下一段实际播放内容`);
    }
    assert(nearly(secondsToScoreTime(plan, next), 3),
        "从不可达区间定位后应反查到下一可达谱面位置");
});

test("房子按普通音符的完整时值覆盖内部时间列", () => {
    const plan = compilePlayback(lower(
        "@stack({|: 1.@a :| 2}, {|: 3/ 4/ 5/ :| 6}) @volta(a,a,1)"));
    const notes = playedNotes(plan);
    assert(plan.performanceDuration.equals(2.5), "second pass must skip all three half-beat columns");
    assert(notes.map(note => `${note.midi}@${note.start}`).join(" ")
        === "60@0 64@0 65@1/2 67@1 62@3/2 69@3/2",
        "the following events at the endpoint's finish must remain outside the ending");
    assert(notes[0].duration.equals(1.5), "the endpoint note must retain its full duration");
});

test("房子端点顺序不影响多小节区间且不吞掉结束反复线", () => {
    for (const labels of ["a,b", "b,a"]) {
        const plan = compilePlayback(lower(
            `@meter(4,4) |: 1234 | @rest(1)@a | @rest(4)@b :| 5671 | @volta(${labels},1)`));
        assert(plan.performanceDuration.equals(32), "the entire 20-beat ending must play once");
        assert(playedNotes(plan).map(note => note.start.toString()).join(" ")
            === "0 1 2 3 24 25 26 27 28 29 30 31",
            "the repeat and following measure must still execute");
    }
});

test("反复段起点是标记，写进和弦里一样找得到", () => {
    // `|:` 折叠进和弦后不在时间列里，游标要沿宿主上溯才能把它当成跳转目标
    assert(played(`1 @up(3, @bar(3)) 5 :|`) === "1@0 5@1 8@2 5@3 8@4",
        "折叠成员上的反复起点应生效，而不是退回曲首");
    assert(played(`1 @up(3@a,@bar(3)) 5 :| @volta(a,a,2)`) === "1@0 8@1 5@2 8@3",
        "房子首端点与折叠反复起点同列时，应按该起点计算当前遍数");
});

test("括线两端贴在相邻的小节线上", () => {
    const layout = layoutOf(`|: 1 2 | 3@a 4@b :| 5@c 6@d || @volta(a, b, 1) @volta(c, d, 2)`);
    const anchors = layout.hosts
        .filter(host => host.node.ast.toString("").startsWith("@bar"))
        .map(bar => bar.box.x + bar.box.anchor);
    assert(anchors.length === 4, `应有四条小节线，实际 ${anchors.length}`);

    const [first, second] = layout.attachments.map(attachment => {
        const top = attachmentCommands(attachment).find(command => command.kind === "line")!;
        return [top.x1, top.x2];
    });
    // 右沿正压在小节线上，左沿右移一小段让开它；让开多少是可调的视觉参数
    assert(nearly(first[1], anchors[2]) && nearly(second[1], anchors[3]),
        "两个房子的右沿应压在反复线和终止线上");
    const gap = first[0] - anchors[1];
    assert(gap > 0 && gap < anchors[2] - anchors[1],
        "第一房子的左沿应在中间的小节线右侧一小段处");
    assert(nearly(second[0] - anchors[2], gap),
        "第二房子的左沿应让开反复线同样的距离");

    // 两侧都没有小节线时仍按内容取边
    const bare = layoutOf(`1 2 3@a 4@b 5 @volta(a, b, 1)`);
    const line = attachmentCommands(bare.attachments[0]).find(command => command.kind === "line")!;
    const notes = bare.hosts;
    assert(line.x1 > notes[1].box.x + notes[1].box.w && line.x2 < notes[4].box.x,
        "没有相邻小节线时括线只覆盖自己的内容");
});

test("房子标到增时线时完整覆盖延音、按整列跳过其他声部且不自动跨过后续对象", () => {
    const source = `|: 1 2@a 3 -@b :| 5 @volta(a,b,1)`;
    const layout = layoutOf(source);
    const top = attachmentCommands(houseOf(layout, source)).find(c => c.kind === "line")!;
    const bar = layout.hosts.at(-2)!;
    assert(nearly(top.x2, bar.box.x + bar.box.anchor), "the labeled dash must snap to the adjacent repeat bar");
    const plan = compilePlayback(lower(source));
    assert(playedNotes(plan).map(n => n.midi).join() === "60,62,64,60,67" && plan.performanceDuration.equals(6),
        "the second pass must skip the entire ending");

    const stopLayout = layoutOf(`|: 1@a 6 -@b 2 :| @volta(a,b,1)`);
    const stopTop = attachmentCommands(stopLayout.attachments[0]).find(c => c.kind === "line")!;
    assert(nearly(stopTop.x2, stopLayout.hosts.at(-3)!.box.x + stopLayout.hosts.at(-3)!.box.w),
        "the volta must stop at the labeled dash");

    const multiVoice = compilePlayback(lower(`@stack({|: 1 6@a -@b :|}, {|: 3 5 - :|}) @volta(a,b,1)`));
    assert(multiVoice.performanceDuration.equals(4), "all voices must skip the ending on the second pass");
});

test("跨谱面行时逐行补满，只有真正的首尾下折", () => {
    const layout = layoutOf(`|: 1 2 | 3@a @br() 4 @br() 5@b :| 5 5 || @volta(a, b, 1)`);
    const house = layout.attachments[0];
    assert(house.regions.length === 3, `跨三行应各画一段，实际 ${house.regions.length}`);

    const lines = attachmentCommands(house).filter(command => command.kind === "line");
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
    assert(vertical.length === 2,
        `换行断点处不下折，竖线只应有首末两条，实际 ${vertical.length}`);

    // 中间整行空白时没有主体可参照，仍要补上这一段；后声明的房子在这一行也排在外层
    const [inner, outer] = layoutOf(`1@a @br() @br() 2@b @volta(a,b,1) @volta(a,b,1)`).attachments;
    assert(inner.regions.length === 3 && outer.regions.length === 3, "空白行也要补一段");
    assert(inner.regions[1].w > inner.regions[0].w && inner.regions[1].w > inner.regions[2].w,
        "空白中间行仍应回退到完整内容区宽度");
    assert(outer.regions[1].y + outer.regions[1].h <= inner.regions[1].y + 1e-6,
        "the later house must clear the earlier house on a line without hosts");

    // 跨轨的连音线在中间行只挂在一行上，先写的它在这一行与房子按书写顺序避让
    const crossing = layoutOf(`1@a @br() 3@x 4@y @br() @stack(5,6@b) @tie(a,b,height=18px) @volta(x,y,1)`).attachments;
    const tie = crossing.find(item => item.kind === "tie")!.regions.find(region => region.line === 1)!;
    const [roof] = crossing.find(item => item.kind === "volta")!.regions;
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
    assert(house.regions.length === 2, `跨轨端点位于下一行时应画两段，实际 ${house.regions.length}`);
    const lineTop = Math.min(...layout.hosts
        .filter(host => layout.lineOf(host.node) === lastRegion.line)
        .map(host => host.box.y));
    const lastLineTop = horizontalsOf(house).at(-1)!;
    assert(lastLineTop.y1 < lineTop, "跨行房子应画在 voices 全部主体的上方");
    const firstTimedHost = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("2@y"))!;
    assert(nearly(lastLineTop.x1, firstTimedHost.box.x),
        "跨行房子的续行入口应跳过声部名，从本轨首个正时值主体起笔");

    const lowerSource = `1@x

N: @set(fontsize=2em) 2 @set(fontsize=1em) 3
N: 4@y 5

@volta(x,y,1)`;
    const lowerLayout = layoutOf(lowerSource);
    const topHost = lowerLayout.hosts.find(host => host.node.ast.sourceSpan.start === lowerSource.indexOf("2 @set"))!;
    assert(nearly(horizontalsOf(houseOf(lowerLayout, lowerSource)).at(-1)!.x2,
        topHost.box.x + (topHost.ports["body.right"]?.x ?? topHost.box.w)),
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
    assert(nearly(plain, outside), `区间外的高标记不该抬高括线，${plain} vs ${outside}`);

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
        const lines = attachmentCommands(house).filter(command => command.kind === "line");
        return { layout, top: lines[0], hook: lines[1].y2 - lines[1].y1 };
    };
    const middle = inspect("1@a 2 3'''' 4 5@b");
    assert(nearly(getLayoutBounds(middle.layout.hosts[2]).y - middle.top.y1, gap + halfStroke),
        "a tall interior note must clear only the horizontal stroke plus the gap");
    const without = layoutOf("1@a 2 3'''' 4 5@b @br() 6", size);
    assert(nearly(middle.layout.hosts.at(-1)!.box.y - without.hosts.at(-1)!.box.y, gap + 2 * halfStroke),
        "line spacing must reserve only the actual added height, not the hook height");

    for (const [notes, index, args] of [
        ["1''''@a 2 3 4 5@b", 0, "1"],
        ["1@a 2 3 4 5''''@b", 4, "1"],
    ] as const) {
        const ending = inspect(notes, args);
        const host = ending.layout.hosts[index];
        assert(getLayoutBounds(host).y - ending.top.y1 >= ending.hook + gap + halfStroke - 1e-6,
            "a tall endpoint must clear the full vertical hook");
    }
    const open = inspect("1@a 2 3 4 5''''@b", "1,open=b");
    assert(nearly(getLayoutBounds(open.layout.hosts[4]).y - open.top.y1, gap + halfStroke),
        "an open end must clear only the horizontal stroke plus the gap");
    const label = inspect("1@a 2 3'''' 4 5@b", "1,2,3,4,5,6,7,8,9");
    assert(getLayoutBounds(label.layout.hosts[2]).y - label.top.y1 > gap + halfStroke + 1,
        "a long pass label must avoid tall notes underneath its actual width");
});

test("房子画出上方括线、两端下折和遍数标签", () => {
    const layout = layoutOf(`|: 1 2@a :| 3@b || @volta(a, a, 1) @volta(b, b, 2)`);
    assert(layout.attachments.length === 2, `两个房子各产生一条括线，实际 ${layout.attachments.length}`);

    const lines = attachmentCommands(layout.attachments[0]).filter(command => command.kind === "line");
    assert(lines.length === 3, `一条括线由顶线和两个折角组成，实际 ${lines.length}`);
    const [top, left, right] = lines;
    assert(nearly(top.y1, top.y2) && top.x2 > top.x1, "第一条应是水平的顶线");
    assert(nearly(left.x1, left.x2) && left.y2 > left.y1 && nearly(right.x1, right.x2) && right.y2 > right.y1,
        "两端应向下折");
    assert(nearly(left.x1, top.x1) && nearly(right.x1, top.x2), "两个折角应落在顶线两端");

    const labelsOf = (house: Layout["attachments"][number]) =>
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
    const frame = layout.attachments.find(item => item.kind === "box")!.regions[0];
    const house = layout.attachments.find(item => item.kind === "volta")!.regions[0];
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
        const frames = layout.attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
        const [mark] = layout.attachments.find(item => item.kind === "volta" || item.kind === "ottava")!.regions;
        const next = layout.hosts[layout.hosts.length - 1].box;
        for (const frame of frames) {
            assert(mark.x >= frame.x - 1e-6 && mark.x + mark.w <= frame.x + frame.w + 1e-6 && frame.x + frame.w <= next.x + 1e-6,
                `${source}: ${mark.x} ${mark.x + mark.w} ${frame.x} ${frame.x + frame.w} ${next.x}`);
        }
    }
    // 套框：内框连同它报出的标签都在外框之内
    const nested = layoutOf("0 @box({1@a @box({2@b @volta(b,b,1,2)}, padding=5px)}, width=95px, stroke=0px) 3");
    const [inner, outer] = nested.attachments.filter(item => item.kind === "box").map(item => item.regions[0]);
    assert(inner.x + inner.w <= outer.x + outer.w + 1e-6, `${inner.x + inner.w} ${outer.x + outer.w}`);
    expectLayoutError("0 @box({1@a @volta(a,a,1,2,3,4)}, width=30px, stroke=0px) 3", "E_BOX_WIDTH_TOO_SMALL");
    // 不画的标号（复合体自己排列的成员不占列）不撑开框，也不撑开复合体
    for (const mark of ["@volta(a,a,1,2)", "@ottava(a,a,2)"]) {
        const box = (source: string) => layoutOf(source).attachments.find(item => item.kind === "box")!.regions[0];
        const plain = box("@up(@box({1@a}, padding=5px), 4)");
        assert(nearly(box(`@up(@box({1@a ${mark}}, padding=5px), 4)`).w, plain.w), mark);
    }
});
test("跨列括线的标号落在两端钩的内沿之间", () => {
    for (const source of [
        "1@a 2@b @volta(a,b,1,2,3,4)", "1@a 2@b | @volta(b,a,1,2,3,4,5,6)", "@set(fontsize=3.2px) 1@a 2@b @volta(a,b,1,2)",
        "@tuplet({1 2//////////},2)", "1@a 2@b @set(fontsize=48px) @ottava(a,b,2)",
    ]) {
        const commands = attachmentCommands(layoutOf(source).attachments.find(item => ["volta", "tuplet", "ottava"].includes(item.kind!))!);
        const text = commands.find(command => command.kind === "text")!;
        const hooks = commands.flatMap(command => command.kind === "line" && command.x1 === command.x2 ? [{ x: command.x1, half: (command.style?.strokeWidth ?? 1) / 2 }] : []);
        if (text.kind !== "text") continue;
        const w = layoutContext.textMeasurer.measureText(text.text, text.style).w;
        const left = text.style.textAlign === "center" ? text.x - w / 2 : text.x;
        const end = hooks.reduce((a, b) => a.x > b.x ? a : b);
        assert(left + w <= end.x - end.half + 1e-6, `${source}: ${left + w} ${end.x - end.half}`);
        const start = hooks.reduce((a, b) => a.x < b.x ? a : b);
        if (hooks.length > 1) assert(left >= start.x + start.half - 1e-6, `${source}: ${left} ${start.x + start.half}`);
    }
});
test("倚音块里的反复房子照常绘制", () => {
    const houses = layoutOf(`@grace(1, {2@a 3@b @volta(a,b,1)})`).attachments.filter(item => item.kind === "volta").flatMap(item => item.regions);
    assert(houses.length === 1 && houses[0].w > 0, "块内的房子必须画出");
});

test("开放房子和跨行首段的左钩与编号不掉进左小节线空隙，并与相邻闭合房子齐平", () => {
    const clearance = (source: string) => {
        const layout = layoutOf(source);
        const bar = layout.hosts[0];
        const house = houseOf(layout, source);
        const lines = attachmentCommands(house).filter(command => command.kind === "line");
        const top = lines.find(line => nearly(line.y1, line.y2))!;
        const left = lines.find(line => nearly(line.x1, line.x2))!;
        return { barTop: bar.box.y, topY: top.y1, hookBottom: left.y2, lineCount: lines.length };
    };
    const closed = clearance(`| 1@a 23| 123@b @volta(a,b,1)`);
    const open = clearance(`| 1@a 23| 123@b @volta(a,b,1,open=b)`);
    assert(open.lineCount === 2, "开放房子不得画右侧竖钩");
    assert(open.hookBottom < open.barTop, "开放房子左竖钩必须高于左侧小节线顶部");
    assert(nearly(open.barTop - open.topY, closed.barTop - closed.topY),
        `开放房子与闭合房子的最小高度应一致，${open.barTop - open.topY} vs ${closed.barTop - closed.topY}`);

    const cross = clearance(`| 1@a 2 3 | @br() 1 2 3@b | @volta(a,b,1)`);
    assert(cross.hookBottom < cross.barTop && nearly(cross.barTop - cross.topY, closed.barTop - closed.topY),
        "跨行闭合房子的首段同样不得下坠");

    // 跨行开放房子的末行与跨三行房子的中间行同样保持闭合时的最小高度
    const crossClosed = layoutOf(`| 1@a 2 3 | @br() 1@c 2 3@b | @volta(a,b,1)`);
    const crossOpen = layoutOf(`| 1@a 2 3 | @br() 1@c 2 3@b | @volta(a,b,1,open=b)`);
    const barGap = (layout: Layout, line: number) => {
        const bar = layout.hosts.filter(host => layout.lineOf(host.node) === line).at(-1)!;
        return bar.box.y - horizontalsOf(layout.attachments[0])[line].y1;
    };
    assert(nearly(barGap(crossOpen, 1), barGap(crossClosed, 1)),
        `跨行开放房子的第二行高度应与闭合房子一致，${barGap(crossOpen, 1)} vs ${barGap(crossClosed, 1)}`);
    const threeLines = layoutOf(`| 1@a 2 | @br() 3 4 | @br() 5 6@b | @volta(a,b,1)`);
    assert(nearly(barGap(threeLines, 1), barGap(threeLines, 2)),
        `跨三行房子的中间行不应塌陷，${barGap(threeLines, 1)} vs ${barGap(threeLines, 2)}`);

    const pair = layoutOf(`|: 1 2 | 3@a 4@b :| 5@c 6@d | 7 @volta(a,b,1) @volta(c,d,2,open=d)`);
    const [first, second] = pair.attachments.map(house => horizontalsOf(house)[0].y1);
    assert(nearly(first, second), `相邻的一二房括线高度应对齐且不得叠放，${first} vs ${second}`);

    // 区间外的超大元素、下轨超大字号或小节线不抬高顶轨房子；跨行后顶轨字号变大时开放末段仍与闭合齐平
    const withOutside = layoutOf(`@text("BIG", size=48px) | 1@a 2@b @volta(a,b,1,open=b)`);
    const outBar = withOutside.hosts[1];
    const outTop = horizontalsOf(houseOf(withOutside, `@text("BIG", size=48px) | 1@a 2@b @volta(a,b,1,open=b)`))[0].y1;
    assert(nearly(outBar.box.y - outTop, open.barTop - open.topY), "区间外的大字号文本不得抬高开放房子");

    const topClearance = (source: string) => {
        const layout = layoutOf(source);
        const topNote = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("1@a"))!;
        return topNote.box.y + topNote.box.visualAxis - horizontalsOf(houseOf(layout, source))[0].y1;
    };
    const normalStack = topClearance(`N: | 1@a 2@b |\nN: { | 3 4 | }\n\n@volta(a,b,1,open=b)`);
    const bigLowerStack = topClearance(`N: | 1@a 2@b |\nN: { @set(fontsize=48px) | 3 4 @bar(0, 90px) }\n\n@volta(a,b,1,open=b)`);
    assert(nearly(normalStack, bigLowerStack), `下轨放大不得把顶轨房子顶高，${normalStack} vs ${bigLowerStack}`);

    const growClosed = layoutOf(`| 1@a 2 | @br() @set(fontsize=48px) 3 4@b | @volta(a,b,1)`);
    const growOpen = layoutOf(`| 1@a 2 | @br() @set(fontsize=48px) 3 4@b | @volta(a,b,1,open=b)`);
    assert(nearly(barGap(growOpen, 1), barGap(growClosed, 1)),
        `跨行后顶轨字号变大时开放末段高度应与闭合一致，${barGap(growOpen, 1)} vs ${barGap(growClosed, 1)}`);
});

test("open 标签可截短开放房子的视觉终点而不改变播放区间", () => {
    const source = `|: 1 2 | 3@a 4@v | 5 6 @br() 7 1'@b :| 2' 3' || @volta(a, b, 1, open=v)`;
    assert(played(source) === "1@0 3@1 5@2 6@3 8@4 10@5 12@6 13@7 1@8 3@9 15@10 17@11",
        "截短绘制后，第二遍仍须跳过完整的 a..b 区间");
    const layout = layoutOf(source);
    const house = houseOf(layout, source);
    assert(house.regions.length === 1, "open=v 落在首行时，不得再把括线延伸到后续行");
    const lines = attachmentCommands(house).filter(command => command.kind === "line");
    assert(lines.length === 2, "指定 open 标签时只画顶线和左竖钩");
    const barAfterV = layout.hosts.find(host => host.node.ast.sourceSpan.start === source.indexOf("| 5"))!;
    assert(nearly(lines[0].x2, barAfterV.box.x + barAfterV.box.anchor),
        "open 标签紧邻小节线时，括线右端应贴齐该小节线");

    // 逆序端点、半小节截断与单音短檐
    const midSource = `| 1@a 2@v 3 4 | 5 6@b | @volta(b, a, 1, open=v)`;
    const midLayout = layoutOf(midSource);
    const midTop = horizontalsOf(houseOf(midLayout, midSource))[0];
    const vHost = midLayout.hosts.find(host => host.node.ast.sourceSpan.start === midSource.indexOf("2@v"))!;
    assert(nearly(midTop.x2, vHost.box.x + (vHost.ports["body.right"]?.x ?? vHost.box.w)),
        "open 指向小节内音符时应止于该音符右沿，且兼容逆序的 from/to");

    const stubSource = `| 1@a 2 3 4@b | @volta(a, b, 2, open=a)`;
    const stubLayout = layoutOf(stubSource);
    const stubLines = attachmentCommands(houseOf(stubLayout, stubSource)).filter(command => command.kind === "line");
    const aHost = stubLayout.hosts[1];
    assert(stubLines.length === 2 && nearly(stubLines[0].x2, aHost.box.x + (aHost.ports["body.right"]?.x ?? aHost.box.w)),
        "open=a 应画出只罩住首音的开放短檐");

    // open 允许超出 to 仅延长视觉括线，播放仍只按 from..to；但 open 落在起点之前报错
    const beyondSource = `|: 1 | 2@a 3@b :| 4 5@v | @volta(a, b, 1, open=v)`;
    assert(played(beyondSource) === "1@0 3@1 5@2 1@3 6@4 8@5", "open 超出 to 不得改变播放区间");
    const beyondLayout = layoutOf(beyondSource);
    const beyondTop = horizontalsOf(houseOf(beyondLayout, beyondSource))[0];
    const barAfterBeyond = beyondLayout.hosts.at(-1)!;
    assert(nearly(beyondTop.x2, barAfterBeyond.box.x + barAfterBeyond.box.anchor), "open 超出 to 时括线应延伸到 open 处");
    for (const invalid of [
        `1@x 2@a 3@b @volta(a, b, 1, open=x)`,
        `1@x 2@a 3@b @volta(b, a, 1, open=x)`,
        `1@x @br() 2@a 3@b @volta(a, b, 1, open=x)`,
        `@grace(1, {2@x 3@a 4@b @volta(a, b, 1, open=x)})`,
    ]) {
        expectLayoutError(invalid, "E_VOLTA_INVALID_OPEN");
    }

    // 具名空值 open= 覆盖先前的 open=b 并恢复闭合；无效 open 标签在非严格模式下警告并回退闭合（严格模式报错）
    const resetVolta = attachmentCommands(layoutOf(`1@a 2@b @volta(a, b, 1, open=b, open=)`).attachments[0])
        .filter(command => command.kind === "line");
    assert(resetVolta.length === 3, "open= 应覆盖先前的 open=b 并恢复闭合房子");
    const bad = compileScore(`|: 1 2@a :| 3@b @volta(a, b, 1, open=missing)`);
    deepStrictEqual(bad.diagnostics.map(d => d.code), ["W_UNKNOWN_LABEL"]);
    const badLines = attachmentCommands(bad.layout.attachments.find(a => a.kind === "volta")!)
        .filter(command => command.kind === "line");
    assert(badLines.length === 3, "非严格模式下无效 open 标签应回退为闭合房子");
    expectDiagnostic(() => compileScore(`@set(strict=true) 1@a 2@b @volta(a, b, 1, open=missing)`), "E_UNKNOWN_LABEL");

    // open 在 lowering 期找不到对应节点时仅报警并退回闭合，不得丢弃整条房子的播放控制流
    const unresolvedOpen = compileScore(`|: 1 2@a 3@b :| @grace(4@v, {5 6 @volta(a, b, 1, open=v)})`);
    deepStrictEqual(unresolvedOpen.diagnostics.map(d => d.code), ["W_UNRESOLVED_ENDPOINT"]);
    assert(playedNotes(compilePlayback(unresolvedOpen.lowering)).filter(note => note.midi === 62 || note.midi === 64).length === 2,
        "第二遍仍须跳过第一房子，不得因 open 解析失败丢失播放控制流");
    assert(attachmentCommands(unresolvedOpen.layout.attachments.find(a => a.kind === "volta")!)
        .filter(command => command.kind === "line").length === 3, "open 缺失时应回退为闭合房子");
});