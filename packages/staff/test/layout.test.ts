import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { compilePlayback, compileScore, NoteNode, paintLayout, RecordingPainter, VoiceNameTemporal, type DocumentLayoutResult, type LoweringResult } from "jpfun";

import { ENGRAVING } from "../src/bravura.js";
import { engrave, engravePrefix } from "../src/engrave.js";
import { staff } from "../src/index.js";
import { buildModel, findStaves, type Item } from "../src/model.js";
import type { Engraved } from "../src/painters.js";

function compile(source: string) {
    const result = compileScore(source, { notation: staff });
    deepStrictEqual(result.layout.diagnostics, [], source);
    return result;
}

const notesOf = (lowering: LoweringResult) => lowering.columns.flat().filter(node => node.ast instanceof NoteNode);

test("只改画谱面元素：曲头原样保留，音符、倚音与琶音不再画简谱数字", () => {
    const texts = (layout: DocumentLayoutResult) => {
        const painter = new RecordingPainter();
        paintLayout(layout, painter);
        return painter.commands.flatMap(command => command.kind === "text" ? [command.text] : []);
    };
    const header = "H.signature: 1=Eb4 3/4\nH.tempo: 90\n";
    const expected = texts(compileScore(header).layout);
    ok(expected.length);
    deepStrictEqual(texts(compile(`${header}N: 1 2 3 | @grace(1, {2/ 3/}) @arp({1 ^ 3 ^ 5}) -`).layout), expected);
});

test("行首谱号、调号与拍号不与谱表上首个有内容的主体重叠", () => {
    for (const source of ["@key(C#) @meter(4,4) #1 2 3 4", "@key(Db) @voices(@voice({b1 2}, \"S\"))", "@text(Hello) 1 2"]) {
        const { lowering, layout } = compile(source);
        const [note] = notesOf(lowering);
        const staffOf = findStaves(lowering);
        const { clef, space } = staffOf(note.track)!;
        const { fifths, meter } = buildModel(lowering, staffOf, layout.lineOf).prefixes.get(0)!;
        const start = layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x;
        const first = lowering.columns.flat().map(node => layout.hostOf(node)!)
            .find(host => host.box.w > 0 && staffOf(host.track) && !(host.node instanceof VoiceNameTemporal))!;
        ok(start + engravePrefix(clef, fifths, meter).right * space <= first.box.x + 1e-6, source);
    }
});

test("和弦的音符落在各自的符头上，含折叠体并入其中倚音、琶音与和弦的音", () => {
    const placed = (source: string) => {
        const { lowering, layout } = compile(source);
        const staffOf = findStaves(lowering);
        let count = 0;
        for (const [owner, { body }] of buildModel(lowering, staffOf, layout.lineOf).items) {
            if (body?.kind !== "chord" || body.grace) continue;
            const { box } = layout.hostOf(owner)!;
            const { space } = staffOf(owner.track)!;
            for (const { note, position } of body.heads) {
                if (note === owner) continue;
                const head = layout.hostOf(note)!.box;
                ok(head.w > 0 && Math.abs(head.y + head.h / 2 - (box.y + box.visualAxis - position / 2 * space)) < 1e-6, source);
                count++;
            }
        }
        return count;
    };
    deepStrictEqual(["1 ^ 3", "1 ^ @grace(2, 3)", "1 ^ @arp({2 ^ 3})", "{1 ^ 3} _ $p"].map(placed), [2, 1, 3, 2]);
});

test("超过两个的升降接在单升降之后，128 与 256 分音符有自己的符尾与休止符", () => {
    const chord = (accidental?: number, log = 0): Item => ({
        body: { kind: "chord", heads: [{ note: undefined!, position: 0, alter: accidental ?? 0, accidental }], duration: { log, dots: 0 }, scale: 1, grace: false, down: false },
    });
    const rest = (log: number): Item => ({ body: { kind: "rest", duration: { log, dots: 0 }, hidden: false } });
    const left = (accidental: number) => engrave(chord(accidental), "treble").left;
    ok(left(3) < left(2) && left(-4) < left(-3));
    const height = (item: Item) => {
        const { top, bottom } = engrave(item, "treble");
        return bottom - top;
    };
    for (const log of [-5, -6]) ok(height(chord(undefined, log)) > height(chord(undefined, log + 1)) && height(rest(log)) > height(rest(log + 1)));
});

test("多小节休止与两侧小节线的间隙相同", () => {
    const { lowering, layout } = compile("@meter(4,4) | @rest(2) |");
    const [before, rest, after] = lowering.columns.flat().flatMap(node => layout.hostOf(node) ?? []).filter(host => host.box.w > 0).map(host => {
        const { box } = host;
        const { ink, space } = host.data as Engraved;
        return [box.x + box.anchor + ink.left * space, box.x + box.anchor + ink.right * space];
    });
    ok(Math.abs((rest[0] - before[1]) - (after[0] - rest[1])) < 1e-6);
});

test("倚音内容不能换行，与简谱相同", () => {
    throws(() => compileScore("{1 @br() 2}>3", { notation: staff }), { code: "E_GRACE_INVALID_CONTENT" });
});

test("只有声部名时谱表从名称右侧起", () => {
    const { lowering, layout } = compile("@voices(@voice({1 2}, \"Soprano\"))");
    const { box } = layout.hostOf(lowering.columns[0][0])!;
    deepStrictEqual(layout.attachments.find(attachment => attachment.kind === "staff")!.regions[0].x, box.x + box.w);
});

test("多声部的连谱号细线贯通首末谱表的外侧谱线，方括号向外伸出，大括号与谱表同高", () => {
    const connectors = (connect: string) => {
        const { lowering, layout } = compile(`@voices(@voice({1 2 3 4}, "S"), @voice({1,, 5,, 1, 5,,}, "B")${connect})`);
        const staffOf = findStaves(lowering);
        const edges = notesOf(lowering).flatMap(note => {
            const { box } = layout.hostOf(note)!;
            const half = (2 + ENGRAVING.staffLineThickness / 2) * staffOf(note.track)!.space;
            return [box.y + box.visualAxis - half, box.y + box.visualAxis + half];
        });
        const [stroke, connector] = layout.attachments.find(attachment => attachment.kind === "voices")!.regions;
        return { top: Math.min(...edges), bottom: Math.max(...edges), stroke, connector };
    };
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
    const bracketed = connectors("");
    ok(near(bracketed.stroke.y, bracketed.top) && near(bracketed.stroke.y + bracketed.stroke.h, bracketed.bottom));
    ok(bracketed.connector.y < bracketed.top && bracketed.connector.y + bracketed.connector.h > bracketed.bottom);
    const braced = connectors(`, connect="{-}"`);
    ok(near(braced.connector.y, braced.top) && near(braced.connector.y + braced.connector.h, braced.bottom));
});

test("五线谱主体不画减时线与附点，节点上的修饰不变；端点不在同一行谱上的连音线仍画简谱", () => {
    const { lowering, layout } = compile("1/ 2.");
    for (const note of notesOf(lowering)) {
        const { addon, decorations } = layout.hostOf(note)!;
        ok(Object.keys(note.addon!).length && !Object.keys(addon!).length);
        // 只剩谱表的留白
        deepStrictEqual(decorations.length, 1);
    }
    const crossed = compile("@voices(@voice({1@a 2}), @voice({3 4@b})) @tie(a,b)").layout;
    ok(crossed.attachments.some(attachment => attachment.kind === "tie" && attachment.regions.length));
});

test("倚音块内与连音外的框照常绘制", () => {
    for (const source of ["@grace(1, {@box(2, padding=2px)})", "@box(@tuplet({1/ 2/ 3/}, 2))"]) {
        ok(compile(source).layout.attachments.some(attachment => attachment.kind === "box" && attachment.regions.length), source);
    }
});

test("五线谱只改画法，播放与简谱一致", () => {
    const source = "1@a 1@b @tie(a,b) 2/ 3/ @tuplet({4/ 5/ 6/}, 2) | 1 - @br() - -";
    const events = (lowering: LoweringResult) => compilePlayback(lowering).events.map(event => `${event.kind}@${event.at}`);
    deepStrictEqual(events(compile(source).lowering), events(compileScore(source).lowering));
});

test("示例曲谱排成五线谱不产生额外诊断", () => {
    const dir = new URL("../../../apps/docs/src/data/", import.meta.url);
    for (const file of readdirSync(dir).filter(name => name.endsWith(".jpfun"))) {
        const source = readFileSync(new URL(file, dir), "utf8");
        deepStrictEqual(compileScore(source, { notation: staff }).layout.diagnostics, compileScore(source).layout.diagnostics, file);
    }
});
