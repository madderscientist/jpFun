import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import { Fraction } from "../src/fraction.js";
import { MeterNode } from "../src/functions/meter/index.js";
import { pathBounds } from "../src/layout/path.js";
import type { LoweringResult } from "../src/lowering/types.js";
import { compileScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    assert, assertNear, compileValid, createLowering, expectCompileError, expectDiagnostics,
    layoutOf, lower, nearly, parse, recordCommands,
} from "./helpers.js";

function expectMeter(result: LoweringResult, num: number, den: number, duration?: Fraction) {
    const meter = result.columns[0][0].ast;
    assert(meter instanceof MeterNode);
    deepStrictEqual([meter.numerator, meter.denominator, meter.measureDuration], [num, den, duration]);
}

test("folded meters validate global measures", () => {
    for (const content of ["@up(1,@meter(3,4))", "@down(1,@meter(3,4))", "@up(1,{@up(@meter(3,4))})"]) {
        expectCompileError(`@set(strict=true) ${content} | 2 |`, "E_METER_MISMATCH");
        compileValid(`${content} | 2 3 4 |`);
    }
});

test("同刻拍号按成员顺序覆盖，休止、校验和播放共用最后的拍号", () => {
    for (const content of [
        "@up(@meter(2,4),@meter(3,4))",
        "@down(@meter(2,4),@meter(3,4))",
        "@up(@meter(2,4),{@up(@meter(3,4))})",
        "@grace(@meter(2,4),@meter(3,4),side=pre)",
        "@grace(@meter(3,4),@meter(2,4),side=post)",
        "@arp({@meter(2,4) ^ @meter(3,4)})",
        "@arp({@meter(2,4) ^ @meter(3,4)},direction=down)",
    ]) {
        const { lowering } = compileValid(`@set(strict=true) ${content} @rest(2) |`);
        const at = new Fraction();
        const signature = { numerator: 2, denominator: 4 };
        const plan = compilePlayback(lowering);
        deepStrictEqual(plan.score.stateAt(at).timeSignature, signature, content);
        deepStrictEqual(plan.events.filter(event => event.kind === "time-signature"),
            [{ kind: "time-signature", at, ...signature }], content);
        assert(lowering.duration.equals(4), content);
        expectCompileError(`@set(strict=true) ${content} | 1 |`, "E_METER_MISMATCH");
    }
});

test("folded meter changes preserve the first closing and final opening source boundaries", () => {
    const prefix = "@meter(4,4) | 1 2 ";
    const content = "@up(@meter(2,4),@meter(3,4))";
    const source = `${prefix}${content} | 1 |`;
    const { diagnostics } = expectDiagnostics(source, "W_METER_MISMATCH", "W_METER_MISMATCH");
    deepStrictEqual(diagnostics.map(item => item.span), [
        { start: prefix.indexOf("|") + 1, end: source.indexOf("@meter(3,4)") },
        { start: source.indexOf(content) + content.length + 2, end: source.length },
    ]);
    deepStrictEqual(diagnostics.map(item => [item.params?.num, item.params?.den]), [["4", "4"], ["2", "4"]]);
    const withoutBar = `${prefix}${content} 1 |`;
    const final = compileScore(withoutBar).diagnostics.filter(item => item.code === "W_METER_MISMATCH").at(-1)!;
    deepStrictEqual(final.span, {
        start: withoutBar.indexOf("@meter(2,4)") + "@meter(2,4)".length,
        end: withoutBar.length,
    }, "the last callback's source end, not the first indexed meter, must open the new measure");
});

test("a final folded free meter suspends validation, while a final fixed meter resumes it", () => {
    for (const content of [
        "@up(@meter(0,0),@meter(4,4))",
        "@grace(@meter(0,0),@meter(4,4),side=pre)",
        "@grace(@meter(4,4),@meter(0,0),side=post)",
    ]) {
        compileValid(`@set(strict=true) ${content} | 1 | 2 3 4 5 6 |`);
    }
    for (const content of [
        "@up(@meter(2,4),@meter(0,0))",
        "@grace(@meter(0,0),@meter(2,4),side=post)",
    ]) {
        expectCompileError(`@set(strict=true) ${content} | 1 |`, "E_METER_MISMATCH");
    }
});

test("folded meter records do not survive repeated lowering", () => {
    const context = createLowering();
    for (const source of [
        "@set(strict=true) @grace(@meter(3,4),@meter(2,4),side=post) @rest(1) |",
        "@set(strict=true) @meter(3,4) 1 2 3 | 1 2 3 |",
        "@set(strict=true) 1 | 2 3 |",
    ]) {
        const ast = parse(source);
        for (let repeat = 0; repeat < 2; repeat++) {
            deepStrictEqual(context.lowerDocument(ast).diagnostics, []);
        }
    }
});

test("meter 固化任意正整数拍号且不改变音符时值", () => {
    for (const [num, den, duration] of [
        [3, 4, new Fraction(3)], [6, 8, new Fraction(3)],
        [3, 3, new Fraction(4)], [5, 6, new Fraction(10, 3)],
    ] as const) {
        expectMeter(lower(`@meter(${num},${den})`), num, den, duration);
    }
    const events = lower(`@meter(6,8) 1 2/`).columns.flat();
    assert(events[1].T.equals(1) && events[2].T.equals(1, 2), "meter must not change note durations");
});

test("meter 非法参数默认回落为 4/4，strict 模式报错", () => {
    for (const source of ["@meter(-1,4)", "@meter(3.5,4)", "@meter(4,-1)", "@meter(0,-1)", "@meter(3.5,0)"]) {
        const { lowering } = expectDiagnostics(source, "W_METER_INVALID");
        expectMeter(lowering, 4, 4, new Fraction(4));
        expectCompileError(`@set(strict=true) ${source}`, "E_METER_INVALID");
    }
});

test("meter 精确校验完整、过长与不足小节，声明与变更建立各自的小节起点", () => {
    for (const source of [
        // 首条小节线或首个拍号之前的内容不校验
        `@meter(4,4) 1 | 2 3 4 5 |`,
        `1 @meter(2,4) 2 3 |`,
        `@meter(6,8) | 1/ 2/ 3/ 4/ 5/ 6/ |`,
        `@meter(3,3) | 1 2 3 4 |`,
        // 后续拍号结束旧小节并开启新小节，写在小节线处不产生空小节
        `@meter(2,4) 1 2 @meter(3,4) 3 4 5 |`,
        `@meter(2,4) 1 2 | @meter(3,4) 3 4 5 |`,
    ]) {
        deepStrictEqual(lower(source).diagnostics, [], source);
    }
    for (const source of ["@meter(4,4) 1 2 3 4 5 |", "@meter(4,4) | 1 | 2 3 4 5 |", "@meter(2,4) | 1 2 3 |", "@meter(2,4) | 1"]) {
        assert(lower(source).diagnostics.some(diagnostic => diagnostic.code === "W_METER_MISMATCH"), source);
    }
});

test("meter 失配诊断覆盖整个小节，并按声明处 strict 决定是否中断", () => {
    const source = `@meter(2,4) | 1 | 2 |`;
    const bars = [...source.matchAll(/\|/g)].map(match => match.index! + 1);
    deepStrictEqual(lower(source).diagnostics.filter(diagnostic => diagnostic.code === "W_METER_MISMATCH")
        .map(diagnostic => [diagnostic.span.start, diagnostic.span.end]), [[bars[0], bars[1]], [bars[1], bars[2]]]);

    const strict = `@set(strict=true) @meter(2,4) | 1 |`;
    const diagnostic = expectCompileError(strict, "E_METER_MISMATCH").cause;
    deepStrictEqual(diagnostic.span, { start: strict.indexOf("|") + 1, end: strict.lastIndexOf("|") + 1 });
});

test("meter 使用紧凑字号绘制真分数", () => {
    const layout = layoutOf(`@meter(4,4)`);
    const { box } = layout.hosts[0];
    assert(box.w > 0 && box.h > 0);
    assertNear(box.anchor, box.w / 2);
    const commands = recordCommands(layout);
    const texts = commands.filter(command => command.kind === "text");
    const lines = commands.filter(command => command.kind === "rect");
    // 分子分母各一个 0.7em 粗体数字，中间一条通宽分数线
    assert(texts.length === 2 && texts.every(command => command.text === "4"
        && nearly(command.style.fontSize, 18 * 0.7) && command.style.fontWeight === 700), "numerator and denominator");
    deepStrictEqual(lines.map(line => line.w), [box.w]);
});

test("meter 零分子或零分母表示散板，不限制小节时长", () => {
    for (const [num, den] of [[0, 4], [4, 0], [0, 0]]) {
        const source = `@set(strict=true) @meter(${num},${den}) | 1 | 2 3 4 5 6 | 7/`;
        const { lowering } = compileValid(source);
        expectMeter(lowering, num, den);
        assert(lowering.duration.equals(13, 2), source);
        const playback = compilePlayback(lowering);
        assert(!playback.events.some(event => event.kind === "time-signature"), source);
        assert(playback.performanceDuration.equals(13, 2), source);
    }
});

test("meter 散板与固定拍号之间切换校验与连续休止状态", () => {
    const prefix = "@set(strict=true) @meter(2,4) | 1 2 | @meter(0,0) 3 | 4 5 6 7 1 |";
    compileValid(`${prefix} @meter(3,4) 1 2 3 |`);
    expectCompileError(`${prefix} @meter(3,4) 1 |`, "E_METER_MISMATCH");
    expectCompileError("@set(strict=true) @meter(2,4) | 1 @meter(0,4)", "E_METER_MISMATCH");
    expectCompileError("@meter(4,4) @meter(0,4) @rest()", "E_REST_METER");
    assert(compileScore("@meter(0,4) @meter(3,4) @rest()").lowering.duration.equals(3),
        "a fixed meter after free meter must restore measure-rest duration");
});

test("meter 散板只绘制路径，墨迹与布局盒按 size 缩放", () => {
    for (const size of [12, 24]) {
        const layout = layoutOf(`@meter(0,0,size=${size}px)`);
        const box = layout.hosts[0].box;
        const commands = recordCommands(layout);
        const paths = commands.filter(command => command.kind === "path");
        assert(paths.length > 0 && paths.length === commands.length,
            "free meter must paint paths instead of digits or a fraction bar");
        assertNear(box.h, size);
        assertNear(box.anchor, box.w / 2);
        assertNear(box.visualAxis, box.h / 2);
        const bounds = paths.map(path => pathBounds(path.commands));
        assertNear(Math.min(...bounds.map(rect => rect.x)), box.x);
        assertNear(Math.min(...bounds.map(rect => rect.y)), box.y);
        assertNear(Math.max(...bounds.map(rect => rect.x + rect.w)), box.x + box.w);
        assertNear(Math.max(...bounds.map(rect => rect.y + rect.h)), box.y + box.h);
    }
});
