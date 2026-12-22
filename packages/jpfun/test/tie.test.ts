import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { sizeOf, type TemporalNodeBase } from "../src/functions/temporal.js";
import type { LoweringContent } from "../src/lowering/types.js";
import type { PlacedAttachment } from "../src/layout/types.js";
import { compileScore } from "../src/pipeline.js";
import type { PathCommand } from "../src/render/types.js";
import { compilePlayback } from "../src/playback/compile.js";
import { assert, attachmentCommands, commandsOfKind, compileValid, createLowering, expectCompileError, expectDiagnostic, expectLoweringError, layoutOf, lower, nearly, parse, playedNotes, recordCommands } from "./helpers.js";

type Composite = TemporalNodeBase & {
    members: readonly TemporalNodeBase[];
    host: TemporalNodeBase;
    graces: readonly TemporalNodeBase[];
};
type PathDraw = Extract<ReturnType<typeof attachmentCommands>[number], { kind: "path" }>;

const tiePaths = (attachment: PlacedAttachment) =>
    attachmentCommands(attachment).filter((command): command is PathDraw => command.kind === "path");

/** 连音线路径的起点（首个 M 指令） */
function startOf(path: PathDraw | undefined) {
    const start = path?.commands[0];
    if (start?.op !== "M") throw new Error("expected tie path to start with M");
    return start;
}

/** 两个控制点同高的三次贝塞尔，实际弧高是抬高的 3/4 */
function tieApexHeight(path: { commands: readonly PathCommand[] }) {
    const [start, outer] = path.commands;
    if (start.op !== "M" || outer.op !== "C") throw new Error("unexpected tie path shape");
    return (start.y - outer.cy1) * 0.75;
}

const opsOf = (path: { commands: readonly PathCommand[] }) =>
    path.commands.map(command => command.op).join(",");

test("增时线参与显式及默认连音端点，但不合并播放音符", () => {
    for (const source of [
        `1 -@a 1@b @tie(a,b)`,
        `1@a -@b 1 @tie(a,b)`,
        `1 1 - @tie()`,
        `1 - 1 @tie()`,
    ]) {
        const layout = layoutOf(source);
        const start = source.startsWith("1@a") ? layout.hosts[0] : layout.hosts[1];
        assert(nearly(startOf(tiePaths(layout.attachments[0])[0]).x, start.box.x + (start.ports["tie.top"]?.x ?? start.box.w / 2)),
            "default endpoints must include the recent dash instead of skipping it");
        const plan = compilePlayback(lower(source));
        const notes = playedNotes(plan);
        assert(notes.length === 2 && notes[0].midi === 60 && notes[1].midi === 60
            && notes[0].duration.clone().add(notes[1].duration).equals(3)
            && notes[1].start.equals(notes[0].duration),
        "a tie involving a dash must leave two separately articulated notes");
    }
});

test("连音线弧高支持自动跨度缩放、显式长度、作用域继承与跨行固定高度", () => {
    const smallTiePath = commandsOfKind(`1@a 2@b @tie(a,b,height=0.5em)`, "path", 20)[0];
    const largeTiePath = commandsOfKind(`1@a 2@b @tie(a,b,height=0.5em)`, "path", 40)[0];
    assert(nearly(tieApexHeight(largeTiePath), tieApexHeight(smallTiePath) * 2), "tie geometry scales with fontSize");
    assert(nearly(tieApexHeight(commandsOfKind(`1@a 2@b @tie(a,b,height=10px)`, "path")[0]), 10), "fixed length height");

    const autoPaths = commandsOfKind("1@a 2@b 3 4 5 6 7 1@c @tie(a,b,c)", "path", 20);
    assert(tieApexHeight(autoPaths[0]) < tieApexHeight(autoPaths[1]) && tieApexHeight(autoPaths[1]) < 20,
        "automatic height grows monotonically with span within its asymptotic cap");
    const [graceTiePath] = tiePaths(layoutOf("{1@a 2 3 4 5 6 7 1@b @tie(a,b)}>3", 20).attachments[0]);
    const [graceTieLarge] = tiePaths(layoutOf("{1@a 2 3 4 5 6 7 1@b @tie(a,b)}>3", 40).attachments[0]);
    assert(nearly(tieApexHeight(graceTieLarge), tieApexHeight(graceTiePath) * 2) && tieApexHeight(graceTiePath) < tieApexHeight(autoPaths[1]),
        "grace tie automatic height scales with endpoint font size");
    deepStrictEqual(commandsOfKind("1@a 2@b @tie(a,b,height=0)", "path"), commandsOfKind("1@a 2@b @tie(a,b)", "path"));

    const crossAuto = commandsOfKind("1@a @br() 2@b @tie(a,b)", "path", 20);
    const crossFixed = commandsOfKind("1@a @br() 2@b @tie(a,b,height=0.45em)", "path", 20);
    deepStrictEqual(crossAuto, crossFixed, "cross-line automatic height uses 0.45em");

    const inheritedSource = "@set(tie.height=2em, tie.level=0.5em) 1@a 2@b @tie(a,b)";
    const inherited = compileValid(inheritedSource);
    strictEqual(inherited.ast.content.at(-1)!.toString(inheritedSource), "@tie(a, b, height=36px, level=9px)");
    assert(compileScore("1@a 2@b @tie(a,b,height=bad)").diagnostics.some(d => d.code === "E_EXPR_SYNTAX"), "invalid length");
});

test("弧顶恰在较高端点上方 height；level 拉平同行同轨连续端点，默认关闭", () => {
    // 两端不等高时弧顶不在 t=1/2，密集采样外缘求最小 y
    const arcsOf = (source: string) => tiePaths(layoutOf(source, 20).attachments[0]).map(path => {
        const [start, outer] = path.commands;
        if (start.op !== "M" || outer.op !== "C") throw new Error("expected tie arc");
        const at = (t: number) => (1 - t) ** 3 * start.y + 3 * (1 - t) ** 2 * t * outer.cy1 + 3 * (1 - t) * t * t * outer.cy2 + t ** 3 * outer.y;
        return { start: start.y, end: outer.y, top: Math.min(...Array.from({ length: 10001 }, (_, i) => at(i / 10000))) };
    });

    // 四个点的高差约为弧高的 3.7 倍，弧线仍拱起而非退化成斜线
    for (const source of ["2@a 1''@b @tie(a,b,height=5px)", "1''''@a 2@b @tie(a,b,height=5px)"]) {
        const [arc] = arcsOf(source);
        assert(nearly(arc.top, Math.min(arc.start, arc.end) - 5), `${source}: apex must sit height above the higher endpoint`);
    }

    const [raw] = arcsOf("1'@a 2@b @tie(a,b)");
    assert(nearly(raw.end - raw.start, 20 * 0.23), "leveling is off by default");
    // 0.23em 恰为一个八度点造成的高差；弧顶不变，行位置也就不受影响
    const [leveled] = arcsOf("1'@a 2@b @tie(a,b,level=0.23em)");
    assert(nearly(leveled.end, raw.start) && nearly(leveled.top, raw.top), "one octave dot is leveled without moving the apex");
    // 相邻两对各差一个点，但整段超出阈值，都不拉平
    const [left, right] = arcsOf("1''@a 1'@b 2@c @tie(a,b,c,level=0.23em)");
    assert(left.end > left.start && right.end > right.start, "a same-line chain is judged as a whole");
});

test("ties leave a small font-relative gap above upper octave dots", () => {
    const tieAndDots = (source: string) => {
        const layout = layoutOf(source, 20);
        const start = startOf(tiePaths(layout.attachments[0])[0]);
        const dots = recordCommands(layout).filter(command => command.kind === "circle").filter(dot => nearly(dot.cx, start.x));
        return { start, dots };
    };
    const single = tieAndDots("1'@a 2'@b @tie(a,b)");
    const dots = single.dots.filter(dot => dot.cy > single.start.y);
    assert(dots.length > 0 && nearly(Math.min(...dots.map(dot => dot.cy - dot.r)) - single.start.y, 2),
        "the tie endpoint must stay 0.1em above the uppermost dot");

    const chord = tieAndDots("2@x ^3, 2@y ^3, @tie(x,y)");
    assert(chord.dots.length === 1 && chord.start.y - (chord.dots[0].cy + chord.dots[0].r) > 20 * 0.3,
        "heightening a tied lower chord member must push the upper member's lower octave dot clear of the tie arc");
});

test("同轨连音线上方留空按显式弧高估算，同一端点取各连音线的最大值", () => {
    const measure = (source: string) => {
        const layout = layoutOf(source, 20);
        const upper = layout.hostOf((layout.hosts[0].node as Composite).members[1])!;
        const path = tiePaths(layout.attachments[0])[0];
        return { upper: { right: upper.box.x + upper.box.w, bottom: upper.box.y + upper.box.h }, path };
    };
    const gap = (source: string) => {
        const { upper, path } = measure(source);
        return startOf(path).y - upper.bottom;
    };
    const auto = gap("2@x ^3, 2@y ^3, @tie(x,y)");
    const tall = gap("2@x ^3, 2@y ^3, @tie(x,y,height=1em)");
    assert(tall > auto + 4, `显式 1em 弧高应比自动弧高预留更多空间: ${tall} vs ${auto}`);
    assert(nearly(gap("2@x ^3, 2@y ^3, @tie(x,y) @tie(x,y,height=1em)"), tall)
        && nearly(gap("2@x ^3, 2@y ^3, @tie(x,y,height=1em) @tie(x,y)"), tall),
    "同一端点上的多条连音线应按最大弧高留空，与书写顺序无关");

    // 跨度不小于参考跨度 2.5em 时，弧线外缘经过上方成员的水平范围内不得穿入该成员
    const { upper, path: { commands: [start, outer] } } = measure("2@x ^3, 4 2@y ^3, @tie(x,y,height=1em)");
    assert(start.op === "M" && outer.op === "C", "unexpected tie path shape");
    for (let i = 0; i <= 100; i++) {
        const t = i / 100, s = 1 - t;
        const x = s ** 3 * start.x + 3 * s * s * t * outer.cx1 + 3 * s * t * t * outer.cx2 + t ** 3 * outer.x;
        const y = s ** 3 * start.y + 3 * s * s * t * outer.cy1 + 3 * s * t * t * outer.cy2 + t ** 3 * outer.y;
        if (x <= upper.right) assert(y >= upper.bottom - 1e-6, `弧线在 x=${x} 处穿入上方成员: ${y} < ${upper.bottom}`);
    }
});

test("up/grace 成员上的标签连接该成员，整体之后的标签连接整个 up 或穿透到 grace 宿主", () => {
    const tieStart = (source: string) => {
        const layout = layoutOf(source);
        const portOf = (node: TemporalNodeBase) => {
            const object = layout.hostOf(node)!;
            return {
                x: object.box.x + (object.ports["tie.top"]?.x ?? object.box.anchor),
                y: object.box.y + (object.ports["tie.top"]?.y ?? 0),
            };
        };
        return { start: startOf(tiePaths(layout.attachments[0])[0]), node: layout.hosts[0].node as Composite, portOf };
    };

    const memberTie = tieStart(`{1@x}^{@1(C4)} 2@y @tie(x,y)`);
    assert(nearly(memberTie.start.y, memberTie.portOf(memberTie.node.members[0]).y)
        && !nearly(memberTie.start.y, memberTie.portOf(memberTie.node).y),
        "a tie from an up member label must use that member's own top port");
    const chordTie = tieStart(`{1^@1(C4)}@x 2@y @tie(x,y)`);
    assert(nearly(chordTie.start.y, chordTie.portOf(chordTie.node).y)
        && !nearly(chordTie.start.y, chordTie.portOf(chordTie.node.members[0]).y),
        "a tie from an up label must use the whole chord's top port");

    const graceTie = tieStart(`@grace({1},{2@x}) 3@y @tie(x,y)`);
    const gracePort = graceTie.portOf(graceTie.node.graces[0]);
    assert(nearly(graceTie.start.x, gracePort.x) && nearly(graceTie.start.y, gracePort.y),
        "a label on a grace member must use that member's own port");
    const hostTie = tieStart(`@grace({1},{2})@x 3@y @tie(x,y)`);
    const hostPort = hostTie.portOf(hostTie.node.host);
    assert(nearly(hostTie.start.x, hostPort.x) && nearly(hostTie.start.y, hostPort.y)
        && !nearly(hostTie.start.y, hostTie.portOf(hostTie.node.graces[0]).y),
    "a label after grace must delegate to the host's labelable node");
});

test("跨系统连音线按首、中、尾分段绘制", () => {
    const twoLines = layoutOf(`1@a @br() 2@b @tie(a,b)`);
    assert(twoLines.hosts[0].box.y > 0, "the first tie segment must push its note row down");
    // 首段升起、伸到右缘后折回；中段是一整条横带；尾段从左缘进入、落下后折回
    deepStrictEqual(tiePaths(twoLines.attachments[0]).map(opsOf), ["M,Q,L,L,L,Q,Z", "M,L,Q,Q,L,Z"]);
    deepStrictEqual(commandsOfKind(`1@a @br() 2 @br() 3@b @tie(a,b)`, "path").map(opsOf),
        ["M,Q,L,L,L,Q,Z", "M,L,L,L,Z", "M,L,Q,Q,L,Z"]);

    const emptyMiddle = layoutOf(`1@a @br() @br() 2@b @tie(a,b)`);
    const emptyMiddlePaths = tiePaths(emptyMiddle.attachments[0]);
    assert(emptyMiddle.lineCount === 3 && emptyMiddlePaths.length === 3,
        "a tie spanning br(2) must preserve its empty middle system and still emit three segments");
    assert(emptyMiddlePaths[1].commands.every(command => command.op === "Z" || command.y > 0),
        "an attachment-only middle system must receive a final positive visual-axis position");
});

test("短行跨行连音线的首尾段最短时只有起落弧", () => {
    const layout = layoutOf(`3@x

4@tie()`);
    const firstLineRight = Math.max(...layout.hosts
        .filter(object => layout.lineOf(object.node) === 0)
        .map(object => object.box.x + object.box.w));
    const curveWidth = sizeOf(layout.hosts[0].node) * 0.45 * 1.2;
    const [opening, closing] = [0, 1].map(line => layout.attachments[0].regions.find(region => region.line === line));
    assert(opening && opening.x + opening.w >= firstLineRight,
        "a short opening tie segment must cover its system's actual content edge");
    assert(nearly(opening.w, curveWidth) && closing && nearly(closing.w, curveWidth),
        "short opening/closing tie segments must be exactly one rising/falling curve wide");

    const [openingPath, closingPath] = tiePaths(layout.attachments[0]);
    const [, openingCurve, openingLine] = openingPath.commands;
    assert(openingCurve.op === "Q" && openingLine.op === "L" && nearly(openingCurve.x, openingLine.x),
        "the shortest opening segment must have no horizontal line");
    const [closingStart, closingLine] = closingPath.commands;
    assert(closingStart.op === "M" && closingLine.op === "L" && nearly(closingStart.x, closingLine.x),
        "the shortest closing segment must have no horizontal line");
});

test("进入多声部系统的连音线尾段从大括号右侧、中段端点从该 Track 首音开始", () => {
    const closingStart = (source: string) => {
        const layout = layoutOf(source);
        const tie = layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@tie"));
        assert(tie, "the sample must create a tie");
        return { layout, start: startOf(tiePaths(tie).at(-1)) };
    };
    const braced = closingStart(`1@a @br()\n@voices(@voice({2@b 3}, A), @voice({4 5}, B))\n@tie(a,b)`);
    const brace = braced.layout.attachments.find(attachment => attachment.layer === "background");
    assert(brace && braced.start.x >= brace.regions[0].x + brace.regions[0].w,
        "the closing tie segment must not pass through the voices brace");

    const source = `3@x\n\nN: 44@tie(x)\nN: 3`;
    const midTrack = closingStart(source);
    const firstFour = midTrack.layout.hosts.find(object => object.node.ast.sourceSpan.start === source.indexOf("44"));
    assert(firstFour && nearly(midTrack.start.x, firstFour.box.x),
        "the closing tie segment must start at the target track's leftmost note edge");
});

test("连音线可以跨行与跨轨，首尾弧从端点固定抬高", () => {
    const closingPath = tiePaths(layoutOf(`@set(tie.height=0.5em) 1@x\n\n@up(3,4) 5@y @tie(x,y)`).attachments[0]).at(-1)!;
    const closingPlateau = closingPath.commands[2];
    assert(closingPlateau.op === "Q" && nearly(closingPlateau.y - startOf(closingPath).y, 9),
        "a closing tie plateau must be exactly one configured height above its endpoint");

    const [openingPath] = tiePaths(layoutOf(`@set(tie.height=0.5em) @up(3,4) 5@x @br() 1@y @tie(x,y)`).attachments[0]);
    const openingPlateau = openingPath.commands[1];
    assert(openingPlateau.op === "Q" && nearly(startOf(openingPath).y - openingPlateau.y, 9),
        "an opening tie plateau must be exactly one configured height above its endpoint");

    const compactCrossTrackTie = layoutOf(`
@page(width=200px,height=150px,top=10px,bottom=10px,left=10px,right=10px)
@stack({1@a 2},{3 4@b}) @tie(a,b,height=60px)
`);
    const compactTieBox = compactCrossTrackTie.attachments[0].regions[0];
    assert(compactCrossTrackTie.pages.length === 1 && compactTieBox.y >= 10 - 1e-6 && compactTieBox.y + compactTieBox.h <= 140 + 1e-6,
        "a cross-track tie must not duplicate its height across tracks and must stay inside the page content area");

    // 逆序端点的弧途经另一端点所在的行，那一行同时有别的轨上的落弧与途经的水平段
    const reversed = layoutOf("1@a @br() @stack(2,3@b) @br() 4@c @tie(a,c,b)").attachments[0].regions;
    assert(reversed.filter(region => region.line === 1).length === 2, "途经行同时画出水平段与落弧");
});

test("跨轨连音线在两轨的公共框架里测量，不撑开两条轨之间的间距", () => {
    // 弧的下半截经过另一条轨；在公共框架里测量时两轨的相对位置已定，弧只撑开整体外沿
    const measure = (source: string) => {
        const [lower, upper] = layoutOf(source).hosts;
        return { gap: lower.box.y - upper.box.y, top: upper.box.y };
    };
    const plain = measure(`@stack({1@a},{2@b})`);
    const shortTied = measure(`@stack({1@a},{2@b}) @tie(a,b)`);
    const tied = measure(`@stack({1@a},{2@b}) @tie(a,b,height=60px)`);
    assert(nearly(shortTied.gap, tied.gap), `a cross-track tie must not widen the branch gap: ${shortTied.gap} -> ${tied.gap}`);
    assert(tied.top - plain.top > 40, "a cross-track tie must still reserve its own height above the upper track");
});

test("跨行中段从前一条线的上沿抬高指定弧高，折返时也一样", () => {
    const notes = "@set(tie.height=8px) 1@a 2@b @br() 3 -@f 4 @br() 1@c 2@d";
    for (const marks of ["@tie(a,c) @tie(b,d)", "@tie(a,c,b)", "@tie(f,d,a)", "@ottava(a,c,1) @tie(a,c)"]) {
        const { hosts, lineOf, attachments } = layoutOf(`${notes} ${marks}`);
        const bands = attachments.flatMap(a => a.regions.filter(r => r.line === 1));
        assert(bands.length === 2 && nearly(bands[0].y - bands[1].y, 8), marks);
        if (attachments[0].kind === "tie") assert(nearly(hosts.find(h => lineOf(h.node) === 1)!.box.y - bands[0].y, 8), marks);
    }
});

test("跨越空谱面行的连音线只占自己的带宽", () => {
    // 空行没有主体可以让出下半截，此时整段弧带就是它自己的全部占用
    const middle = layoutOf(`@set(br.gap=0px) 1@a @br() @br() @br() 2@b @tie(a,b)`).attachments[0].regions
        .filter(region => region.line === 1 || region.line === 2)
        .sort((left, right) => left.y - right.y);
    assert(middle.length === 2 && nearly(middle[1].y - middle[0].y, middle[0].h),
        "a tie crossing empty systems must draw one band per system and reserve only that band");

    // 起点轨在中间行没有内容时，水平段挂到有内容的上级轨之上
    const absent = layoutOf(`@stack(1,2@a) @br(gap=0px) 3 @br() 4@b @tie(a,b)`);
    const band = absent.attachments[0].regions.find(region => region.line === 1)!;
    const note = absent.hosts.find(host => absent.lineOf(host.node) === 1)!;
    assert(band.y + band.h <= note.box.y + 1e-6, "the continuation must hang above the middle system's content");
});

test("跨行连音线经过无自身主体的多声部或叠排中间行时排在子树和先画的附件之上", () => {
    const tieOn = (layout: ReturnType<typeof layoutOf>, line = 1) =>
        layout.attachments.find(a => a.kind === "tie")!.regions.find(r => r.line === line)!;
    const notesOn = (layout: ReturnType<typeof layoutOf>, line = 1) =>
        layout.hosts.filter(host => layout.lineOf(host.node) === line && !host.node.T.isZero());

    // 多声部中间行与单声部间距一致；空宿主 @stack 避让子轨；嵌套无名占位不算自身主体
    const gap = (source: string) => {
        const layout = layoutOf(source);
        return Math.min(...notesOn(layout).map(h => h.box.y)) - (tieOn(layout).y + tieOn(layout).h);
    };
    assert(nearly(gap(`N: 1 2 3@a\n\nN: 4\nN: 5\n\nN: 4@b @tie(a,b)`), gap(`N: 1 2 3@a\n\nN: 4\n\nN: 4@b @tie(a,b)`)), "多声部中间行间距应与单声部一致");
    assert(gap(`1@a @br() @stack({},4) @br() 7@b @tie(a,b)`) > 1e-6, "空宿主 @stack 应避让子轨");

    const relAxes = (source: string, line: number) => {
        const ys = notesOn(layoutOf(source), line).map(h => h.box.y + h.box.visualAxis);
        return ys.map(y => y - ys[0]);
    };
    const nestedPlain = relAxes(`@voices(@voice(@voices(@voice(4),@voice(5))),@voice(3))`, 0);
    const nestedTied = relAxes(`@voices(@voice(1@a),@voice(2)) @br() @voices(@voice(@voices(@voice(4),@voice(5))),@voice(3)) @br() @voices(@voice(6@b),@voice(7)) @tie(a,b)`, 1);
    assert(nestedPlain.length === nestedTied.length && nestedPlain.every((y, i) => nearly(y, nestedTied[i])), "嵌套无名占位不应推离声部轴");

    // 空行也给每条延续线留位，放不下时正常分页
    for (const [source, pages] of [
        ["@page(width=250px,height=110px,top=10px,bottom=10px,left=10px,right=10px) 1@a 2@c @br() @br() 3@d 4@b", 2],
        ["1@a 2@c @br() @voices(@voice(4),@voice(5)) @br() 3@d 4@b", 1],
    ] as const) {
        const layout = layoutOf(`${source} @tie(a,b) @tie(c,d)`);
        const [first, second] = layout.attachments.filter(a => a.kind === "tie").map(a => a.regions.find(r => r.line === 1)!);
        assert(second.y + second.h < first.y, "同一中间行能看见两条独立的延续线");
        strictEqual(layout.pages.length, pages);
    }
    const prefixOnly = layoutOf(`1@a @br() @voices(@voice({}),@voice({})) @br() 2@b @tie(a,b)`);
    const prefixTie = tieOn(prefixOnly), brace = prefixOnly.attachments.find(a => a.kind === "voices")!.regions.find(r => r.line === 1)!;
    assert(nearly(prefixTie.w, 0) && prefixTie.x >= brace.x + brace.w - 1e-6, "纯前缀行不得压在连谱号上");
    for (const [kind, source] of [
        ["tie", `1@a @br() @voices(@voice(@box(4)),@voice(5)) @voices(@voice({}),@voice(6),@voice(7)) @br() 2@b @tie(a,b,height=1px)`],
        ["ottava", `1@a @br() @voices(@voice(4),@voice(5)) @voices(@voice({}),@voice(6),@voice(7)) @br() 2@b @ottava(a,b,1)`],
    ] as const) {
        const layout = layoutOf(source);
        const span = layout.attachments.find(a => a.kind === kind)!.regions.find(r => r.line === 1)!;
        const obstacles = layout.attachments.filter(a => a.kind === "voices" || a.kind === "box")
            .flatMap(a => a.regions.filter(r => r.line === 1 && r.x < span.x + span.w && span.x < r.x + r.w));
        assert(obstacles.length > 0 && obstacles.every(r => span.y + span.h <= r.y + 1e-6), kind);
    }
});

test("跨页连音线每个逻辑系统一段，几何保持有限", () => {
    const layout = layoutOf(`
@page(width=200px, height=80px, top=10px, bottom=10px, left=20px, right=20px) @set(br.gap=5px)
1@a @br() 2 @br() 3 @br() 4@b @tie(a,b)
`);
    const tie = layout.attachments[0];
    assert(layout.pages.length > 1 && layout.pages.every(page => page.lineEnd > page.lineStart),
        "the cross-page tie sample must span multiple non-empty pages");
    assert(tiePaths(tie).length === 4, "a cross-page tie must retain one segment per logical system");
    assert(tie.regions.every(region => [region.x, region.y, region.w, region.h].every(Number.isFinite)),
        "cross-page tie geometry must stay finite");
});

test("普通连音线与八度点借用行间留白不拉大行距，超高外扩按 minGap 保底推开", () => {
    const plain = layoutOf(`1 2 3 4 @br() 1 2 3 4`);
    const line0Bottom = plain.hosts[0].box.y + plain.hosts[0].box.h;
    const line1Axis = (layout: typeof plain) => {
        const node = layout.hosts.find(item => layout.lineOf(item.node) === 1 && !item.node.T.isZero())!;
        return node.box.y + node.box.visualAxis;
    };
    for (const source of [
        `1 2 3 4 @br() 1@a 2@b 3 4 @tie(a,b)`,
        `1 2 3 4 @br() 1'' 2 3 4`,
        `1 2 3 4 @br() 1 ^ $tenuto 2 3 4`,
        `1 2 3 4 @br() 1 ^ $fermata 2 3 4`,
    ]) {
        assert(nearly(line1Axis(layoutOf(source)), line1Axis(plain)), `${source} must borrow lineGap without pushing line 1`);
    }
    for (const [source, minGap] of [
        [`1 2 3 4 @br() 1 ^ @symbol(fermata, 0.6em) 2 3 4`, 7.2],
        [`N: 1 2 3\n\nN: 1 2 3^4`, 7.2],
        [`@set(br.gap=1em, br.minGap=0.8em)\nN: 1 2 3\n\nN: 1 2 3^4`, 18 * 0.8],
    ] as const) {
        const layout = layoutOf(source);
        const top = Math.min(...layout.hosts.filter(n => layout.lineOf(n.node) === 1 && !n.node.T.isZero()).map(n => n.box.y));
        assert(nearly(top - line0Bottom, minGap), `${source} must keep ${minGap}px minGap`);
    }
    assert(nearly(layoutOf(`1 2 3 4 @br() 1@a 2@b 3 4 @tie(a,b,height=30px)`).attachments[0].regions[0].y - line0Bottom, 7.2),
        "an oversized tie must keep the default 7.2px minGap");

    // 歌词位于基线下方，行距从歌词底部算起；下一行的普通 tie 仍借用这段行距
    const lyricPlain = layoutOf(`@voice({1 2}, , "甲 乙") @br() @voice({3 4})`);
    const lyricTied = layoutOf(`@voice({1 2}, , "甲 乙") @br() @voice({3@a 4@b @tie(a,b)})`);
    const lyricBox = lyricPlain.attachments[0].regions[0];
    assert(nearly(line1Axis(lyricPlain) - 9 - (lyricBox.y + lyricBox.h), 18)
        && nearly(line1Axis(lyricTied), line1Axis(lyricPlain)),
        "lyrics must preserve full lineGap below them while allowing next-line ties to borrow it");
});

test("carry：延音线不跨小节顺延变音，小节内被连接音沿用记忆并合并播放", () => {
    const C = "@set(note.carry=true) ";
    const played = (source: string) => playedNotes(compilePlayback(lower(C + source)))
        .map(note => [note.midi, note.duration.toString()]);
    deepStrictEqual(played("#1 | 1@tie() 1"), [[61, "1"], [60, "1"], [60, "1"]]);
    deepStrictEqual(played("1 2 3 #4 | #4@tie() n4 4"), [[60, "1"], [62, "1"], [64, "1"], [66, "2"], [65, "1"], [65, "1"]]);
    deepStrictEqual(played("#1 1@tie() 1"), [[61, "2"], [61, "1"]]);
});

// ---- 括号连音线 () ----

type TieAttachmentView = {
    kind?: string;
    endPoints?: readonly TemporalNodeBase[];
    sourceSpan?: { start: number; end: number };
    content?: LoweringContent;
};

/** 收集 lowering 生成的连音线端点标签（`函数名:源码片段`）与诊断码 */
function tiePairs(source: string) {
    const result = lower(source);
    const describe = (node: TemporalNodeBase) => {
        const call = node.ast instanceof ASTFunctionNode ? node.ast.callName : "node";
        return `${call}:${source.slice(node.ast.sourceSpan.start, node.ast.sourceSpan.end)}`;
    };
    const ties = result.attachments.filter((att): att is TieAttachmentView => (att as TieAttachmentView).kind === "tie");
    return {
        result,
        ties,
        pairs: ties.map(att => (att.endPoints ?? []).map(describe)),
        codes: result.diagnostics.map(d => d.code),
    };
}

test("括号连音线：基础配对、跨结构、番茄栈与播放合并", () => {
    deepStrictEqual(tiePairs("(1 1)").pairs, [["note:1", "note:1"]]);
    deepStrictEqual(tiePairs("(2 | 3)").pairs, [["note:2", "note:3"]]);
    deepStrictEqual(tiePairs("(1 -)").pairs, [["note:1", "dash:-"]]);
    deepStrictEqual(tiePairs("@meter(4,4) (@rest(2) 1)").pairs, [["rest:@rest(2)", "note:1"]]);
    deepStrictEqual(tiePairs("(1 2/.)").pairs, [["note:1", "note:2"]]);
    deepStrictEqual(tiePairs("{1 2 (3}/ 4)").pairs, [["note:3", "note:4"]]);
    deepStrictEqual(tiePairs("(1 {2 3)}/").pairs, [["note:1", "note:3"]]);
    deepStrictEqual(tiePairs("(1 2^3)").pairs, [["note:1", "up:2^3"]]);
    deepStrictEqual(tiePairs("(@slide(1) 2)").pairs, [["note:1", "note:2"]]);

    // 播放合并与 '(' 处词法 tie.height 快照
    deepStrictEqual(
        playedNotes(compilePlayback(lower("(1 1)"))).map(n => [n.midi, n.duration.toString()]),
        [[60, "2"]],
    );
    const snap = commandsOfKind("@set(tie.height=10px) (1 @set(tie.height=30px) 2)", "path");
    assert(nearly(tieApexHeight(snap[0]), 10), "bracket tie must snapshot tie.height at '('");

    // 括号直接作为 ^ / < / > / / 操作数时：不先吐出伴生括号误报，空 div 显式报警
    for (const [source, code] of [
        ["1 ^ (2 3)", "E_UP_INVALID_CHILD"],
        ["1 < (2 3)", "E_GRACE_INVALID_CONTENT"],
        ["(1 3)<4", "E_GRACE_INVALID_HOST"],
        ["(1 3)>4", "E_GRACE_INVALID_CONTENT"],
        ["(1 3)^4", "E_UP_INVALID_CHILD"],
        ["@set(strict=true) (1 3)<4", "E_GRACE_INVALID_HOST"],
    ] as const) {
        deepStrictEqual(expectCompileError(source, code).diagnostics.map(d => d.code), [code], source);
    }
    deepStrictEqual(tiePairs("(1 2)/").codes, ["W_DIV_NO_TARGET"]);
    deepStrictEqual(compileScore("@div({})").diagnostics.map(d => d.code), ["W_DIV_NO_TARGET"]);
    deepStrictEqual(compileScore("@div({}, 0)").diagnostics, []);

    // 嵌套与番茄连续匹配栈（空括号、单端点外层均不触发 FIFO 抢占）
    deepStrictEqual(tiePairs("((4 | 5) 5)").pairs, [["note:4", "note:5"], ["note:4", "note:5"]]);
    deepStrictEqual(tiePairs("(1 (2 3) 4)").pairs, [["note:2", "note:3"], ["note:1", "note:4"]]);
    deepStrictEqual(tiePairs("(1 (2) (3) 4)").pairs, [["note:1", "note:2"], ["note:2", "note:3"], ["note:3", "note:4"]]);
    deepStrictEqual(tiePairs("(1 (2^3) 4)").pairs, [["note:1", "up:2^3"], ["up:2^3", "note:4"]]);

    const emptyInner = tiePairs("(1 2 () 3 4)");
    deepStrictEqual(emptyInner.pairs, [["note:1", "note:4"]]);
    deepStrictEqual(emptyInner.codes, ["W_TIE_EMPTY"]);

    const singleNested = tiePairs("((1) 2)");
    deepStrictEqual(singleNested.pairs, [["note:1", "note:2"]]);
    deepStrictEqual(singleNested.codes, ["W_TIE_SINGLE_ENDPOINT"]);
});

test("括号连音线：倚音、琶音、标题越轨保护与物理音轨隔离", () => {
    deepStrictEqual(tiePairs("(1 < 2 3)").pairs, [["note:1", "note:3"]]);
    deepStrictEqual(tiePairs("(1 2)@a /").pairs, [["note:1", "note:2"]]);
    deepStrictEqual(tiePairs("(@arp({1 ^ 3 ^ 5}) 2)").pairs, [["up:1 ^ 3 ^ 5", "note:2"]]);

    // 倚音私有轨与外层主轨独立配对，且宿主与倚音之间绝不跨轨误配
    const both = tiePairs("(1 < {(2 3)} 4)");
    deepStrictEqual(both.pairs, [["note:2", "note:3"], ["note:1", "note:4"]]);
    strictEqual(both.ties[0].endPoints![0].track !== both.ties[1].endPoints![0].track, true);
    deepStrictEqual(tiePairs("{(1} < {2)}").codes, ["W_TIE_UNMATCHED_CLOSE", "W_TIE_UNCLOSED"]);

    // 播放跨轨保护：不误把私有后倚音 2 合并到下一拍的 2
    const graceChordPlayed = playedNotes(compilePlayback(lower("(3 ^ {1 < 2} 2)"))).map(n => [n.midi, n.duration.toString()]);
    const explicitGraceChordPlayed = playedNotes(compilePlayback(lower("{3 ^ {1 < 2}}@a 2@b @tie(a, b)"))).map(n => [n.midi, n.duration.toString()]);
    deepStrictEqual(graceChordPlayed, explicitGraceChordPlayed);

    // 端点投影不得越轨认领子分支里的可标记对象（如 @head 标题分支中的折叠体）
    const crossTrackHead = tiePairs("(1 @head(center=@voice({},A)^2))");
    deepStrictEqual(crossTrackHead.pairs, []);
    deepStrictEqual(crossTrackHead.codes, ["W_TIE_SINGLE_ENDPOINT"]);
    deepStrictEqual(tiePairs("(1 @head(center=@voice({},A)^2) 3)").pairs, [["note:1", "note:3"]]);

    // 复用物理音轨可跨段/跨 @page 持续配对，不同声部编制自动隔离
    deepStrictEqual(tiePairs("{1 2} & {(3 4} | {5 6} & {7) 8}").pairs, [["note:3", "note:7"]]);
    deepStrictEqual(tiePairs("N: (1 2\nN: 3 4\n@page()\n@key(D)\nN: 5) 6\nN: 7 8").pairs, [["note:1", "note:5"]]);
    const diffTopology = tiePairs("N: (1 2\nN: 3 4\n\nN: 5) 6\nN: 7 8\nN: 9 0");
    deepStrictEqual(diffTopology.pairs, []);
    deepStrictEqual(diffTopology.codes, ["W_TIE_UNMATCHED_CLOSE", "W_TIE_UNCLOSED"]);
    deepStrictEqual(tiePairs("(\nN: 1 2\nN: 3 4\n)").codes, ["W_TIE_EMPTY"]);
    deepStrictEqual(tiePairs("(1 2\nN: 3 4\nN: 5 6\n7) 8").pairs, [["note:1", "note:7"]]);
});

test("括号连音线：诊断、strict 快照与隔离域收尾顺序", () => {
    for (const [source, suffix] of [
        ["()", "TIE_EMPTY"],
        ["(1)", "TIE_SINGLE_ENDPOINT"],
        ["(1^2)", "TIE_SINGLE_ENDPOINT"],
        ["(1 2", "TIE_UNCLOSED"],
        ["1 2)", "TIE_UNMATCHED_CLOSE"],
    ] as const) {
        const normal = tiePairs(source);
        deepStrictEqual(normal.pairs, [], source);
        deepStrictEqual(normal.codes, [`W_${suffix}`], source);
        expectLoweringError(`@set(strict=true) ${source}`, `E_${suffix}`);
    }
    expectLoweringError("@set(strict=true) (1 2 @set(strict=false)", "E_TIE_UNCLOSED");

    // 折叠隔离域内未闭合不污染外层，兄弟隔离域及同一和弦的各成员之间互不共享状态
    const innerUnclosed = tiePairs("(1 @up({(2}, 3) 4)");
    deepStrictEqual(innerUnclosed.pairs, [["note:1", "note:4"]]);
    deepStrictEqual(innerUnclosed.codes, ["W_TIE_UNCLOSED"]);
    const siblingFolds = tiePairs("@up({(1},2) @up({3)},4)");
    deepStrictEqual(siblingFolds.pairs, []);
    deepStrictEqual(siblingFolds.codes, ["W_TIE_UNMATCHED_CLOSE", "W_TIE_UNCLOSED"]);
    for (const source of ["{(1} ^ {2)}", "1 _ {2)} ^ {(3}"]) {
        const crossMember = tiePairs(source);
        deepStrictEqual(crossMember.pairs, [], source);
        deepStrictEqual(crossMember.codes, ["W_TIE_UNMATCHED_CLOSE", "W_TIE_UNCLOSED"], source);
    }

    // 保留单 finalizer 诊断收集顺序与严格模式优先级
    deepStrictEqual(
        expectCompileError("@meter(1,4) @set(strict=true) (1 2", "E_TIE_UNCLOSED").diagnostics.map(d => d.code),
        ["W_METER_MISMATCH", "E_TIE_UNCLOSED"],
    );
    deepStrictEqual(
        expectCompileError("1 & {(2 3)} @up({(4},5) @set(strict=true) (6", "E_TIE_UNCLOSED").diagnostics.map(d => d.code),
        ["W_TIE_UNCLOSED", "E_TIE_UNCLOSED"],
    );
});

test("括号连音线：宏展开、容器认领与重复 lowering 无污染", () => {
    deepStrictEqual(tiePairs("@set(m={(1 2)}) (3 @m() 4)").pairs, [["note:1", "note:2"], ["note:3", "note:4"]]);
    deepStrictEqual(tiePairs("@set(o={(}) @o() 1 2)").pairs, [["note:1", "note:2"]]);
    deepStrictEqual(tiePairs("@set(swap = @fun({ @b() @a() }, a, b)) @swap({(3 4)}, {(1 2)})").pairs, [["note:1", "note:2"], ["note:3", "note:4"]]);
    // 紧邻逆序宏（`)` 与 `(` 紧贴且二次展开跨次配对）时 pairSpan 回退为 `(` 区间，不产出零长度 span
    const revMacro = "@set(m={)(1 2}) @m() @m()";
    const revTie = tiePairs(revMacro).ties[0];
    strictEqual(revMacro.slice(revTie.sourceSpan!.start, revTie.sourceSpan!.end), "(");

    // 实时原位提交：括号连音线排在后续 @dyn 之前，布局互不重叠
    const dynRes = compileScore("@set(tie.height=30px) (1@a 2@b) @dyn(a, b, 24)");
    const kinds = dynRes.lowering.attachments.map(a => (a as TieAttachmentView).kind);
    strictEqual(kinds.indexOf("tie") < kinds.indexOf("dyn"), true);
    const tieBox = dynRes.layout.attachments.find(a => a.kind === "tie")!.regions[0];
    const dynBox = dynRes.layout.attachments.find(a => a.kind === "dyn")!.regions[0];
    strictEqual(dynBox.y < tieBox.y + tieBox.h - 1e-6 && dynBox.y + dynBox.h > tieBox.y + 1e-6, false);

    // Box / Tuplet 容器认领按 ')' 处活跃分组生效，倚音子域自动隔离
    const boxesCaptured = (source: string) => {
        const res = lower(source);
        const tie = res.attachments.find(a => (a as TieAttachmentView).kind === "tie")!;
        return res.attachments
            .filter((a): a is TieAttachmentView => (a as TieAttachmentView).kind === "box")
            .map(b => b.content!.attachments.includes(tie));
    };
    deepStrictEqual(boxesCaptured("@box({(1 2)})"), [true]);
    deepStrictEqual(boxesCaptured("@box({(1 2}) 3)"), [false]);
    deepStrictEqual(boxesCaptured("@box({1 (2}) @box({3) 4})"), [false, true]);
    deepStrictEqual(boxesCaptured("@box({1 < {(2 3)}})"), [false]);

    const tupletRes = lower("@tuplet({(1 2 3)}, normal=2)");
    const tupletTie = tupletRes.attachments.find(a => (a as TieAttachmentView).kind === "tie")!;
    const tupletAtt = tupletRes.attachments.find(a => (a as TieAttachmentView).kind === "tuplet") as TieAttachmentView;
    strictEqual(tupletAtt.content!.attachments.includes(tupletTie), true);

    // 同 AST 与同 LoweringContext（含 strict 抛错后复用）重复 lowering 均无污染
    const ast = parse("(1 (2) 3) (4 5^6)");
    const reusedCtx = createLowering();
    const first = reusedCtx.lowerDocument(ast);
    expectDiagnostic(() => reusedCtx.lowerDocument(parse("@set(strict=true) (1 2")), "E_TIE_UNCLOSED");
    const second = reusedCtx.lowerDocument(ast);
    strictEqual(first.attachments.length, 3);
    strictEqual(second.attachments.length, 3);
    deepStrictEqual(first.diagnostics, []);
    deepStrictEqual(second.diagnostics, []);
});

