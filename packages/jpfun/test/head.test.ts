import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { HeadNode } from "../src/functions/head/index.js";
import { sizeOf } from "../src/functions/temporal.js";
import { TextNode } from "../src/functions/text/index.js";
import { getLayoutBounds } from "../src/layout/host.js";
import type { LayoutHost } from "../src/layout/types.js";
import { compileScore } from "../src/pipeline.js";
import {
    assert, assertNear, commandsOfKind, compileValid, expectDiagnostics, expectLayoutError, expectLoweringError,
    firstRegion, layoutOf, lower, nearly, notesOf, recordCommands,
} from "./helpers.js";

type Layout = ReturnType<typeof layoutOf>;

/** 按文字内容查找绘制出的文字命令 */
const textCommands = (source: string | Layout) => {
    const commands = commandsOfKind(source, "text");
    return (text: string) => commands.find(command => command.text === text)!;
};

const callObject = (layout: Layout, name: string) => layout.hosts.find(({ node }) =>
    node.ast instanceof ASTFunctionNode && node.ast.callName === name)!;

const CONTENT_LEFT = 40;
const CONTENT_RIGHT = 754;
const PAGE_CENTER = (CONTENT_LEFT + CONTENT_RIGHT) / 2;
// 居中由两根强弹簧的对称性保证，但求解器按合力收敛，落到坐标上留下亚像素残差
const SOLVER_TOLERANCE = 0.05;

function textBoxes(source: string | Layout) {
    const boxes: Record<string, LayoutHost["box"]> = Object.create(null);
    for (const { node, box } of layoutOf(source).hosts) {
        if (node.ast instanceof TextNode) boxes[node.ast.text] ??= box;
    }
    return boxes;
}

function expectCentered(box: LayoutHost["box"]) {
    assert(Math.abs(box.x + box.w / 2 - PAGE_CENTER) < SOLVER_TOLERANCE, "center slot must align to the page content center");
}

test("head 三槽分别合列，所有行共用一个纵向分组，标题与同行正文共轴", () => {
    const { lowering, layout } = compileValid(`@head(left={"L1" "L2"}, center={\n"T"\n"C"\n}, right="R") 1`);
    const columns = lowering.columns.filter(column => column[0].kind === "text");
    deepStrictEqual(columns.map(column => column.length), [2, 2, 1], "同槽的文字对齐，不跨槽合列");
    const { groups } = lowering.rootTrack;
    const rows = columns.flat().map(node => node.track);
    assert(groups.length === 1 && new Set(rows).size === 5 && rows.every((row, i) => row === groups[0].members[i]),
        "三槽按书写顺序各取独立的行");
    const title = textBoxes(layout).T;
    const note = callObject(layout, "note").box;
    assertNear(title.y + title.visualAxis, note.y + note.visualAxis, "没有跨越的附件时沿用宿主轴");
});

test("head 分开左中右三槽，center 不受两侧宽度影响", () => {
    const head = (left: string, right: string) =>
        layoutOf(`@head(left={@text(${left})}, center={@text(C)}, right={@text(${right})}) @br() 1`);
    const layout = head("L", "R");
    const text = textCommands(layout);
    assert(text("L").x < text("C").x && text("C").x < text("R").x, "head slots must form distinct horizontal regions");
    const center = textBoxes(layout).C;
    expectCentered(center);
    for (const [left, right] of [["L".repeat(20), "R"], ["L", "R".repeat(20)]]) {
        const box = textBoxes(head(left, right)).C;
        assertNear(box.x + box.w / 2, center.x + center.w / 2, `${left}, ${right}`);
    }
});

test("侧槽各行贴住纸面左右边缘，作者各行共享右对齐锚点", () => {
    const layout = layoutOf(`H.signature: 1=C 4/4
H.tempo: 94
H.author: 短
H.author: 很长的作者信息
@br()
1`);
    for (const name of ["key", "tempo"]) assert(Math.abs(callObject(layout, name).box.x - CONTENT_LEFT) < SOLVER_TOLERANCE);
    const authors = commandsOfKind(layout, "text").filter(command => ["短", "很长的作者信息"].includes(command.text));
    deepStrictEqual(authors.map(author => author.style.textAlign), ["right", "right"]);
    assertNear(authors[0].x, authors[1].x);
    const boxes = textBoxes(layout);
    for (const author of authors) {
        const { x, w } = boxes[author.text];
        assert(Math.abs(x + w - CONTENT_RIGHT) < SOLVER_TOLERANCE);
    }
});

test("head 侧栏共底，较高侧贴住 center 首个可见标题的下沿", () => {
    const boxes = textBoxes(`@head(
        left={@text(L1) @text(L2) @text(L3)},
        center={@set(foo=bar) @text(T, 2em)},
        right={@text(R)}
    )`);
    const left = [boxes.L1, boxes.L2, boxes.L3];
    const leftTop = Math.min(...left.map(box => box.y));
    assertNear(Math.max(...left.map(box => box.y + box.h)), boxes.R.y + boxes.R.h,
        "left and right slots must share one bottom edge");
    assertNear(leftTop, boxes.T.y + boxes.T.h, "the taller side slot must start at the title bottom");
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
    const expanded = commandsOfKind(`@set(hh=@fun({@head(left={"L" "A"},center="T",gap=@g)},g)) @hh(0px) @br() @hh(30px)`, "text");
    const literal = commandsOfKind(`@head(left={"L" "A"},center="T",gap=0px) @br() @head(left={"L" "A"},center="T",gap=30px)`, "text");
    assert(expanded.length === literal.length && expanded.every((command, i) =>
        command.text === literal[i].text && nearly(command.x, literal[i].x) && nearly(command.y, literal[i].y)), "macro heads");
});

test("head 三槽独立计算内部行距", () => {
    const positions = (rightSize: string) => {
        const boxes = textBoxes(`@head(
            left={@text(L1) @text(L2)},
            center={@text(C1) @text(C2) @text(C3)},
            right={@text(R1, ${rightSize}) @text(R2)}
        )`);
        return Object.fromEntries(Object.entries(boxes).map(([text, box]) => [text, box.y + box.visualAxis]));
    };
    const normal = positions("1em");
    const tallRight = positions("3em");
    assertNear(normal.C3 - normal.C2, tallRight.C3 - tallRight.C2,
        "right row height must not change center row spacing");
    assertNear(normal.L2 - normal.L1, tallRight.L2 - tallRight.L1,
        "right row height must not change left row spacing");
    assert(tallRight.R2 - tallRight.R1 > normal.R2 - normal.R1,
        "right row height must still affect later rows in the right slot");
});

test("head 行间距默认 5px 并支持 gap 参数", () => {
    const rowGap = (gap = "") => {
        const { A, B } = textBoxes(`@head(center={@text(A) @text(B)}${gap})`);
        return B.y - A.y - A.h;
    };
    assertNear(rowGap(), 5, "head rows must use the default 5px gap");
    assertNear(rowGap(", gap=11px"), 11, "the head gap argument must override the default");
});

test("head 侧栏按顶层元素紧凑排列", () => {
    const layout = layoutOf(`H.left: @key(D4)@meter(4,4)
H.left: @tempo(96)@text("96")
H.right: {@text(A) @text(B)}`);
    const [key, meter, tempo] = ["key", "meter", "tempo"].map(name => callObject(layout, name));
    const boxes = textBoxes(layout);
    const gap = sizeOf(key.node) * 0.25;
    for (const [left, right] of [[key.box, meter.box], [tempo.box, boxes["96"]], [boxes.A, boxes.B]]) {
        assertNear(right.x - left.x - left.w, gap, "side slot items must retain their fixed gap");
    }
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

test("连续 H 声明整组交给注册的 head，每条声明占一行", context => {
    class MyHead extends HeadNode {}
    const parse = context.mock.method(MyHead, "parse");
    const group = "H.title: 标题\r\nH.subtitle: 副标题\r\nH.left: @text(A) @text(B) H.author: 作者";
    const { layout } = compileValid(`${group}\n`, { functions: [MyHead, TextNode] });
    strictEqual(parse.mock.callCount(), 1);
    const call = parse.mock.calls[0].arguments[1];
    assert(call.typed && call.args.size === 3);
    deepStrictEqual(call.span, { start: 0, end: group.length });

    const boxes = textBoxes(layout);
    assert(boxes["标题"].y < boxes["副标题"].y);
    assertNear(boxes.A.y, boxes.B.y);
    for (const name of ["标题", "副标题"]) expectCentered(boxes[name]);
});

test("空行和被忽略的标签都会切断谱头分组", () => {
    const cases = [["\n\n"], ["\r\n \r\n"], ["\r \n"], ["\n@orphan ", "W_LABEL_WITHOUT_TARGET"]];
    for (const [separator, ...warnings] of cases) {
        const { ast } = expectDiagnostics(`H.title: A${separator}H.author: B`, ...warnings);
        strictEqual(ast.content.filter(node => node instanceof HeadNode).length, 2, separator);
    }
});

test("H 显式 call 与 brace 的内部换行不终止声明", () => {
    const text = textCommands(`H.center: {@text(A)
@text(B)}
H.right: @text("R1
R2")
@br()
1`);
    assertNear(text("A").y, text("B").y, "brace-internal newline must remain inside one head row");
    assert(text("R1").y < text("R2").y, "call-internal newline must remain inside one text call");
});

test("head 与 H 内容使用完整全局 attachment 生命周期", () => {
    for (const [source, texts, width] of [
        ["@head(center={@box(@text(测试), padding=0.2em)}) @br() 1", ["测试"], undefined],
        ["H.title: @box({@text(A) @text(B)}, width=300px)\n@br()\n1", ["A", "B"], 300],
    ] as const) {
        const commands = recordCommands(source);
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
    const layout = layoutOf(source);
    assertNear(commandsOfKind(layout, "rect")[0].w, 300, "side box width");
    expectCentered(textBoxes(layout)["标题"]);
});

test("H 调号速度作用于正文并保留源码范围", () => {
    const source = `H.signature: 1 = D4  4 / 4\nH.tempo: 90\n@br()\n1 2 3 4 |`;
    const layout = layoutOf(source);
    const spanOf = (name: string) => {
        const { start, end } = callObject(layout, name).node.ast.sourceSpan;
        return source.slice(start, end);
    };
    assert(spanOf("key") === "1 = D4" && spanOf("meter") === "4 / 4", "key and meter must keep their source spans");
    const { node } = callObject(layout, "note");
    assert("resolvedMidi" in node && node.resolvedMidi === 62);
    strictEqual(notesOf(source)[0].bpm, 90);
});

test("侧槽紧凑排列按含留白的完整占用避让", () => {
    const layout = layoutOf("@head(left={{@adjust(@text(A),dr=40px) @text(B)}})");
    const a = getLayoutBounds(layout.hosts.find(({ node }) => node.ast instanceof TextNode && node.ast.text === "A")!);
    assert(textBoxes(layout).B.x >= a.x + a.w - 1e-6, "右侧加宽的留白不能被下一项占用");
});

test("只做横排时页眉各槽也已落位", () => {
    const source = `@head(center={@text(T)}, right={@text(Author)})`;
    const xs = (layout: Layout) => layout.hosts.filter(host => host.node.kind === "text").map(host => host.box.x);
    const horizontal = xs(compileScore(source, { horizontalOnly: true }).layout);
    const full = xs(layoutOf(source));
    assert(horizontal.length === 2 && horizontal.every((x, i) => nearly(x, full[i])), "横排结果的页眉横坐标必须与完整排版一致");
});

test("侧槽里的框从版心左缘起算，不被槽内成员的偏移挤出页面", () => {
    const layout = layoutOf(`@head(标题, left={{@box({"A" "B"}, padding=10px) "C"}})`);
    const frame = firstRegion(layout, "box");
    const left = Math.min(...layout.hosts.map(host => getLayoutBounds(host).x));
    assert(frame.x >= left - 1e-6, "框不能越过侧槽最左的主体");
});
