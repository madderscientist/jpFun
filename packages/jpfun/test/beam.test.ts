import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { divLinePortName } from "../src/functions/div/index.js";
import { TemporalNodeBase } from "../src/functions/temporal.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import type { LayoutHost, Rect } from "../src/layout/types.js";
import {
    assert, assertNear, attachmentCommands, commandsOfKind, expectLayoutError,
    expectSameHostXs, layoutContext, layoutOf, lower, recordCommands,
} from "./helpers.js";

const manual = "@set(div.autobeam=false)";
const rectCount = (layout: DocumentLayoutResult) => commandsOfKind(layout, "rect").length;

function expectBeams(cases: readonly (readonly [string, number])[]) {
    for (const [source, count] of cases) strictEqual(layoutOf(source).attachments.length, count, source);
}

/** 只数梁自身绘制的线，排除音符上的局部减时线。 */
function layoutWithBeam(source: string, count: number) {
    const layout = layoutOf(source);
    strictEqual(layout.attachments.length, 1, source);
    const lines = attachmentCommands(layout.attachments[0]).filter(command => command.kind === "rect");
    strictEqual(lines.length, count, source);
    return { layout, lines };
}

function expectEndpoints(line: Rect, start: LayoutHost, end: LayoutHost) {
    assertNear(line.x, start.box.x + start.ports[divLinePortName(0, "left")].x);
    assertNear(line.x + line.w, end.box.x + end.ports[divLinePortName(0, "right")].x);
}

test("相邻分割音符自动连梁，连梁内的音符间距更紧凑", () => {
    const source = "1/ 2// 3/";
    const auto = layoutOf(source);
    const disabled = layoutOf(`${manual} ${source}`);
    deepStrictEqual([auto.attachments.length, disabled.attachments.length], [1, 0]);
    for (let i = 1; i < disabled.hosts.length; i++) {
        const gap = auto.hosts[i].box.x - auto.hosts[i - 1].box.x;
        assert(gap < disabled.hosts[i].box.x - disabled.hosts[i - 1].box.x, "连梁内侧应比独立分割音符更紧凑");
    }
    // 自动连梁合并共享层并保留一条内层短梁；关闭后各自在本地绘制
    deepStrictEqual([rectCount(auto), rectCount(disabled)], [2, 4]);
});

test("一个 div 作用域总是连成一条梁，层数决定线数，autobeam=false 不断开作用域内部", () => {
    const { layout } = layoutWithBeam("@div({1 2 -}, 2)", 2);
    assert(layout.attachments[0].regions[0].w > 0);
    const disabled = layoutOf(`${manual} @div({1 2}, 1)`);
    strictEqual(disabled.attachments.length, 1);
    strictEqual(rectCount(disabled), 1);
});

test("autobeam 可以只关掉单个 div", () => expectBeams([
    [`1/ @div(2, 1) 3/`, 1],
    // 被关掉的 div 是分隔符而不是被跳过，所以两侧也连不起来
    [`1/ @div(2, 1, autobeam=false) 3/`, 0],
    // n=0 的空操作 div 或不产生可见事件的兄弟 div 不应污染复合宿主的作用域与 autobeam
    [`@div({@up(1/, 3) | @up(2/, 4)}, 0)`, 0],
    [`@div(@up(1/, 3), 0, autobeam=false) 2/`, 1],
    [`{@div(@set(bpm=120), 1, autobeam=false) 1/} ^ 3 2/`, 1],
]));

test("自动连梁在拍点、换行、小节线、文字与并行轨处分组", () => expectBeams([
    [`1/ 2/ 3/ 4/`, 2],
    [`1/ 2// @br() 1/2/`, 2],
    [`1// 2// | 3// 4// 5// 6//`, 2],
    [`1// @text("barrier") 2//`, 0],
    [`@stack({1// 2//}, {3// 4//})`, 2],
    [`@div({@div({1 2}, 1) 3}, 1)`, 1],
]));

test("同一 div 内连成一组的减时线不能跨谱面行", () => {
    for (const source of [`{1 2 @br() 3 4}/`, `@div({1 @br() @br() @br() 2}, 2)`, `0 {{1 2}/ @br() 3}/`]) {
        const { span } = expectLayoutError(source, "E_DIV_CROSS_LINE");
        // 报错范围是最外层 div，而不是某个端点
        strictEqual(source.slice(span.start, span.end), source.replace(/^0 /, ""), source);
    }
});

// 6/8、行中切换与折叠 @meter 的分组由下一个用例按实际端点检查
test("自动连梁随 @meter 拍号切换分拍单位与小节相位", () => expectBeams([
    [`@meter(3,8) | 1/ 2/ 3/ |`, 1],
    [`@meter(9,8) | 1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ |`, 3],
    [`@meter(12,8) | 1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ |`, 4],
    [`@meter(6,16) | 1// 2// 3// 4// 5// 6// |`, 2],
    [`@meter(6,16) | 1/. 2// 3// 4// |`, 1],
    // 2/8 中八分音符是整拍，只有十六分音符在拍内连梁
    [`@meter(2,8) | 1/ 2/ |`, 0],
    [`@meter(2,8) | 1// 2// 3// 4// |`, 2],
    [`@meter(2,8) | 1// 2/ 3// |`, 0],
    // 简谱 2/2 仍按四分音符分拍
    [`@meter(2,2) | 1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ |`, 4],
    [`H.signature: 1=C 6/8\n1/ 2/ 3/ 4/ 5/ 6/ |`, 2],
    [`@meter(6,8) 1/ 2/ 3/ | @meter(0,0) 1/ 2/ 3/ 4/ 5/ 6/`, 4],
]));

test("自动连梁的实际端点遵循拍号、切换位置及同列最终拍号", () => {
    const cases: [string, number[][]][] = [
        ["@meter(6,8) | 1/ 2/ 3/ 4/ 5/ 6/ |", [[0, 0.5, 1], [1.5, 2, 2.5]]],
        ["@meter(2,4) 1/ 2/ 3/ 4/ @meter(6,8) 1/ 2/ 3/ 4/ 5/ 6/",
            [[0, 0.5], [1, 1.5], [2, 2.5, 3], [3.5, 4, 4.5]]],
        ["1/ {2/ ^ @meter(6,8)} 3/ 4/ 5/ 6/ 7/", [[0.5, 1, 1.5], [2, 2.5, 3]]],
        // 折叠成员按实际回调顺序生效，不是按源码顺序。
        ["1/ {2/ ^ @meter(6,8) ^ @meter(2,8)} 3/ 4/ 5/ 6/ 7/",
            [[0.5, 1, 1.5], [2, 2.5, 3]]],
        ["1/ {2/ ^ @meter(2,8) ^ @meter(6,8)} 3/ 4/", []],
    ];
    for (const [source, expected] of cases) {
        const lowered = lower(source);
        const layout = layoutDocument(lowered, layoutContext);
        const beams = lowered.attachments.filter(attachment => "kind" in attachment && attachment.kind === "beam");
        const groups = beams.map(attachment => {
            assert("endPoints" in attachment && Array.isArray(attachment.endPoints),
                "automatic beam must expose its actual endpoints");
            return attachment.endPoints.map((node: unknown) => {
                assert(node instanceof TemporalNodeBase, "beam endpoint must be a temporal node");
                return node.t.toNumber();
            });
        });
        deepStrictEqual(groups, expected, source);
        strictEqual(layout.attachments.filter(a => a.kind === "beam").length, groups.length);
    }
});

test("显式 @beam 只连接相邻端点，线宽随端点字号缩放", () => {
    const [small, large] = [20, 40].map(size => {
        const layout = layoutOf(`${manual} 1/@a 2/@b @beam(a,b)`, size);
        const lines = commandsOfKind(layout, "rect");
        strictEqual(layout.attachments.length, 1);
        strictEqual(lines.length, 1);
        return lines[0].h;
    });
    assertNear(large, small * 2);
    strictEqual(commandsOfKind(`@div({1@a 2@b @beam(a,b)}, 1)`, "rect").length, 1);

    for (const source of [
        `${manual} 1/@a 2/ 3/@b @beam(a,b)`,
        `1/@a | 2/ 3/@b @beam(a,b)`,
        `1/@a | @text("barrier") 2/@b @beam(a,b)`,
        `1/@a | @br() 2/@b @beam(a,b)`,
        `1/@a | 2/@b @beam(b,a)`,
        `1/@a @up(3/, @bar()) 2/@b @beam(a,b)`,
        `${manual} 1/@a @br() 2/@b @beam(a,b)`,
        `${manual} @stack({1/@a}, {2/@b}) @beam(a,b)`,
    ]) {
        expectLayoutError(source, "E_NON_ADJACENT_BEAM");
    }

    // 其他轨上的事件不打断显式连梁的相邻关系
    expectBeams([[`${manual} @stack({1/@a 2/@b @beam(a,b)}, {3})`, 1]]);
});

test("增时线可显式连梁，也参与最近两个端点的回退", () => {
    for (const relation of ["@beam(a,b)", "@beam()"]) {
        const { layout, lines } = layoutWithBeam(`${manual} 1/ 2/@a -/@b ${relation}`, 1);
        expectEndpoints(lines[0], layout.hosts[1], layout.hosts[2]);
    }
});

test("显式 beam 跨小节线连接，保留小节线间距与自动分组边界", () => {
    for (const barrier of ["|", "||", "|||", "|:", ":|", "| ^ @text(A)"]) {
        const source = `1//@a ${barrier} 2//@b`;
        const automatic = layoutOf(source);
        const { layout: explicit, lines } = layoutWithBeam(`${source} @beam(a,b)`, 2);
        strictEqual(automatic.attachments.length, 0, barrier);
        const barX = explicit.hosts[1].box.x;
        for (const line of lines) {
            assert(line.h > 0 && line.x < barX && barX < line.x + line.w, barrier);
        }
        expectEndpoints(lines[0], explicit.hosts[0], explicit.hosts.at(-1)!);
        expectSameHostXs(explicit, automatic, barrier);
    }
});

test("写在 up 成员上的标签是合法的 beam 端点", () => expectBeams([
    [`${manual} @up(1/@a, 3) 2/@b @beam(a,b)`, 1],
    [`${manual} @up(1, 3/@a) 2/@b @beam(a,b)`, 1],
    [`${manual} @up(@up(1/@a, 3), 5) 2/@b @beam(a,b)`, 1],
]));

// 下八度点与最后一条减时线的间距由 decoration.test.ts 检查
test("减时线在数字与下八度点之间保持水平", () => {
    const layout = layoutOf(`@div({1 2,}, 1)`);
    const beamY = (node: LayoutHost) => node.box.y + node.ports[divLinePortName(0, "left")].y;
    assertNear(beamY(layout.hosts[0]), beamY(layout.hosts[1]));
    const commands = recordCommands(layout);
    const numberTexts = commands.filter(command => command.kind === "text");
    const lines = commands.filter(command => command.kind === "rect");
    assert(numberTexts.length === 2 && lines.length === 1 && lines[0].w > 0 && lines[0].h > 0,
        "one connected div level must emit exactly one merged line");
    const numberBottom = Math.max(...numberTexts.map(command => command.y + command.style.fontSize * 0.2));
    const divVisualGap = lines[0].y - numberBottom;
    assert(divVisualGap >= -2 && divVisualGap < 1, "div line must stay close to the number box with at most a slight overlap");
});

test("折叠宿主的减时线被连梁接管后只绘制一次", () => {
    for (const source of [
        `{1^3}/ 2/`,
        `{1_3}/ 2/`,
        `@up({1^3},5)/ 2/`,
        `{@set(fontsize=40px) 1^3}/ 2/`,
        `{1^3}/ {@set(fontsize=40px) 2/}`,
        `${manual} {1^3}/@a 2/@b @beam(a,b)`,
        `{{1^3} 2}>4`,
    ]) {
        const { layout, lines: [beam] } = layoutWithBeam(source, 1);
        const lines = commandsOfKind(layout, "rect");
        // 被接管的折叠减时线不能再画一条本地线，剩下的唯一线段覆盖整条梁
        strictEqual(lines.length, 1, source);
        assertNear(lines[0].x, beam.x, source);
        assertNear(lines[0].w, beam.w, source);
    }
});

test("折叠与倚音相互嵌套时共享宿主的减时线接管状态", () => {
    for (const source of [`@grace({1^3},4)/ 2/`, `@up({4>1},3)/ 2/`]) {
        const layout = layoutOf(source);
        // 只剩主梁与未连梁的倚音减时线
        assert(layout.attachments.length === 1 && rectCount(layout) === 2, source);
    }
});

test("折叠宿主保留未被连梁接管的减时线级别", () => {
    for (const [source, count] of [
        [`{1^3}/`, 1],
        [`${manual} {1^3}/ 2/`, 2],
        // 只有共享层被接管，折叠宿主多出的一层仍在本地绘制
        [`{1^3}// 2/`, 2],
    ] as const) strictEqual(commandsOfKind(source, "rect").length, count, source);
});
