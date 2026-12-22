import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { divLinePortName } from "../src/functions/div/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { layoutDocument } from "../src/layout/engine.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { LayoutAttachment } from "../src/layout/types.js";
import type { TemporalNodeBase } from "../src/functions/temporal.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    assert,
    attachmentCommands,
    compileValid,
    expectLoweringError,
    expectLayoutError,
    layoutContext,
    layoutOf,
    lower,
    nearly,
    parse,
    playedNotes,
    recordCommands,
} from "./helpers.js";

function layoutGrace(source: string) {
    const result = layoutOf(source);
    return { result, commands: recordCommands(result) };
}

const rectsOf = (grace: ReturnType<typeof layoutGrace>) => grace.commands.filter(command => command.kind === "rect");
const textsOf = (grace: ReturnType<typeof layoutGrace>) => grace.commands.filter(command => command.kind === "text");

const plainNote = layoutGrace(`1`).result.hosts[0];
const preGrace = layoutGrace(`2>1`);
const preGraceNode = preGrace.result.hosts[0];

test("倚音折叠成一个可见对象，但保留宿主的时值与端口", () => {
    assert(preGrace.result.hosts.length === 1, "a grace note must fold into a single visible object");
    assert(preGraceNode.node.T.equals(plainNote.node.T), "the composite must keep the host duration");
    assert(preGraceNode.box.w > plainNote.box.w, "a grace note must reserve intrinsic horizontal space");
    assert(preGraceNode.box.anchor > plainNote.box.anchor, "a pre-grace must push the host anchor to the right");
    assert(nearly(preGraceNode.ports["lyric"].x, preGraceNode.box.anchor),
        "the composite must forward the host lyric anchor instead of the grace one");
});

test("倚音比宿主小一级字号，坐在宿主基线之上的左侧", () => {
    const graceTexts = textsOf(preGrace);
    assert(graceTexts.length === 2, "a grace composite must draw both the grace and the host");
    const [hostText, graceText] = graceTexts.sort((a, b) => b.style.fontSize - a.style.fontSize);
    assert(nearly(graceText.style.fontSize / hostText.style.fontSize, 0.7),
        "a grace note must be exactly one scale step smaller than its host");
    assert(graceText.y < hostText.y, "a grace note must sit above the host baseline");
    assert(graceText.x < hostText.x, "a pre-grace must sit left of the host");
});

test("倚音中的增时线按缩小后的字号测宽，与倚音数字同宽", () => {
    // 增时线的盒宽取数字 "0" 的宽度；若沿用缩小前的字号，它会比同一倚音里的数字更宽
    for (const source of ["{1 -}>2", "2<{1 -}"]) {
        const { layout } = compileValid(source);
        const [note, dash] = (layout.hosts[0].node as GraceTemporal).graces.map(member => layout.hostOf(member)!.box.w);
        assert(nearly(dash, note), `${source}: dash ${dash} must match the grace numeral ${note}`);
    }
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
            actual.forEach((gap, i) => assert(nearly(gap, gaps[i] * 0.7 ** depth), `${source}: ${gap}`));
            deepStrictEqual(recordCommands(layoutDocument(result.lowering, layoutContext)), recordCommands(result.layout), source);
        }
    }
});

// 倚音默认就是八分音符，因此裸写也会有一条减时线；再写一个 '/' 变成十六分
test("倚音按书写时值的四分之一播放，增加减时线也缩短播放时长", () => {
    assert(rectsOf(preGrace).length === 1 && rectsOf(layoutGrace(`2/>1`)).length === 2,
        "a bare grace note renders its default eighth-note line, and an explicit div adds a second one");
    assert((preGraceNode.node as GraceTemporal).graces[0].T.equals(1, 2), "the grace member must keep its written duration for playback");
    for (const [source, duration] of [
        ["1>2", 1 / 8], ["1/>2", 1 / 16], ["2.>1", 3 / 16], ["2>1////", 1 / 32],
    ] as const) {
        // 前倚音先发声，所以它向宿主借走的演奏时值就是首个 gesture 的时长
        const steal = playedNotes(compilePlayback(lower(source)))[0].duration.toNumber();
        assert(nearly(steal, duration), `${source}: unexpected quarter-duration steal or host-half cap`);
    }
});

test("宿主的修饰在 loweringFinalize 还给宿主自己", () => {
    const hostDiv = layoutGrace(`2>1/`);
    const hostDivNode = hostDiv.result.hosts[0];
    const hostAnchorX = hostDivNode.box.x + hostDivNode.box.anchor;
    const hostDivLine = rectsOf(hostDiv).sort((a, b) => b.w - a.w)[0];
    assert(hostDivNode.ports[divLinePortName(0, "left")] !== undefined,
        "the composite must expose the host div ports so beam and tie keep working");
    assert(hostDivLine.x < hostAnchorX && hostDivLine.x + hostDivLine.w > hostAnchorX,
        "the host div line must be centred on the host anchor, not on the whole composite");
    assert(hostDivLine.x > hostDivNode.box.x,
        "the host div line must stay under the host digit instead of spanning the composite");
});

test("连续倚音合并成一条整线", () => {
    const twoGraces = layoutGrace(`{3 2}>1`);
    const twoGraceLines = rectsOf(twoGraces);
    assert(twoGraces.result.attachments.length === 1 && twoGraceLines.length === 1
        && twoGraceLines[0].w > rectsOf(preGrace)[0].w,
    "consecutive grace notes must merge into one beam line spanning both");

    const unevenGraces = layoutGrace(`{3,, 4}>4`);
    const unevenTexts = textsOf(unevenGraces).filter(command => command.style.fontSize < 18);
    assert(unevenTexts.length === 2 && nearly(unevenTexts[0].y, unevenTexts[1].y),
        "grace notes must align on their visual axis even when one carries octave dots");
    assert(rectsOf(unevenGraces).length === 1, "octave dots must not break the merged grace beam line");

    // 复合体可能又被当作宿主或和弦成员折叠进去，内层的合并仍要生效
    assert(rectsOf(layoutGrace(`6>4<{3 5}`)).length === 2 && rectsOf(layoutGrace(`{{2 3}>1}^5`)).length === 1,
        "a grace run must still merge when its composite is folded as another grace's host or into a chord");
});

test("倚音槽里的零时长标记只随块排版，不承担节奏", () => {
    const marked = layoutGrace(`{@key(F) 1}>2`);
    const markedLine = rectsOf(marked)[0];
    assert(marked.result.attachments.length === 0 && markedLine !== undefined && nearly(markedLine.w, rectsOf(preGrace)[0].w),
        "a zero-duration mark must not be beamed: the grace note keeps exactly its own div line");
    const keyText = textsOf(marked).find(command => command.text === "1=");
    assert(keyText !== undefined && markedLine.x > keyText.x,
        "the div line must stay under the grace digit, clear of the mark");

    // 标记在视觉上是隔断：它两侧的倚音不是邻居，不能连成一条跨过标记的梁
    const split = layoutGrace(`{2 @key(F) 1}>2`);
    const splitKey = split.result.hostOf((split.result.hosts[0].node as GraceTemporal).graces[1])!.box;
    const splitLines = rectsOf(split);
    assert(split.result.attachments.length === 0 && splitLines.length === 2
        && splitLines.every(line => line.x + line.w < splitKey.x || nearly(line.x + line.w, splitKey.x)
            || line.x > splitKey.x + splitKey.w || nearly(line.x, splitKey.x + splitKey.w)),
        "a mark between two grace notes must break the beam run; each side keeps its own div line");

    // 隔断只在标记处切一次，标记之后仍然相邻的倚音照常合并
    assert(layoutGrace(`{2 @key(F) 1 3}>2`).result.attachments.length === 1,
        "grace notes following the mark must still merge into one beam");
});

test("后置倚音不动宿主对齐点，两侧倚音共用一条肩线", () => {
    const postGrace = layoutGrace(`1<2`);
    const postGraceNode = postGrace.result.hosts[0];
    assert(nearly(postGraceNode.box.anchor, plainNote.box.anchor),
        "a post-grace must leave the host anchor untouched");
    const postTexts = textsOf(postGrace);
    assert(postTexts[1].x > postTexts[0].x, "a post-grace must sit right of the host");

    const bothSides = layoutGrace(`6>4<3`);
    assert(nearly(bothSides.result.hosts[0].box.h, postGraceNode.box.h),
        "a host carrying graces on both sides must not grow taller than a single-sided one");
    const bothGraceTexts = textsOf(bothSides).filter(command => command.style.fontSize < 18);
    assert(bothGraceTexts.length === 2 && nearly(bothGraceTexts[0].y, bothGraceTexts[1].y),
        "the pre-grace and the post-grace of one note must share the same shoulder line");
});

test("宿主的高八度点不抬升倚音及其钩线端点", () => {
    const relative = (source: string) => {
        const texts = textsOf(layoutGrace(source));
        const host = texts.find(c => c.text === "1")!;
        return texts.filter(c => c.text !== "1").map(g => g.y - host.y);
    };
    const plain = relative("2>1<3");
    assert(relative("2>1'''<3").every((y, i) => nearly(y, plain[i])),
        "octave dots must not move grace digits relative to the host digit");
});

test("倚音嵌套时字号逐层缩小，修饰递归还给最里层宿主", () => {
    const nestedSizes = textsOf(layoutGrace(`1>2>3`)).map(command => command.style.fontSize).sort((a, b) => b - a);
    assert(nestedSizes.length === 3 && nearly(nestedSizes[1] / nestedSizes[0], 0.7) && nearly(nestedSizes[2] / nestedSizes[1], 0.7),
        "nested grace notes must all be rendered, scaling the font size once per level");

    const nestedDivDots = layoutGrace(`1> 2,,,/>3`);
    const nestedDots = nestedDivDots.commands.filter(command => command.kind === "circle");
    const nestedDotTop = Math.min(...nestedDots.map(command => command.cy));
    const nestedDivLines = rectsOf(nestedDivDots)
        .filter(command => command.x < nestedDots[0].cx && command.x + command.w > nestedDots[0].cx);
    assert(nestedDots.length === 3 && nestedDivLines.length === 2,
        "the innermost grace host must carry its own octave dots and div lines");
    assert(nestedDivLines.every(command => command.y + command.h / 2 < nestedDotTop),
        "div lines must stay between the digit and its octave dots");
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
    assert(root(`1 > 2 @set(fontsize=30) 3`).node.size === 18 && chain.size === 18 && nearly(chain.grace.size, 18 * 0.7),
        "a later @set must not change the grace size");
});

test("和弦折叠进倚音时修饰递归交还给代表成员", () => {
    const chordGrace = layoutGrace(`{1,,, ^ 3}/>2`);
    const chordGraceDots = chordGrace.commands.filter(command => command.kind === "circle");
    const chordGraceLines = rectsOf(chordGrace);
    assert(chordGraceDots.length === 3 && chordGraceLines.length === 2,
        "a chord folded into a grace must keep its lead member's dots and div lines");
    assert(chordGraceLines.every(command =>
        command.y + command.h / 2 < Math.min(...chordGraceDots.map(dot => dot.cy))),
        "a folded chord's div lines must stay between the digit and its octave dots");
});

test("grace 外部标签穿透宿主后仍保留完整关系左操作数", () => {
    for (const relation of ["^", "&", ">"]) {
        const source = `@grace({1},{2})@x ${relation} 3`;
        assert(layoutOf(source).hosts.length > 0, `a labeled grace must remain the complete left relation operand: ${source}`);
    }
});

test("倚音局部横排保持书写列序，混合时值和零时长标记使用零间隙", () => {
    for (const source of ["{2 3/ @text(A) 4}>1", "1<{2 3/ @text(A) 4}"]) {
        const layout = layoutOf(source);
        const [{ node, box }] = layout.hosts;
        assert(node instanceof GraceTemporal, "expected a grace composite");
        const graces = node.graces.map(grace => layout.hostOf(grace)!);
        for (let index = 1; index < graces.length; index++) {
            const previous = graces[index - 1].box;
            assert(nearly(graces[index].box.x, previous.x + previous.w),
                "local columns must remain distinct and touch without duration-dependent gaps");
        }
        const width = graces.reduce((sum, grace) => sum + grace.box.w, 0);
        assert(nearly(box.w, width + layout.hostOf(node.host)!.box.w + node.ast.size * 0.7 * 0.2),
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
    const changes = compilePlayback(lower(`{@program(40) 1}>2 3`)).events
        .flatMap(event => event.kind === "program-change" ? [`${event.at.toNumber()}:${event.program}`] : []);
    assert(changes.join() === "0:40", "a state event inside a grace must stay in its time flow");
});

test("倚音可以含多个声部：同列共用锚点并纵向叠放，声部轨只属于倚音子域", () => {
    const layout = layoutOf(`{1 & 3}>2`);
    const { node } = layout.hosts[0];
    assert(layout.hosts.length === 1 && node instanceof GraceTemporal, "a multi-voice grace must still fold into one object");
    const [main, branch] = node.graceColumns[0];
    assert(node.graceColumns.length === 1 && branch !== undefined, "simultaneous voices must share one local column");
    assert(main.track.parent === node.track && branch.track.parent === main.track,
        "grace voices must stay on private tracks split from the host track");
    const [mainBox, branchBox, hostBox] = [main, branch, node.host].map(member => layout.hostOf(member)!.box);
    assert(nearly(mainBox.x + mainBox.anchor, branchBox.x + branchBox.anchor),
        "voices in one local column must share the column anchor");
    assert(branchBox.y + branchBox.h < mainBox.y, "the branch voice must stack above the main voice");

    const singleLayout = layoutOf(`1>2`);
    const single = singleLayout.hosts[0].node as GraceTemporal;
    const [singleGrace, singleHost] = [single.graces[0], single.host].map(member => singleLayout.hostOf(member)!.box);
    assert(nearly(mainBox.y - hostBox.y, singleGrace.y - singleHost.y),
        "the main voice keeps the single-voice position on the host shoulder");
    const [hook] = recordCommands(layout).filter(command => command.kind === "path");
    assert(hook?.kind === "path" && hook.commands[0].op === "M"
        && nearly(hook.commands[0].y, mainBox.y + mainBox.h),
        "the hook must start from the bottom of the whole grace block");
});

test("每个倚音声部各自连梁，零时长标记只切断所在声部", () => {
    const beams = layoutOf(`{{1 2} & {3 4}}>5`).attachments;
    assert(beams.length === 2 && Math.abs(beams[0].regions[0].y - beams[1].regions[0].y) > 1,
        "each grace voice must get its own beam at its own height");
    assert(layoutOf(`{{1 2} & {3 @key(F) 4}}>5`).attachments.length === 1,
        "a mark must only break the run of its own voice");
});

test("多声部倚音可以后置、嵌套或使用 @voices，同列声部互不重叠", () => {
    for (const source of [`5<{{1 2} & 3}`, `{{2>1} & 3}>4`, `{1 & {3>4}}>2`, `{@voices(@voice({1 2}), @voice({3 4}))}>5`]) {
        const layout = layoutOf(source);
        const { node } = layout.hosts[0];
        assert(node instanceof GraceTemporal, `expected a grace composite: ${source}`);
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
    const lowerVoice = layoutOf(`{@tuplet({1 2 3},2) & 1}>1`);
    const { node } = lowerVoice.hosts[0];
    assert(node instanceof GraceTemporal, "expected a grace composite");
    const [main, branch] = node.graceColumns[0].map(member => lowerVoice.hostOf(member)!.box);
    const bracket = bracketOf(lowerVoice);
    assert(branch.y + branch.h <= bracket.y + 1e-6 && bracket.y + bracket.h <= main.y + 1e-6,
        "a bracket on the lower voice must push the upper voice above it, as in the document");

    for (const source of [
        `{1 & @tuplet({3 4 5},2)}>2`,
        `@grace(1,@tuplet({2 3 4},2))`,
        `@grace(1,@tuplet({2 3 4},2), side=post)`,
    ]) {
        const layout = layoutOf(source);
        const { node: composite, box: compositeBox } = layout.hosts[0];
        const box = bracketOf(layout);
        assert(composite instanceof GraceTemporal && box.y >= compositeBox.y - 1e-6
            && box.y + box.h <= Math.min(...composite.graces.map(grace => layout.hostOf(grace)!.box.y)) + 1e-6,
            `the composite must contain the bracket above its graces: ${source}`);
    }
});

test("倚音子域附件的占用计入块高，每个附件只定尺寸一次", () => {
    const lowered = lower("2>4");
    const grace = lowered.columns[0][0];
    assert(grace instanceof GraceTemporal, "expected a grace composite");
    const [member] = grace.graces;
    const depths: number[] = [];
    const probe: LayoutAttachment = {
        layer: "foreground", endPoints: [member],
        createGeometry({ getVisualAxis }) {
            const axis = getVisualAxis(member.track);
            depths.push(axis);
            return { regions: [{ x: 0, y: axis - 40, w: 1, h: 40 }], paint() {} };
        },
    };
    lowered.attachments.push(probe);
    const layout = layoutDocument(lowered, layoutContext);
    // 子域内只测量一次：只读一行的几何随框架平移到最终位置，不再重测
    strictEqual(depths.length, 1);
    const top = layout.attachments[0].regions[0].y;
    assert(top >= layout.hosts[0].box.y - 1e-6 && nearly(top, getLayoutBounds(layout.hosts[0], true).y), "块内附件撑到复合体内容上沿");
});

test("倚音内的显式连梁在所属子域校验：可跨小节线，不能跳过音符或倒序", () => {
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
            const layout = layoutOf(source);
            const { node } = layout.hosts[0];
            assert(node instanceof GraceTemporal, `expected a grace composite: ${source}`);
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
    const source = `@grace(1,@tuplet({2 3 4},2)) 5`;
    const base = bracketOf(layoutOf(source));
    const moved = bracketOf(layoutOf(`@adjust(${source.slice(0, -2)}, dx=5px, dy=-4px) 5`));
    assert(nearly(moved.x - base.x, 5) && nearly(moved.y - base.y, -4), "sub-domain geometry must follow its composite");
});
