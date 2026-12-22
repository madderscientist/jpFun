import { test } from "node:test";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { sizeOf, type TemporalNodeBase } from "../src/functions/temporal.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { LayoutHost } from "../src/layout/types.js";
import { compileScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    assert,
    commandsOfKind,
    compileValid,
    expectLayoutError,
    expectLoweringError,
    layoutOf,
    lower,
    nearly,
    playedNotes,
    recordCommands,
} from "./helpers.js";

type Layout = ReturnType<typeof layoutOf>;

/** 按文字内容查找绘制出的文字命令 */
const textCommands = (source: string) => {
    const commands = recordCommands(layoutOf(source)).filter(command => command.kind === "text");
    return (text: string) => commands.find(command => command.text === text)!;
};

const callObject = (layout: Layout, name: string) => layout.hosts.find(({ node }) =>
    node.ast instanceof ASTFunctionNode && node.ast.callName === name)!;

const CONTENT_LEFT = 40;
const CONTENT_RIGHT = 754;
const PAGE_CENTER = (CONTENT_LEFT + CONTENT_RIGHT) / 2;
// 居中由两根强弹簧的对称性保证，但求解器按合力收敛，落到坐标上留下亚像素残差
const SOLVER_TOLERANCE = 0.05;

const textObjects = (source: string | Layout) => {
    const found = new Map<string, LayoutHost>();
    for (const object of (typeof source === "string" ? layoutOf(source) : source).hosts) {
        const ast = object.node.ast;
        if (!(ast instanceof ASTFunctionNode) || ast.callName !== "text"
            || !("text" in ast) || typeof ast.text !== "string") continue;
        if (!found.has(ast.text)) found.set(ast.text, object);
    }
    return found;
};

const textBoxes = (source: string | Layout) =>
    Object.fromEntries([...textObjects(source)].map(([text, object]) => [text, object.box]));

test("head 三槽分别合列，所有行共用一个纵向分组，标题与同行正文共轴", () => {
    const { lowering, layout } = compileValid(`@head(left={"L1" "L2"}, center={\n"T"\n"C"\n}, right="R") 1`);
    const columns = lowering.columns.filter(column => column[0].kind === "text");
    assert(columns.length === 3 && columns[0].length === 2 && columns[1].length === 2 && columns[2].length === 1,
        "同槽的文字对齐，不跨槽合列");
    const { groups } = lowering.rootTrack;
    const rows = columns.flat().map(node => node.track);
    assert(groups.length === 1 && new Set(rows).size === 5 && rows.every((row, i) => row === groups[0].members[i]),
        "三槽按书写顺序各取独立的行");
    const title = textBoxes(layout).T;
    const note = callObject(layout, "note").box;
    assert(nearly(title.y + title.visualAxis, note.y + note.visualAxis), "没有跨越的附件时沿用宿主轴");
});

test("head 分开左中右三槽，center 不受两侧宽度影响", () => {
    const source = `@head(
        left={@text(L)},
        center={@text(C)},
        right={@text(R)}
    ) @br() 1`;
    const text = textCommands(source);
    assert(text("L").x < text("C").x && text("C").x < text("R").x, "head slots must form distinct horizontal regions");
    const centerBox = textObjects(source).get("C")!.box;
    assert(Math.abs(centerBox.x + centerBox.w / 2 - PAGE_CENTER) < SOLVER_TOLERANCE,
        "center slot must align to the page content center");
    for (const [leftText, rightText] of [["LLLLLLLLLLLLLLLLLLLL", "R"], ["L", "RRRRRRRRRRRRRRRRRRRR"]]) {
        const box = textObjects(
            `@head(left={@text(${leftText})}, center={@text(C)}, right={@text(${rightText})}) @br() 1`
        ).get("C")!.box;
        assert(nearly(box.x + box.w / 2, centerBox.x + centerBox.w / 2),
            `wider side slots must not move the center: ${leftText}, ${rightText}`);
    }
});

test("侧槽各行贴住纸面左右边缘", () => {
    const layout = layoutOf(`H.signature: 1=C 4/4
H.tempo: 94
H.author: 作者
@br()
1`);
    const [key, tempo, author] = ["key", "tempo", "text"].map(name => callObject(layout, name));
    assert(Math.abs(key.box.x - CONTENT_LEFT) < SOLVER_TOLERANCE
        && Math.abs(tempo.box.x - CONTENT_LEFT) < SOLVER_TOLERANCE,
        "every left row must start at the page content left edge");
    assert(Math.abs(author.box.x + author.box.w - CONTENT_RIGHT) < SOLVER_TOLERANCE,
        "the right slot must end at the page content right edge");
});

test("head 侧栏底部对齐且较高侧贴住标题下侧", () => {
    const boxes = textBoxes(`@head(
        left={@text(L1) @text(L2) @text(L3)},
        center={@text(T, 2em)},
        right={@text(R)}
    )`);
    const left = [boxes.L1, boxes.L2, boxes.L3];
    const leftTop = Math.min(...left.map(box => box.y));
    assert(nearly(Math.max(...left.map(box => box.y + box.h)), boxes.R.y + boxes.R.h),
        "left and right slots must share one bottom edge");
    assert(nearly(leftTop, boxes.T.y + boxes.T.h), "the taller side slot must start at the title bottom");
    assert(boxes.R.y > leftTop, "the shorter side slot must start lower above the shared bottom");
});

test("标题因越过它的连音线让位时，两侧仍贴住标题下侧并共底", () => {
    for (const source of [
        "1@a @head(left=@text(L,2em),center=@text(T),right=@text(R)) 2@b @tie(a,b)",
        "1@a @head(left=@text(L),center=@text(T,2em),right=@text(R)) @br() 2@b @tie(a,b)",
    ]) {
        const layout = layoutOf(source);
        const { L, T, R } = textBoxes(layout);
        const note = getLayoutBounds(callObject(layout, "note"));
        assert(T.y > note.y + note.h || nearly(T.y, note.y + note.h), source);
        assert(nearly(L.y + L.h, R.y + R.h) && nearly(Math.min(L.y, R.y), T.y + T.h), source);
    }
});

test("同一处源码多次展开的谱头各有自己的行，与等价的字面谱头排法相同", () => {
    const texts = (source: string) => recordCommands(layoutOf(source)).flatMap(command => command.kind === "text" ? [command] : []);
    const expanded = texts(`@set(hh=@fun({@head(left={"L" "A"},center="T",gap=@g)},g)) @hh(0px) @br() @hh(30px)`);
    const literal = texts(`@head(left={"L" "A"},center="T",gap=0px) @br() @head(left={"L" "A"},center="T",gap=30px)`);
    assert(expanded.length === literal.length && expanded.every((command, i) =>
        command.text === literal[i].text && nearly(command.x, literal[i].x) && nearly(command.y, literal[i].y)), "macro heads");
});

test("head 以 center 首个有视觉占用的行作为标题行", () => {
    const boxes = textBoxes(`@head(
        left={@text(L)},
        center={@set(foo=bar) @text(T, 2em)}
    )`);
    assert(nearly(boxes.L.y, boxes.T.y + boxes.T.h),
        "non-visual center rows must not detach side slots from the title bottom");
});

test("head 三槽独立计算内部行距", () => {
    const positions = (rightSize: string) => Object.fromEntries([...textObjects(`@head(
            left={@text(L1) @text(L2)},
            center={@text(C1) @text(C2) @text(C3)},
            right={@text(R1, ${rightSize}) @text(R2)}
        )`)].map(([text, object]) => [text, object.box.y + object.box.visualAxis]));
    const normal = positions("1em");
    const tallRight = positions("3em");
    assert(nearly(normal.C3 - normal.C2, tallRight.C3 - tallRight.C2),
        "right row height must not change center row spacing");
    assert(nearly(normal.L2 - normal.L1, tallRight.L2 - tallRight.L1),
        "right row height must not change left row spacing");
    assert(tallRight.R2 - tallRight.R1 > normal.R2 - normal.R1,
        "right row height must still affect later rows in the right slot");
});

test("head 行间距默认 5px 并支持 gap 参数", () => {
    const rowGap = (gap = "") => {
        const objects = textObjects(`@head(center={@text(A) @text(B)}${gap})`);
        const first = objects.get("A")!.box;
        const second = objects.get("B")!.box;
        return second.y - first.y - first.h;
    };
    assert(nearly(rowGap(), 5), "head rows must use the default 5px gap");
    assert(nearly(rowGap(", gap=11px"), 11), "the head gap argument must override the default");
});

test("head 侧栏按顶层元素紧凑排列", () => {
    const layout = layoutOf(`H.left: @key(D4)@meter(4,4)
H.left: @tempo(96)@text("96")
H.right: {@text(A) @text(B)}`);
    const [key, meter, tempo] = ["key", "meter", "tempo"].map(name => callObject(layout, name));
    const texts = textObjects(layout);
    const [text, rightA, rightB] = ["96", "A", "B"].map(name => texts.get(name)!);
    const gap = sizeOf(key.node) * 0.25;
    assert(nearly(meter.box.x - key.box.x - key.box.w, gap),
        "left key and meter must use the fixed item gap");
    assert(nearly(text.box.x - tempo.box.x - tempo.box.w, gap),
        "left tempo and text must use the fixed item gap");
    assert(nearly(rightB.box.x - rightA.box.x - rightA.box.w, gap),
        "right items must preserve writing order with the fixed item gap");
});

test("head 拒绝正时长内容", () => {
    for (const source of [
        "@head(center={1})",
        "@head(left=@rest(2))",
        "@head(center=@up(@rest(2), @text(X)))",
        "@head(right=@grace(@rest(2), 1))",
        "@head(center=@head(right=@rest(2)))",
        "@stack({@head(left=@rest(2))}, {@text(X)})",
    ]) {
        expectLoweringError(`@meter(4,4) ${source}`, "E_HEAD_NONZERO_DURATION");
    }
});

test("head 的末边界校验支持多个、嵌套和并行谱头", () => {
    for (const source of [
        "@head(left=@text(L)) @head(right=@text(R))",
        "@head(center=@head(right=@text(R)))",
        "@stack({@head(left=@text(L))}, {@head(right=@text(R))})",
    ]) {
        assert(lower(source).duration.isZero(), "zero-duration heads must remain valid");
    }
});

test("head 铺满所在的行宽：嵌套或与并列的谱头交错时报错，先后排列的谱头照常", () => {
    for (const source of [
        "@head(center=@head(right=@text(R)))",
        "@head(center={@text(A)}, right={@head(right=@text(R))})",
        "@stack({@head(center=@text(A))}, {@head(center=@text(B))})",
    ]) expectLayoutError(source, "E_HEAD_OVERLAP");
    layoutOf("@head(center=@text(A)) @head(center=@text(B))");
});

test("连续 H 声明合并为一个谱头且一次声明一行，空行分段", () => {
    const source = `H.title: 标题
H.subtitle: 副标题
H.author: 作者
H.left: @text(A) @text(B)
@br()
1`;
    const text = textCommands(source);
    assert(text("标题").y < text("副标题").y, "title and subtitle must occupy consecutive center rows");
    assert(nearly(text("A").y, text("B").y), "one H declaration must remain one visual row");
    const headCount = (score: string) => compileScore(score).ast.content
        .filter(node => node instanceof ASTFunctionNode && node.callName === "head").length;
    assert(headCount(source) === 1, "consecutive H declarations must compile as one head block");
    assert(headCount(`H.title: A\n\nH.title: B`) === 2, "a blank line must start a new head block");

    const boxes = textObjects(source);
    for (const name of ["标题", "副标题"]) {
        const box = boxes.get(name)!.box;
        assert(Math.abs(box.x + box.w / 2 - PAGE_CENTER) < SOLVER_TOLERANCE,
            "every center row must sit on the page content centre line");
    }
});

test("H 显式 call 与 brace 的内部换行不终止声明", () => {
    const text = textCommands(`H.center: {@text(A)
@text(B)}
H.right: @text("R1
R2")
@br()
1`);
    assert(nearly(text("A").y, text("B").y), "brace-internal newline must remain inside one head row");
    assert(text("R1").y < text("R2").y, "call-internal newline must remain inside one text call");
});

test("H.author 多行共享右边缘", () => {
    const source = `H.author: 短
H.author: 很长的作者信息
@br()
1`;
    const commands = commandsOfKind(source, "text").filter(command => command.text === "短" || command.text === "很长的作者信息");
    assert(commands.length === 2 && nearly(commands[0].x, commands[1].x)
        && commands.every(command => command.style.textAlign === "right"),
    "author rows must share one right-aligned anchor");
});

test("head 与 H 内容使用完整全局 attachment 生命周期", () => {
    for (const [source, texts, width] of [
        ["@head(center={@box(@text(测试), padding=0.2em)}) @br() 1", ["测试"], undefined],
        ["H.title: @box({@text(A) @text(B)}, width=300px)\n@br()\n1", ["A", "B"], 300],
    ] as const) {
        const commands = recordCommands(layoutOf(source));
        const box = commands.find(command => command.kind === "rect");
        assert(box && (width === undefined || nearly(box.w, width)),
            `box inside head must be painted and run its global horizontal hook: ${source}`);
        assert(texts.every(text => commands.some(command => command.kind === "text" && command.text === text)),
            `box content inside head must remain visible: ${source}`);
    }
});

// 侧槽在弹簧链上收缩成一个点，但块内的相对布局保留在刚性列的偏移里
test("侧槽内的定宽 box 保留自己的宽度且不影响 center", () => {
    const source = `H.left: @box({@text(A) @text(B)}, width=300px)
H.title: 标题
@br()
1`;
    const box = recordCommands(layoutOf(source)).find(command => command.kind === "rect");
    assert(box && nearly(box.w, 300), "a fixed-width box inside a side slot must keep its width");
    const title = textObjects(source).get("标题")!.box;
    assert(Math.abs(title.x + title.w / 2 - PAGE_CENTER) < SOLVER_TOLERANCE,
        "a fixed-width box inside a side slot must not shift the center slot");
});

test("H 调号速度作用于正文并保留源码范围", () => {
    const source = `H.signature: 1 = D4  4 / 4\nH.tempo: 90\n@br()\n1 2 3 4 |`;
    const layout = layoutOf(source);
    const spanOf = (name: string) => {
        const { start, end } = callObject(layout, name).node.ast.sourceSpan;
        return source.slice(start, end);
    };
    assert(spanOf("key") === "1 = D4" && spanOf("meter") === "4 / 4", "key and meter must keep their source spans");
    const note = callObject(layout, "note").node as TemporalNodeBase & { resolvedMidi: number };
    assert(note.resolvedMidi === 62 && playedNotes(compilePlayback(lower(source)))[0].bpm === 90, "head state applies to score");
});

test("侧槽紧凑排列按含留白的完整占用避让", () => {
    const layout = layoutOf("@head(left={{@adjust(@text(A),dr=40px) @text(B)}})");
    const texts = textObjects(layout);
    const a = getLayoutBounds(texts.get("A")!);
    assert(texts.get("B")!.box.x >= a.x + a.w - 1e-6, "右侧加宽的留白不能被下一项占用");
});
test("只做横排时页眉各槽也已落位", () => {
    const source = `@head(center={@text(T)}, right={@text(Author)})`;
    const xs = (layout: Layout) => layout.hosts.filter(host => host.node.kind === "text").map(host => host.box.x);
    const [horizontal, full] = [xs(compileScore(source, { horizontalOnly: true }).layout), xs(compileScore(source).layout)];
    assert(horizontal.length === 2 && horizontal.every((x, i) => nearly(x, full[i])), "横排结果的页眉横坐标必须与完整排版一致");
});
test("侧槽里的框从版心左缘起算，不被槽内成员的偏移挤出页面", () => {
    const layout = layoutOf(`@head(标题, left={{@box({"A" "B"}, padding=10px) "C"}})`);
    const [frame] = layout.attachments.filter(attachment => attachment.kind === "box").flatMap(attachment => attachment.regions);
    const left = Math.min(...layout.hosts.map(host => getLayoutBounds(host).x));
    assert(frame.x >= left - 1e-6, "框不能越过侧槽最左的主体");
});