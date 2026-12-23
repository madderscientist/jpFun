import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { DIV_ADDON_KEY, divLineWidth } from "../src/functions/div/index.js";
import { GraceTemporal } from "../src/functions/grace/index.js";
import { sizeOf, type TemporalNodeBase } from "../src/functions/temporal.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { getLayoutBounds, reserveHost } from "../src/layout/host.js";
import type { LayoutHost } from "../src/layout/types.js";
import { assert, assertNear, axisY, commandsOfKind, compileValid, layoutContext, lower, nearly, recordCommands } from "./helpers.js";

function octaveGeometry(layout: DocumentLayoutResult) {
    const commands = recordCommands(layout);
    const number = commands.find(command => command.kind === "text" && command.text === "1");
    assert(number?.kind === "text", "the lower-octave host must paint its number");
    const dots = commands.filter(command => command.kind === "circle").filter(dot => nearly(dot.cx, number.x));
    const lines = commands.filter(command => command.kind === "rect").filter(line => line.x < number.x && line.x + line.w > number.x);
    assert(dots.length > 0, "the lower-octave host must paint its dots");
    return { dots, lines, size: number.style.fontSize, top: dots[0].cy - dots[0].r - number.y };
}

/** 在主体准备完成后追加测试装饰，返回可重复排版的函数。 */
function decorate(source: string, extend: (host: LayoutHost) => void, select = (node: TemporalNodeBase) => node) {
    const lowered = lower(source);
    const node = select(lowered.columns[0][0]);
    assert(node.visual, source);
    const prepare = node.prepareLayout!;
    node.prepareLayout = (host, context) => {
        prepare.call(node, host, context);
        extend(host);
    };
    return () => {
        const layout = layoutDocument(lowered, layoutContext);
        const host = layout.hostOf(node)!;
        return { host, layout, content: getLayoutBounds(host, true), occupied: getLayoutBounds(host) };
    };
}

const TEXT_HOST = '@text("1", size=22px)';

test("above 和 below 由内向外排列，纯留白不进入内容边界", () => {
    const positions: number[] = [];
    const measure = decorate(TEXT_HOST, host => {
        host.decorations.push(
            { above: { order: 100, gap: 1, height: 4, place: y => positions.push(y) }, paint() {} },
            { above: { order: 0, gap: 2, height: 3, place: y => positions.push(y) }, paint() {} },
            { below: { order: 0, gap: 1, height: 3, place: y => positions.push(y) }, paint() {} },
        );
        reserveHost(host, { top: 30, bottom: 40 });
    });
    const { host, content, occupied } = measure();
    deepStrictEqual(positions, [-5, -10, 23]);
    const axis = axisY(host);
    assert(nearly(content.y, host.box.y - 10) && nearly(content.h, 36), "only painted slots extend content");
    assert(nearly(occupied.y, axis - 30) && nearly(occupied.y + occupied.h, axis + 40), "both sides reach the reserved distance from the axis");
    positions.length = 0;
    deepStrictEqual(measure().occupied, occupied);
    deepStrictEqual(positions, [-5, -10, 23]);
});

test("一列上八度点只有一个 above 装饰，数字端口仍以正文为基准", () => {
    const [upper, lower] = compileValid("1''/ 2,,/").layout.hosts;
    strictEqual(upper.decorations.filter(decoration => decoration.above).length, 1);
    strictEqual(lower.decorations.filter(decoration => decoration.below).length, 2);
    strictEqual(upper.ports.shoulder.y, 0);
    assert(getLayoutBounds(upper, true).y < upper.box.y, "content bounds include upper dots");
});

test("无减时线的下八度点贴近数字，有减时线时保留避让间距", () => {
    for (const size of [10, 22, 40]) {
        for (const count of [1, 3]) {
            const note = `1${",".repeat(count)}`;
            const [plain, single, double] = [0, 1, 2].map(level => {
                const source = note + "/".repeat(level);
                const { layout } = compileValid(source, { variables: { fontsize: size } });
                const { dots, lines, top } = octaveGeometry(layout);
                strictEqual(dots.length, count, source);
                strictEqual(lines.length, level, source);
                const line = lines.at(-1);
                if (line) assertNear(dots[0].cy - dots[0].r - line.y - line.h, size * 0.08, source);
                for (let i = 1; i < dots.length; i++) assertNear(dots[i].cy - dots[i - 1].cy, size * 0.23, source);
                const last = dots.at(-1)!;
                const { box } = layout.hosts[0];
                assertNear(box.y + box.h, last.cy + last.r, source);
                return top;
            });
            assertNear(plain, size * 0.12, note);
            assertNear(single - plain, size * 0.08 + divLineWidth(size), note);
            assertNear(double - single, size * 0.14, note);
        }
    }
});

test("显式音符、零层减时与折叠宿主使用相同的下八度点间距", () => {
    for (const source of ["C3", '@note("1,")', "@div({1,}, 0)", "@up({1,}, 3)", "2>{1,}"]) {
        for (const suffix of ["", "/"]) {
            const { top, size } = octaveGeometry(compileValid(source + suffix).layout);
            const expected = suffix ? size * 0.2 + divLineWidth(size) : size * 0.12;
            assertNear(top, expected, `${source + suffix}: lower-octave spacing must match a plain note`);
        }
    }
});

test("八度点只跟随实际 decoration，不依赖 div 语义，重复布局不累积", () => {
    const lowered = lower("1,/");
    const node = lowered.columns[0][0];
    assert(node.visual, "the note must be visual");
    const original = octaveGeometry(compileValid("1,").layout).top;
    const context = { ...layoutContext, decorationHandlers: new Map(layoutContext.decorationHandlers) };
    for (const space of [null, { gap: 2, height: 5 }, { gap: 3, height: 9 }]) {
        context.decorationHandlers.set(DIV_ADDON_KEY, () => space ? { below: { order: 50, ...space }, paint() {} } : null);
        for (let pass = 0; pass < 2; pass++) {
            const { top } = octaveGeometry(layoutDocument(lowered, context));
            assert(node.addon?.[DIV_ADDON_KEY] === 1, "div semantics must remain unchanged");
            assertNear(top - original, space ? space.gap + space.height : 0,
                "only the actual decoration gap and height may move octave dots");
        }
    }
});

test("宿主可以提供下方装饰起点，上方排列与主体绘制位置不变", () => {
    const positions: number[] = [];
    const measure = decorate(TEXT_HOST, host => {
        host.ports["decoration.below"] = { x: host.box.anchor, y: 18 };
        host.decorations.push(
            { above: { order: 0, gap: 1, height: 2, place: y => positions.push(y) }, paint() {} },
            { below: { order: 0, gap: 2, height: 3, place: y => positions.push(y) }, paint() {} },
        );
    });
    for (let pass = 0; pass < 2; pass++) {
        positions.length = 0;
        const { host, layout } = measure();
        const [number] = commandsOfKind(layout, "text");
        deepStrictEqual(positions, [-3, 20]);
        assertNear(number.y - host.box.y, sizeOf(host.node) * 0.8, "装饰起点不能移动数字基线");
    }
});

test("纯留白是到视觉轴的最小距离：始终包围完整内容，不受下方装饰起点影响", () => {
    for (const source of ["1", "1,", "1/", "1,/"]) {
        let reach = 0;
        const measure = decorate(source, host => {
            if (reach) reserveHost(host, { bottom: reach });
        });
        const plain = measure();
        for (reach of [1, 60]) for (let pass = 0; pass < 2; pass++) {
            const { host, occupied, content } = measure();
            const bottom = Math.max(plain.occupied.y + plain.occupied.h, axisY(host) + reach);
            deepStrictEqual(content, plain.content, source);
            assertNear(occupied.y, plain.occupied.y, source);
            assertNear(occupied.y + occupied.h, bottom, `${source}, reach=${reach}`);
        }
    }
});

test("下方装饰保留负 gap 的既有占高，不能额外补回正文高度", () => {
    const single = decorate(TEXT_HOST, host => {
        host.decorations.push({ below: { order: 0, gap: -2, height: 1 }, paint() {} });
    });
    const { host, occupied } = single();
    assertNear(host.box.h, 21);
    assertNear(occupied.h, 21);
    // 负 gap 退回的游标不能吞掉前一个装饰的下沿
    const positions: number[] = [];
    const stacked = decorate(TEXT_HOST, host => {
        host.decorations.push(
            { below: { order: 0, gap: 0, height: 10, place: y => positions.push(y) }, paint() {} },
            { below: { order: 1, gap: -8, height: 1, place: y => positions.push(y) }, paint() {} },
        );
    });
    deepStrictEqual(positions, []);
    const { host: overlapped } = stacked();
    deepStrictEqual(positions, [22, 24]);
    assertNear(overlapped.box.h, 32, "the box must keep the lowest placed decoration");
});

test("上下装饰独立排序，但绘制仍保留注册顺序", () => {
    const order: string[] = [];
    const positions: [string, number][] = [];
    const measure = decorate(TEXT_HOST, host => {
        host.decorations.push(
            {
                above: { order: 100, height: 2, place: y => positions.push(["first.above", y]) },
                below: { order: 0, height: 3, place: y => positions.push(["first.below", y]) },
                paint() { order.push("first"); },
            },
            {
                above: { order: 0, height: 4, place: y => positions.push(["second.above", y]) },
                below: { order: 100, height: 5, place: y => positions.push(["second.below", y]) },
                paint() { order.push("second"); },
            },
        );
    });
    const { layout, occupied } = measure();
    deepStrictEqual(positions, [["second.above", -4], ["first.above", -6], ["first.below", 22], ["second.below", 25]]);
    assertNear(occupied.h, 36, "both sides reserve their complete extent");
    recordCommands(layout);
    deepStrictEqual(order, ["first", "second"]);
});

test("上方负间距越过正文时，两侧仍独立排列并保留各自边界", () => {
    for (const [gap, height] of [[0, 3], [-20, 1]] as const) {
        const positions: number[] = [];
        const measure = decorate(TEXT_HOST, host => {
            host.decorations.push(
                { above: { order: 0, gap: -30, height: 4, place: y => positions.push(y) }, paint() {} },
                { below: { order: 0, gap, height, place: y => positions.push(y) }, paint() {} },
            );
        });
        const { host, occupied } = measure();
        deepStrictEqual(positions, [26, 22 + gap]);
        assertNear(occupied.h, 30);
        assertNear(host.box.h, 30);
    }
});

test("倚音钩线使用内容下沿，不包含下方纯留白", () => {
    for (const source of ["2>1", "1<2"]) {
        const measure = decorate(source, host => {
            host.decorations.push({ above: { order: 0, height: 8 }, paint() {} });
            reserveHost(host, { bottom: 40 });
        }, node => {
            assert(node instanceof GraceTemporal, source);
            return node.graces[0];
        });
        const { layout, host, content, occupied } = measure();
        const [hook] = commandsOfKind(layout, "path");
        const start = hook.commands[0];
        assert(start.op === "M", "the hook starts with a move");
        assertNear(content.y + content.h, host.box.y + host.box.h, "content bottom is the box bottom");
        assertNear(start.y, content.y + content.h, "the hook uses the content bottom");
        assertNear(occupied.y + occupied.h, axisY(host) + 40);
        assert(start.y < occupied.y + occupied.h - 1, "pure spacing stays outside the hook");
    }
});
