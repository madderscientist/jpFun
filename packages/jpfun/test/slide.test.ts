import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { sizeOf } from "../src/functions/temporal.js";
import { renderLayoutPagesToSvg } from "../src/render/svg.js";
import {
    assert, assertNear, attachmentCommands, axisY, compileValid, expectCompileError, expectStableLayout, nearly, notesOf,
} from "./helpers.js";

test("slide draws the four directions outside its host", () => {
    for (const side of ["pre", "post"]) {
        for (const direction of ["up", "down"]) {
            const { layout } = compileValid(`1 @slide(#5'., side=${side}, direction=${direction}) 3`);
            const host = layout.hosts[1];
            const path = attachmentCommands(layout.attachments[0]).find(item => item.kind === "path");
            assert(path?.kind === "path", "slide paints a path");
            const [start, end] = path.commands;
            assert(start.op === "M" && end.op === "L", "straight arrow shaft");
            strictEqual(Math.sign(end.y - start.y), direction === "up" ? -1 : 1);
            assert(end.x > start.x && nearly(Math.abs(end.y - start.y), end.x - start.x), "45-degree shaft follows time");
            assertNear(Math.max(start.y, end.y), axisY(host), "lower endpoint lies on the digit centerline");
            assertNear(Math.min(start.y, end.y), host.box.y + host.ports["shoulder"].y - sizeOf(host.node) * 0.1,
                "upper endpoint sits slightly above the digit top");
            assert(side === "pre"
                ? end.x < host.box.x && start.x > layout.hosts[0].box.x + layout.hosts[0].box.w
                : start.x > host.box.x + host.box.w && end.x < layout.hosts[2].box.x, `${side} space clears neighbors`);
        }
    }
});

test("slide decorates only the boundary and accepts composite and unpitched content", () => {
    for (const content of ["{1^3}", "-", "0", "@grace(1,2)", "@box({1 2})"]) {
        for (const side of ["pre", "post"]) {
            const { layout } = compileValid(`@slide(${content}, side=${side})`);
            strictEqual(layout.attachments.filter(item => item.sourceSpan?.start === 0).length, 1);
        }
    }
    for (const side of ["pre", "post"]) {
        const { layout } = compileValid(`@slide({1 2 3}, side=${side})`);
        strictEqual(layout.attachments.length, 1);
        const path = attachmentCommands(layout.attachments[0]).find(item => item.kind === "path");
        const first = path?.commands[0];
        assert(first?.op === "M"
            && (side === "pre" ? first.x < layout.hosts[0].box.x : first.x > layout.hosts[2].box.x), "correct boundary");
    }
});

test("slide preserves playback and is stable on repeated layout", () => {
    const notes = (source: string) => notesOf(source)
        .map(note => [note.midi, note.start.toString(), note.end.toString()]);
    deepStrictEqual(notes("@slide({1 - 5}, side=post)"), notes("1 - 5"));
    expectStableLayout("@slide(1) 2");
});

test("slide supports local layouts, nesting and multi-line content", () => {
    for (const source of [
        "@grace(1,@slide(2))",
        "@up(1,@slide(3))",
        "@box(@slide(1))",
        "@slide(@slide(1), side=post)",
        "@slide({1 @br() 2}, side=post)",
        "@adjust(@slide(1), dx=2px, dy=3px)",
    ]) {
        const { layout } = compileValid(source);
        assert(layout.bounds.w > 0 && layout.bounds.h > 0, source);
        assert(!renderLayoutPagesToSvg(layout).join("").includes("NaN"), "finite SVG geometry");
    }
    const boxes = (source: string) => compileValid(source).layout.hosts.map(host => host.box);
    deepStrictEqual(boxes("1 @slide(@slide(2)) 3"), boxes("1 @slide(2) 3"));
});

test("slide scales with the host font and validates arguments", () => {
    const width = (size: number) => compileValid(`@set(fontsize=${size}) @slide(1)`).layout.attachments[0].regions[0].w;
    assertNear(width(40), width(20) * 2, "arrow scales with font");
    expectCompileError("@slide(1, side=bad)", "E_SLIDE_SIDE");
    expectCompileError("@slide(1, direction=bad)", "E_SLIDE_DIRECTION");
    expectCompileError("@slide({})", "E_SLIDE_CONTENT");
    expectCompileError("@slide()", "E_MISSING_REQUIRED_ARG");
});
