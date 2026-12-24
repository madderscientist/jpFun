import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { defaultFunctions } from "../src/functions/default.js";
import { divLinePortName } from "../src/functions/div/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { TextNode } from "../src/functions/text/index.js";
import { layoutDocument } from "../src/layout/engine.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { LayoutAttachment } from "../src/layout/types.js";
import type { TemporalNodeBase } from "../src/functions/temporal.js";
import {
    anchorX, assert, assertNear, astNodes, attachmentCommands, commandsOfKind, compileValid, expectLayoutError,
    expectLoweringError, layoutContext, layoutOf, lower, nearly, notesOf, parse, playbackOf,
    recordCommands, regionsOf, sameAs,
} from "./helpers.js";

function graceLayout(source: string) {
    const layout = layoutOf(source);
    const [{ node, box }] = layout.hosts;
    assert(node instanceof GraceTemporal, source);
    return { layout, node, box };
}

const plainNote = layoutOf("1").hosts[0];
const preGrace = layoutOf("2>1");
const [preGraceNode] = preGrace.hosts;
const preGraceLines = commandsOfKind(preGrace, "rect");

test("倚音折叠成一个可见对象，但保留宿主的时值与端口", () => {
    assert(preGrace.hosts.length === 1, "a grace note must fold into a single visible object");
    assert(preGraceNode.node.T.equals(plainNote.node.T), "the composite must keep the host duration");
    assert(preGraceNode.box.w > plainNote.box.w, "a grace note must reserve intrinsic horizontal space");
    assert(preGraceNode.box.anchor > plainNote.box.anchor, "a pre-grace must push the host anchor to the right");
    assertNear(preGraceNode.ports["lyric"].x, preGraceNode.box.anchor,
        "the composite must forward the host lyric anchor instead of the grace one");
});

test("倚音比宿主小一级字号，坐在宿主基线之上的左侧", () => {
    const graceTexts = commandsOfKind(preGrace, "text");
    assert(graceTexts.length === 2, "a grace composite must draw both the grace and the host");
    const [hostText, graceText] = graceTexts.sort((a, b) => b.style.fontSize - a.style.fontSize);
    assertNear(graceText.style.fontSize / hostText.style.fontSize, 0.7,
        "a grace note must be exactly one scale step smaller than its host");
    assert(graceText.y < hostText.y, "a grace note must sit above the host baseline");
    assert(graceText.x < hostText.x, "a pre-grace must sit left of the host");
});

test("倚音中的增时线按缩小后的字号测宽，与倚音数字同宽", () => {
    // 增时线的盒宽取数字 "0" 的宽度；若沿用缩小前的字号，它会比同一倚音里的数字更宽
    for (const source of ["{1 -}>2", "2<{1 -}"]) {
        const { layout } = compileValid(source);
        const [note, dash] = (layout.hosts[0].node as GraceTemporal).graces.map(member => layout.hostOf(member)!.box.w);
        assertNear(dash, note, `${source}: dash ${dash} must match the grace numeral ${note}`);
    }
});

test("倚音保留源码尺寸和自定义字段，序列化后重新排版只缩放一次", () => {
    class CustomText extends TextNode {
        readonly gap = 10;
    }
    const source = "@grace(1,@up(2,@text(A,size=20px),gap=10px))";
    const functions = defaultFunctions.map(fn => fn === TextNode ? CustomText : fn);
    const { ast, layout } = compileValid(source, { functions });
    const label = astNodes(ast).find(node => node instanceof CustomText)!;
    strictEqual(label.gap, 10);
    strictEqual(label.size, 20);
    assertNear(commandsOfKind(layout, "text").find(command => command.text === "A")!.style.fontSize, 14);
    deepStrictEqual(recordCommands(ast.toString(source)), recordCommands(layout));
});

test("倚音中的谱头保留槽位的只读字号，行距随轨道缩放", () => {
    const { layout, node } = graceLayout('{@head(center={"A" "B"},gap=10px) 2}>1');
    const [a, b] = node.graces.filter(member => member.ast instanceof TextNode).map(member => layout.hostOf(member)!.box);
    assertNear(b.y - a.y - a.h, 7);
});

test("嵌套倚音中的分轨间距和歌词间距按各自的原值缩放", () => {
    const { layout, node } = graceLayout("{@stack(2,@voice(3,,A,B,lyricGap=10px,lyricRowGap=8px),gap=6px)}>1>4");
    const inner = node.graces[0];
    assert(inner instanceof GraceTemporal);
    const [main, branch] = inner.graces.map(member => layout.hostOf(member)!.box);
    const [first, second] = regionsOf(layout, "lyrics");
    assertNear(first.y - branch.y - branch.h, 10 * 0.7 ** 2);
    assertNear(second.y - first.y - first.h, 8 * 0.7 ** 2);
    assertNear(main.y - second.y - second.h, 6 * 0.7 ** 2);
});

test("倚音中的上下堆叠间距随字号逐层缩放，重复布局不累积", () => {
    for (const [settings, content, gaps] of [
        ["", "1_2^3_4^5", [18 * 0.12, 18 * 0.12, 18 * 0.12, 18 * 0.12]],
        ["@set(up.gap=12px,down.gap=9px)", "1_2^3_4^5", [12, 12, 9, 9]],
        ["", "@down(@up(@up(1,3,gap=10px),5,gap=0.2em),2,4,gap=9px)", [10, 18 * 0.2, 9, 9]],
    ] as const) {
        for (const [wrapped, depth] of [[content, 0], [`@grace(6,{${content}})`, 1], [`{${content}}>6>7`, 2]] as const) {
            const source = `${settings} ${wrapped}`;
            const result = compileValid(source);
            let node = result.layout.hosts[0].node;
            while (node instanceof GraceTemporal) node = node.graces[0];
            const [host, above, top, below, bottom] = (node as TemporalNodeBase & {
                members: readonly TemporalNodeBase[];
            }).members.map(member => getLayoutBounds(result.layout.hostOf(member)!));
            const actual = [host.y - above.y - above.h, above.y - top.y - top.h, below.y - host.y - host.h, bottom.y - below.y - below.h];
            actual.forEach((gap, i) => assertNear(gap, gaps[i] * 0.7 ** depth, `${source}: ${gap}`));
            deepStrictEqual(recordCommands(layoutDocument(result.lowering, layoutContext)), recordCommands(result.layout), source);
        }
    }
});

// 倚音默认就是八分音符，因此裸写也会有一条减时线；再写一个 '/' 变成十六分
test("倚音按书写时值的四分之一播放，增加减时线也缩短播放时长", () => {
    assert(preGraceLines.length === 1 && commandsOfKind(`2/>1`, "rect").length === 2,
        "a bare grace note renders its default eighth-note line, and an explicit div adds a second one");
    assert((preGraceNode.node as GraceTemporal).graces[0].T.equals(1, 2), "the grace member must keep its written duration for playback");
    for (const [source, duration] of [
        ["1>2", 1 / 8], ["1/>2", 1 / 16], ["2.>1", 3 / 16], ["2>1////", 1 / 32],
    ] as const) {
        // 前倚音先发声，所以它向宿主借走的演奏时值就是首个 gesture 的时长
        const steal = notesOf(source)[0].duration.toNumber();
        assertNear(steal, duration, `${source}: unexpected quarter-duration steal or host-half cap`);
    }
});

test("宿主的修饰在 loweringFinalize 还给宿主自己", () => {
    const hostDiv = layoutOf(`2>1/`);
    const hostDivNode = hostDiv.hosts[0];
    const hostAnchorX = anchorX(hostDivNode);
    const hostDivLine = commandsOfKind(hostDiv, "rect").sort((a, b) => b.w - a.w)[0];
    assert(hostDivNode.ports[divLinePortName(0, "left")] !== undefined,
        "the composite must expose the host div ports so beam and tie keep working");
    assert(hostDivLine.x < hostAnchorX && hostDivLine.x + hostDivLine.w > hostAnchorX,
        "the host div line must be centred on the host anchor, not on the whole composite");
    assert(hostDivLine.x > hostDivNode.box.x,
        "the host div line must stay under the host digit instead of spanning the composite");
});

test("连续倚音合并成一条整线", () => {
    const twoGraces = layoutOf(`{3 2}>1`);
    const twoGraceLines = commandsOfKind(twoGraces, "rect");
    assert(twoGraces.attachments.length === 1 && twoGraceLines.length === 1
        && twoGraceLines[0].w > preGraceLines[0].w,
    "consecutive grace notes must merge into one beam line spanning both");

    const unevenGraces = layoutOf(`{3,, 4}>4`);
    const unevenTexts = commandsOfKind(unevenGraces, "text").filter(text => text.style.fontSize < 18);
    assert(unevenTexts.length === 2 && nearly(unevenTexts[0].y, unevenTexts[1].y),
        "grace notes must align on their visual axis even when one carries octave dots");
    assert(commandsOfKind(unevenGraces, "rect").length === 1, "octave dots must not break the merged grace beam line");

    // 复合体可能又被当作宿主或和弦成员折叠进去，内层的合并仍要生效
    assert(commandsOfKind(`6>4<{3 5}`, "rect").length === 2 && commandsOfKind(`{{2 3}>1}^5`, "rect").length === 1,
        "a grace run must still merge when its composite is folded as another grace's host or into a chord");
});

test("倚音槽里的零时长标记只随块排版，不承担节奏", () => {
    const marked = layoutOf(`{@key(F) 1}>2`);
    const markedLine = commandsOfKind(marked, "rect")[0];
    assert(marked.attachments.length === 0 && markedLine !== undefined && nearly(markedLine.w, preGraceLines[0].w),
        "a zero-duration mark must not be beamed: the grace note keeps exactly its own div line");
    const keyText = commandsOfKind(marked, "text").find(command => command.text === "1=");
    assert(keyText !== undefined && markedLine.x > keyText.x,
        "the div line must stay under the grace digit, clear of the mark");

    // 标记在视觉上是隔断：它两侧的倚音不是邻居，不能连成一条跨过标记的梁
    const { layout: split, node } = graceLayout(`{2 @key(F) 1}>2`);
    const splitKey = split.hostOf(node.graces[1])!.box;
    const splitLines = commandsOfKind(split, "rect");
    assert(split.attachments.length === 0 && splitLines.length === 2
        && splitLines.every(line => line.x + line.w < splitKey.x || nearly(line.x + line.w, splitKey.x)
            || line.x > splitKey.x + splitKey.w || nearly(line.x, splitKey.x + splitKey.w)),
        "a mark between two grace notes must break the beam run; each side keeps its own div line");

    // 隔断只在标记处切一次，标记之后仍然相邻的倚音照常合并
    assert(layoutOf(`{2 @key(F) 1 3}>2`).attachments.length === 1,
        "grace notes following the mark must still merge into one beam");
});

test("后置倚音不动宿主对齐点，两侧倚音共用一条肩线", () => {
    const postGrace = layoutOf(`1<2`);
    const postGraceNode = postGrace.hosts[0];
    assertNear(postGraceNode.box.anchor, plainNote.box.anchor,
        "a post-grace must leave the host anchor untouched");
    const postTexts = commandsOfKind(postGrace, "text");
    assert(postTexts[1].x > postTexts[0].x, "a post-grace must sit right of the host");

    const bothSides = layoutOf(`6>4<3`);
    assertNear(bothSides.hosts[0].box.h, postGraceNode.box.h,
        "a host carrying graces on both sides must not grow taller than a single-sided one");
    const bothGraceTexts = commandsOfKind(bothSides, "text").filter(command => command.style.fontSize < 18);
    assert(bothGraceTexts.length === 2 && nearly(bothGraceTexts[0].y, bothGraceTexts[1].y),
        "the pre-grace and the post-grace of one note must share the same shoulder line");
});

test("宿主的高八度点不抬升倚音及其钩线端点", () => {
    const relative = (source: string) => {
        const texts = commandsOfKind(source, "text");
        const host = texts.find(c => c.text === "1")!;
        return texts.filter(c => c.text !== "1").map(g => g.y - host.y);
    };
    const plain = relative("2>1<3");
    assert(relative("2>1'''<3").every((y, i) => nearly(y, plain[i])),
        "octave dots must not move grace digits relative to the host digit");
});

function expectGraceDots(source: string, nested: boolean) {
    const commands = recordCommands(source);
    const dots = commands.filter(command => command.kind === "circle");
    strictEqual(dots.length, 3, source);
    const lines = commands.filter(command => command.kind === "rect")
        .filter(line => !nested || (line.x < dots[0].cx && line.x + line.w > dots[0].cx));
    strictEqual(lines.length, 2, source);
    const top = Math.min(...dots.map(dot => dot.cy));
    assert(lines.every(line => line.y + line.h / 2 < top), source);
}

test("倚音嵌套时字号逐层缩小，修饰递归还给最里层宿主", () => {
    const nestedSizes = commandsOfKind(`1>2>3`, "text").map(command => command.style.fontSize).sort((a, b) => b - a);
    assert(nestedSizes.length === 3 && nearly(nestedSizes[1] / nestedSizes[0], 0.7) && nearly(nestedSizes[2] / nestedSizes[1], 0.7),
        "nested grace notes must all be rendered, scaling the font size once per level");

    expectGraceDots(`1> 2,,,/>3`, true);
});

test("> 连写左结合、< 连写右结合，显式调用是整体；字号取算符所在处", () => {
    type Grace = { host: Grace; grace: Grace; side: string; size: number; sourceSpan: { start: number; end: number } };
    const root = (source: string) => {
        const node = parse(source).children[0] as unknown as Grace;
        const text = (n: Grace) => source.slice(n.sourceSpan.start, n.sourceSpan.end);
        return { node, text };
    };

    const pre = root(`1>2>3>4`);
    deepStrictEqual([pre.text(pre.node), pre.text(pre.node.host), pre.text(pre.node.grace), pre.text(pre.node.grace.grace)],
        ["1>2>3>4", "4", "1>2>3", "1>2"], "`>` chains must nest leftwards and the outer span must cover the whole chain");

    const post = root(`1<2<3`);
    deepStrictEqual([post.text(post.node.host), post.text(post.node.grace), post.text(post.node.grace.host)],
        ["1", "2<3", "2"], "`<` chains must nest rightwards");

    const explicit = root(`0 > @grace(2,1)`);
    deepStrictEqual([explicit.text(explicit.node.host), explicit.text(explicit.node.grace)], ["@grace(2,1)", "0"],
        "an explicit call is a closed operand, like a brace");

    const chain = root(`1 > 2 > 3 @set(fontsize=30)`).node;
    assert(root(`1 > 2 @set(fontsize=30) 3`).node.size === 18 && chain.size === 18 && chain.grace.size === 18,
        "a later @set must not change the grace size");
});

test("和弦折叠进倚音时修饰递归交还给代表成员", () => {
    expectGraceDots(`{1,,, ^ 3}/>2`, false);
});

test("grace 外部标签穿透宿主后仍保留完整关系左操作数", () => {
    for (const relation of ["^", "&", ">"]) {
        const source = `@grace({1},{2})@x ${relation} 3`;
        assert(layoutOf(source).hosts.length > 0, `a labeled grace must remain the complete left relation operand: ${source}`);
    }
});

test("倚音局部横排保持书写列序，混合时值和零时长标记使用零间隙", () => {
    for (const source of ["{2 3/ @text(A) 4}>1", "1<{2 3/ @text(A) 4}"]) {
        const { layout, node, box } = graceLayout(source);
        const graces = node.graces.map(grace => layout.hostOf(grace)!);
        for (let index = 1; index < graces.length; index++) {
            const previous = graces[index - 1].box;
            assertNear(graces[index].box.x, previous.x + previous.w,
                "local columns must remain distinct and touch without duration-dependent gaps");
        }
        const width = graces.reduce((sum, grace) => sum + grace.box.w, 0);
        assertNear(box.w, width + layout.hostOf(node.host)!.box.w + node.ast.size * 0.7 * 0.2,
            "the composite reserves the natural widths and its existing side gap");
        assert(graces.every(grace => (grace.springConfig.alpha_L ?? 0) > 0),
            "zeroing temporary margins must not clear the members' spring configuration");
    }
});

test("倚音内容只拒绝换行，并且至少产生一个可见对象", () => {
    expectLoweringError(`{1 @br() 2}>3`, "E_GRACE_INVALID_CONTENT");
    expectLoweringError(`{@program(40)}>3`, "E_GRACE_INVALID_CONTENT");
    expectLoweringError(`{1 & 3}>{2 & 4}`, "E_GRACE_INVALID_HOST");
    expectLoweringError(`3>{1 2}`, "E_GRACE_INVALID_HOST");

    // 不可见的状态事件留在倚音的时间流里，照常影响后续音色
    const changes = playbackOf(`{@program(40) 1}>2 3`).events.filter(event => event.kind === "program-change");
    deepStrictEqual(changes.map(event => [event.at.toNumber(), event.program]), [[0, 40]]);
});

test("倚音可以含多个声部：同列共用锚点并纵向叠放，声部轨只属于倚音子域", () => {
    const { layout, node } = graceLayout(`{1 & 3}>2`);
    assert(layout.hosts.length === 1, "a multi-voice grace must still fold into one object");
    const [main, branch] = node.graceColumns[0];
    assert(node.graceColumns.length === 1 && branch !== undefined, "simultaneous voices must share one local column");
    assert(main.track.parent === node.track && branch.track.parent === main.track,
        "grace voices must stay on private tracks split from the host track");
    const [mainBox, branchBox, hostBox] = [main, branch, node.host].map(member => layout.hostOf(member)!.box);
    assertNear(mainBox.x + mainBox.anchor, branchBox.x + branchBox.anchor,
        "voices in one local column must share the column anchor");
    assert(branchBox.y + branchBox.h < mainBox.y, "the branch voice must stack above the main voice");

    const { layout: singleLayout, node: single } = graceLayout(`1>2`);
    const [singleGrace, singleHost] = [single.graces[0], single.host].map(member => singleLayout.hostOf(member)!.box);
    assertNear(mainBox.y - hostBox.y, singleGrace.y - singleHost.y,
        "the main voice keeps the single-voice position on the host shoulder");
    const [hook] = commandsOfKind(layout, "path");
    assert(hook?.kind === "path" && hook.commands[0].op === "M"
        && nearly(hook.commands[0].y, mainBox.y + mainBox.h),
        "the hook must start from the bottom of the whole grace block");
});

test("每个倚音声部各自连梁，零时长标记只切断所在声部", () => {
    sameAs("{{1/@a 2/@b @beam(a,b)} & {3 4}}>5", "{{1/ 2/} & {3 4}}>5");
    const beams = layoutOf(`{{1 2} & {3 4}}>5`).attachments;
    assert(beams.length === 2 && Math.abs(beams[0].regions[0].y - beams[1].regions[0].y) > 1,
        "each grace voice must get its own beam at its own height");
    assert(layoutOf(`{{1 2} & {3 @key(F) 4}}>5`).attachments.length === 1,
        "a mark must only break the run of its own voice");
});

test("多声部倚音可以后置、嵌套或使用 @voices，同列声部互不重叠", () => {
    for (const source of [`5<{{1 2} & 3}`, `{{2>1} & 3}>4`, `{1 & {3>4}}>2`, `{@voices(@voice({1 2}), @voice({3 4}))}>5`]) {
        const { layout, node } = graceLayout(source);
        for (const column of node.graceColumns) {
            const boxes = column.map(member => layout.hostOf(member)!.box).filter(box => box.h > 0).sort((a, b) => a.y - b.y);
            for (let index = 1; index < boxes.length; index++) {
                assert(boxes[index - 1].y + boxes[index - 1].h <= boxes[index].y + 1e-6,
                    `voices of one local column must not overlap: ${source}`);
            }
        }
    }
});

/** 倚音块里带数字的括线，即 tuplet */
function bracketOf(layout: ReturnType<typeof layoutOf>) {
    const bracket = layout.attachments.find(attachment =>
        attachmentCommands(attachment).some(command => command.kind === "text"));
    assert(bracket, "expected a tuplet bracket");
    return bracket.regions[0];
}

test("倚音子域连同附件先排版：括线在声部之间撑出空间，并计入前后倚音的复合盒", () => {
    const { layout: lowerVoice, node } = graceLayout(`{@tuplet({1 2 3},2) & 1}>1`);
    const [main, branch] = node.graceColumns[0].map(member => lowerVoice.hostOf(member)!.box);
    const bracket = bracketOf(lowerVoice);
    assert(branch.y + branch.h <= bracket.y + 1e-6 && bracket.y + bracket.h <= main.y + 1e-6,
        "a bracket on the lower voice must push the upper voice above it, as in the document");

    for (const source of [
        `{1 & @tuplet({3 4 5},2)}>2`,
        `@grace(1,@tuplet({2 3 4},2))`,
        `@grace(1,@tuplet({2 3 4},2), side=post)`,
    ]) {
        const { layout, node: composite, box: compositeBox } = graceLayout(source);
        const box = bracketOf(layout);
        assert(box.y >= compositeBox.y - 1e-6
            && box.y + box.h <= Math.min(...composite.graces.map(grace => layout.hostOf(grace)!.box.y)) + 1e-6,
            `the composite must contain the bracket above its graces: ${source}`);
    }
});

test("倚音子域附件的占用计入块高，每个附件只定尺寸一次", () => {
    const lowered = lower("2>4");
    const grace = lowered.columns[0][0];
    assert(grace instanceof GraceTemporal, "expected a grace composite");
    const [member] = grace.graces;
    let measurements = 0;
    const probe: LayoutAttachment = {
        layer: "foreground", endPoints: [member],
        createGeometry({ getVisualAxis }) {
            const axis = getVisualAxis(member.track);
            measurements++;
            return { regions: [{ x: 0, y: axis - 40, w: 1, h: 40 }], paint() {} };
        },
    };
    lowered.attachments.push(probe);
    const layout = layoutDocument(lowered, layoutContext);
    // 子域内只测量一次：只读一行的几何随框架平移到最终位置，不再重测
    strictEqual(measurements, 1);
    const top = layout.attachments[0].regions[0].y;
    assert(top >= layout.hosts[0].box.y - 1e-6 && nearly(top, getLayoutBounds(layout.hosts[0], true).y), "块内附件撑到复合体内容上沿");
});

test("倚音内的显式连梁在所属子域校验：可跨小节线，不能跳过音符或倒序", () => {
    // 宿主里声明的显式梁先登记，剩余自动段按起音顺序登记
    const notes = "1@a 2@b @key(C) 3@c 4@d 5@e 6@f 7@g 1@h";
    sameAs(`{${notes}}>{7 @beam(e,f)}`, `{${notes} @beam(e,f) @beam(a,b) @beam(c,d) @beam(g,h)}>7`);

    compileValid("1 @br() @grace(4,{1/@a | 2/@b @beam(a,b)})");
    compileValid("@grace(5,{@grace(4,{1/@a 2/@b @beam(a,b)})})");
    for (const source of [
        "@grace(4,{1/@a 2/ 3/@b @beam(a,b)})",
        "1 @br() @grace(4,{1/@a 2/@b @beam(b,a)})",
        "@grace(5,{@grace(4,{1/@a 2/ 3/@b @beam(a,b)})})",
    ]) {
        const { span } = expectLayoutError(source, "E_NON_ADJACENT_BEAM");
        assert(source.slice(span.start, span.end).startsWith("@beam("), "the error must point to the explicit beam");
    }
});

test("倚音内部标签可作关系端点，子域关系不受声明位置影响", () => {
    const graceTie = layoutOf(`2>1@a 3@b @tie(a,b)`).attachments;
    assert(graceTie.length === 1 && attachmentCommands(graceTie[0]).some(command => command.kind === "path"),
        "a label written inside a grace composite must still work as a tie endpoint");
    for (const [inside, outside] of [
        [`{2@a 3@b @tie(a,b)}>1`, `{2@a 3@b}>1 @tie(a,b)`],
        [`{{2@a 3@b @tie(a,b)} & 5}>1`, `{{2@a 3@b} & 5}>1 @tie(a,b)`],
    ]) {
        const geometry = (source: string) => {
            const { layout, node } = graceLayout(source);
            return [
                ...[node, ...node.graces].map(item => layout.hostOf(item)!.box),
                ...layout.attachments.flatMap(item => item.regions),
            ]
                .map(box => [box.x, box.y, box.w, box.h].map(value => value.toFixed(6)).join())
                .sort();
        };
        deepStrictEqual(geometry(outside), geometry(inside), `the writing position must not change the grace block: ${outside}`);
    }

    // 读到另一个倚音块内关系的框不归写它的块，跟着关系画在那个块上
    const { attachments, hosts } = layoutOf(`@grace(1,{2@a 3@b}) @grace(4,{5 6 @box(@tie(a,b))})`);
    const [frame] = attachments.find(item => item.kind === "box")!.regions;
    const [first, second] = hosts.map(host => host.box);
    assert(frame.x >= first.x && frame.x + frame.w <= first.x + first.w && frame.x + frame.w < second.x,
        "the box must stay on the grace block that owns its tie");
});

test("子域附件随复合体整体平移", () => {
    const source = `@grace(1,@tuplet({2 3 4},2))`;
    const base = bracketOf(layoutOf(`${source} 5`));
    const moved = bracketOf(layoutOf(`@adjust(${source}, dx=5px, dy=-4px) 5`));
    assert(nearly(moved.x - base.x, 5) && nearly(moved.y - base.y, -4), "sub-domain geometry must follow its composite");
});
