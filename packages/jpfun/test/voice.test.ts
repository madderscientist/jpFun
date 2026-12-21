import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";

import { compileScore } from "../src/pipeline.js";
import { pathBounds } from "../src/layout/path.js";
import { ASTFunctionNode, type ASTNodeBase } from "../src/functions/ASTtypes.js";
import { parseConnections } from "../src/functions/voice/connections.js";
import type { VoiceNode } from "../src/functions/voice/voice.js";
import { quoteSourceString } from "../src/parser/parse-utils/string-utils.js";
import { attachmentCommands, commandsOfKind, compileValid, expectCompileError, expectDiagnostic, layoutContext, layoutOf, nearly, parse, recordCommands } from "./helpers.js";
import { sizeOf } from "../src/functions/temporal.js";

const axisOf = (object: { box: { y: number; visualAxis: number } }) => object.box.y + object.box.visualAxis;
/** 无名声部的名称占位盒只为括线预留横向空间，高度为 0；纵向断言只关心真正可见的对象 */
const drawn = (source: string) => layoutOf(source).hosts.filter(object => object.box.h > 0);
const lyricTexts = (source: string) => attachmentCommands(layoutOf(source).attachments[0])
    .filter(command => command.kind === "text")
    .map(command => command.text);

/** 各歌词词元基线减去所配音符顶部；要求每行歌词的词元数与音符数相同 */
const lyricRowOffsets = (source: string, fontSize?: number) => {
    const layout = layoutOf(source, fontSize);
    const lyrics = layout.attachments.find(attachment => attachment.kind === "lyrics")!;
    const notes = layout.hosts.filter(object => object.box.h > 0);
    return attachmentCommands(lyrics).filter(command => command.kind === "text")
        .map((command, index) => command.y - notes[index % notes.length].box.y);
};

test("声部名与歌词的 Unicode 转义、引号剥离、源码区间与往返序列化", () => {
    const plain = (items: string[]) => items.map(text => text ? [{ text, mask: 0 }] : []);
    for (const source of [
        String.raw`@voice({1 2}, "\u004Cead", row="\uD842\uDFB7\u91CE")`,
        String.raw`N("\u004Cead"): 1 2` + "\n" + String.raw`L("\u0072ow"): "\uD842\uDFB7\u91CE"`,
        `@voice({1 2}, Lead, row=${quoteSourceString("\u{20bb7}\u91ce")})`,
    ]) {
        const node = compileValid(source).ast.content[0] as VoiceNode;
        strictEqual(node.name, "Lead");
        deepStrictEqual(node.lyrics, [{ name: "row", tokens: plain(["\uD842\uDFB7", "野"]) }]);
    }

    // L: 仅整段为单个引号字符串时剥引号，行内多段引号或孤立引号按整行保留
    deepStrictEqual(lyricTexts('N: 1 2\nL: "1" 2'), ['"1"', "2"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "1" "2"').join(""), '"1""2"');
    deepStrictEqual(lyricTexts('N: 1 2\nL: "一 二" % comment'), ["一", "二"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "一\n二"'), ["一", "二"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "abc 2'), ['"abc', "2"]);

    // 词元源码区间：字面量逐字定位，表达式求值指向整个参数
    const spansOf = (source: string, count: number) => {
        const voice = compileValid(source).ast.content.at(-1) as VoiceNode;
        return Array.from({ length: count }, (_, i) => {
            const span = voice.lyricTokenSpan(0, i)!;
            return source.slice(span.start, span.end);
        });
    };
    deepStrictEqual(spansOf(String.raw`@voice({1 2}, , "一 \u4e8c")`, 2), ["一", String.raw`\u4e8c`]);
    deepStrictEqual(spansOf('@set(h="ab cd ef") @voice({1 2 3}, , @h)', 3), ["@h", "@h", "@h"]);
    deepStrictEqual(spansOf('@voice({1 2}, , "1 "+"3")', 2), ['"1 "+"3"', '"1 "+"3"']);

    // 名称、歌词槽位与嵌套 LF/tab 往返序列化
    const lyric = String.raw`{你好} {hello world} @ \@ {你\}好} {\{brace\}} {back\\slash} {hel\-lo} {"quoted",word} @`;
    const multiline = "{line\n\tbreak} {tab\tinside} {back\\\\slash\nline} @";
    const mlTokens = plain(["line\n\tbreak", "tab\tinside", "back\\slash\nline", ""]);
    const cases: [string, string, { name: string; tokens: { text: string; mask: number }[][] }[]][] = [
        ["", "", []],
        ['Lead "quoted", \\', "", []],
        ['Lead "quoted", {name} \\ @ -', `, ${quoteSourceString(lyric)}, "", row="{named row}", other="@"`, [
            { name: "", tokens: plain(["你好", "hello world", "", "@", "你}好", "{brace}", "back\\slash", "hel-lo", '"quoted",word', ""]) },
            { name: "", tokens: [] },
            { name: "row", tokens: plain(["named row"]) },
            { name: "other", tokens: plain([""]) },
        ]],
        ['Lead\\name\n\t"quoted"\n', `, ${quoteSourceString(multiline)}, row=${quoteSourceString(multiline)}`, [
            { name: "", tokens: mlTokens }, { name: "row", tokens: mlTokens },
        ]],
    ];
    for (const [name, args, lyrics] of cases) {
        const voice = `@voice({1 2}, ${quoteSourceString(name)}${args})`;
        const check = (node: ASTNodeBase): number => {
            if ("name" in node && node.name === name && "lyrics" in node) {
                deepStrictEqual(node.lyrics, lyrics);
                return 1;
            }
            return (node.children ?? []).reduce((sum, child) => sum + check(child), 0);
        };
        for (const source of name.includes("\n") ? [voice, `@voices(@voice({@voices(${voice})}))`] : [voice]) {
            const original = parse(source).content[0];
            const serialized = original.toString(source);
            const restored = parse(serialized).content[0];
            strictEqual(check(original), 1);
            strictEqual(check(restored), 1);
            strictEqual(restored.toString(serialized), serialized);
        }
    }
});

test("声部名、多行歌词、字体字号、基线与文档边界", () => {
    const voiceResult = layoutOf(`@voice({1 2 3}, 主, 男="你 好 啊", 女="我 也 是")`);
    ok(voiceResult.hosts.length === 4 && voiceResult.hosts[0].node.T.isZero(), "voice name is visible and zero-duration");
    strictEqual(voiceResult.attachments.length, 1);
    const regions = voiceResult.attachments[0].regions;
    const top = Math.min(...regions.map(region => region.y));
    const bottom = Math.max(...regions.map(region => region.y + region.h));
    ok(top > voiceResult.hosts[3].box.y && bottom - top > sizeOf(voiceResult.hosts[0].node) * 1.5
        && voiceResult.bounds.y + voiceResult.bounds.h >= bottom, "two lyric rows sit below notes inside bounds");

    const baselines = commandsOfKind(`@voice({1/ 2 3}, , "一 二 三")`, "text").filter(c => /[一二三]/.test(c.text)).map(c => c.y);
    ok(baselines.length === 3 && baselines.every(y => nearly(y, baselines[0])), "row tokens share a baseline");
    const scaled = commandsOfKind(`@voice({1}, , "词")`, "text", 40).find(c => c.text === "词");
    ok(scaled !== undefined && nearly(scaled.style.fontSize, 40 * 0.88), "lyric size scales with voice fontSize");

    // 冻结字体作用于声部名、行名与歌词正文，且不吞掉位置歌词和名为 font 的歌词行
    const fontResult = layoutOf('@set(font="Voice Font") @voice({1 2}, Lead, "hello world", "one two", Row="la la", font="three four")');
    const fontTexts = recordCommands(fontResult).filter(c => c.kind === "text")
        .filter(c => ["Lead", "Row", "hello", "world", "la", "one", "two", "font", "three", "four"].includes(c.text));
    ok(fontTexts.length === 11 && fontTexts.every(c => c.style.fontFamily === "Voice Font"), "all voice labels and lyrics use frozen font");
});

test("歌词标点附着、首尾悬挂、分组内部标点与多行/长词避让", () => {
    for (const [text, expected] of [
        ["你好，世界！", ["你", "好，", "世", "界！"]],
        ["“你好！”", ["“你", "好！”"]],
        ["（你）【好】", ["（你）", "【好】"]],
        ["你……好？！", ["你……", "好？！"]],
        ["“{你好，}”啊", ["“你好，”", "啊"]],
        ["hel-lo don't @ “好”", ["hel-", "lo", "don't", "“好”"]],
    ] as [string, string[]][]) {
        for (const source of [`@voice({1 2 3 4 5 6}, , "${text}")`, `N: 1 2 3 4 5 6\nL: ${text}`]) {
            deepStrictEqual(lyricTexts(source), expected, source);
        }
    }

    // 首尾标点悬挂不改变音符间距和正文对齐中心，但计入绘制区域与文档边界
    for (const [plain, punctuated, prefixes] of [
        ["你好世界", "你好，世界！", ["", "", "", ""]],
        ["你好", "“你”“好！”", ["“", "“"]],
        ["{你，好}啊", "“{你，好}！”啊", ["“", ""]],
        ["internationalization characterization", "internationalization, characterization!", ["", ""]],
    ] as [string, string, string[]][]) {
        for (const notes of ["1 2 3 4", "1 @br() 2 3 4"]) {
            const baseline = layoutOf(`@voice({${notes}}, , ${JSON.stringify(plain)})`);
            const result = layoutOf(`@voice({${notes}}, , ${JSON.stringify(punctuated)})`);
            ok(result.hosts.every((host, i) => nearly(host.box.x, baseline.hosts[i].box.x)), `${punctuated}: notes unchanged`);
            const plainRegions = baseline.attachments[0].regions;
            const regions = result.attachments[0].regions;
            const texts = attachmentCommands(result.attachments[0]).filter(c => c.kind === "text");
            strictEqual(regions.length, plainRegions.length);
            for (let i = 0; i < regions.length; i++) {
                const prefixW = prefixes[i] ? layoutContext.textMeasurer.measureText(prefixes[i], texts[i].style).w : 0;
                ok(nearly(regions[i].x + prefixW, plainRegions[i].x)
                    && nearly(regions[i].w, layoutContext.textMeasurer.measureText(texts[i].text, texts[i].style).w)
                    && result.bounds.x <= regions[i].x + 1e-6 && result.bounds.x + result.bounds.w >= regions[i].x + regions[i].w - 1e-6,
                `${punctuated}[${i}]`);
            }
        }
    }

    // 分组内部标点保留间距；多行歌词按最宽正文避让；相邻长词不重叠
    const plain = layoutOf(`@voice({1 2}, , "{你好}啊")`);
    const internal = layoutOf(`@voice({1 2}, , "{你，好}啊")`);
    ok(internal.hosts[1].box.x - internal.hosts[0].box.x > plain.hosts[1].box.x - plain.hosts[0].box.x);
    const multiBase = layoutOf(`@voice({1 2}, , "{你好}啊", "internationalization characterization")`);
    const multiPunct = layoutOf(`@voice({1 2}, , "“{你好}！”啊", "internationalization, characterization!")`);
    ok(multiPunct.hosts.every((host, i) => nearly(host.box.x, multiBase.hosts[i].box.x)));
    const longWords = layoutOf(`@voice({1/ 2/}, , "internationalization characterization")`).attachments[0].regions;
    ok(longWords.length === 2 && longWords[0].x + longWords[0].w <= longWords[1].x, "adjacent long words must not overlap");
});

test("歌词只跟随目标音符平移，同轨非目标与未画行名的声部名不牵连它", () => {
    const gap = (source: string) => {
        const { attachments, hosts } = layoutOf(source);
        return attachments.find(item => item.kind === "lyrics")!.regions[0].y - hosts.find(host => !host.node.T.isZero())!.box.y;
    };
    const base = gap(`@voice({1 |},,"A")`);
    for (const source of [
        `@voice({@adjust(1,dy=14px)},,"A") |`,
        `@voice({@adjust(1,dy=14px) |},,"A")`,
        `@voice(@adjust(1,dy=14px),S,"A")`,
        `@voices(@voice(@adjust(1,dy=14px),,"A"),@voice(2))`,
    ]) ok(nearly(gap(source), base), source);
});

test("一词多音 {a@@} 解析序列化、左对齐首音符并按比例撑开覆盖的音符与增时线", () => {
    const parsed = compileValid(
        String.raw`@voice({1 2 3 4 5 6 7 1 2 3 4 5}, , "{a@@} {your @ @} {hello world @} {b @ c} {d\@} {e\@@@}")`,
    ).ast.content[0] as VoiceNode;
    const run = (text: string) => [{ text, mask: 0 }];
    deepStrictEqual(parsed.lyrics, [{
        name: "",
        tokens: [run("a"), null, null, run("your"), null, null, run("hello world"), null, run("b @ c"), run("d@"), run("e@"), null, null],
    }]);
    const serialized = parsed.toString("");
    ok(serialized.includes(String.raw`"{a@@} {your@@} {hello world@} {b \\@ c} {d\\@} {e\\@@@}"`), serialized);
    deepStrictEqual((parse(serialized).content[0] as VoiceNode).lyrics, parsed.lyrics);

    const aligned = layoutOf(`@voice({#1 - - 2}, , "{forever@@} end")`);
    const punctuated = layoutOf(`@voice({#1 - - 2}, , "“{forever@@}！” end")`);
    const [firstRegion, secondRegion] = aligned.attachments[0].regions;
    ok(nearly(firstRegion.x, aligned.hosts[0].box.x + aligned.hosts[0].ports["body.left"].x)
        && nearly(secondRegion.x + secondRegion.w / 2, aligned.hosts[3].box.x + aligned.hosts[3].ports["lyric"].x)
        && aligned.hosts.every((host, i) => nearly(host.box.x, punctuated.hosts[i].box.x)),
    "melisma left-aligns with first note digit and ignores hanging punctuation");

    const base = layoutOf(`@voice({1 2/ 3/ 4}, , "@ @ @ next")`);
    const short = layoutOf(`@voice({1 2/ 3/ 4}, , "{love@@} next")`);
    const long = layoutOf(`@voice({1 2/ 3/ 4}, , "{internationalization@@} next")`);
    const gapRatio = (res: typeof base) => (res.hosts[1].box.x - res.hosts[0].box.x) / (res.hosts[2].box.x - res.hosts[1].box.x);
    ok(base.hosts.every((host, i) => nearly(host.box.x, short.hosts[i].box.x))
        && nearly(gapRatio(long), gapRatio(base))
        && long.attachments[0].regions[0].x + long.attachments[0].regions[0].w <= long.attachments[0].regions[1].x,
    "short melisma preserves spacing; long melisma stretches proportionally");

    const crowded = layoutOf(`@voice({1 2 3 4 ${"1/ ".repeat(18)}}, , "{forever@@} next")`);
    ok(crowded.attachments[0].regions[0].x + crowded.attachments[0].regions[0].w <= crowded.attachments[0].regions[1].x,
        "melisma in a compressed line keeps rigid lower bounds");
});

test("歌词逐行排版：各系统独立基线、跨行/跨页/别行框互不牵连，匿名倚音块内歌词留在块内", () => {
    const cross = layoutOf(`@voice({1 2 @br() 3 4}, , "一 二 三 四")`);
    const baselines = new Set(attachmentCommands(cross.attachments[0]).filter(c => c.kind === "text").map(c => c.y.toFixed(6)));
    ok(baselines.size === 2 && cross.attachments[0].regions[0].y > cross.hosts[0].box.y
        && cross.attachments[0].regions.at(-1)!.y + cross.attachments[0].regions.at(-1)!.h > cross.hosts[3].box.y + cross.hosts[3].box.h);

    const paged = layoutOf(`@voice({1 @page() @voices(@voice(2),@voice(3))}, , la)`);
    const [firstPageWord] = paged.attachments.find(a => a.kind === "lyrics")!.regions;
    ok(firstPageWord.line === 0 && firstPageWord.y < paged.hosts[0].box.y + 40);

    for (const source of [`@voice({1 @br() @box(2)}, , "la la")`, `@stack(@voice(@box(1), , "la"), @voice(2, , "la"))`]) {
        const layout = compileScore(`@page(height=500px) ${source}`).layout;
        deepStrictEqual(layout.diagnostics, [], source);
        const [frame] = layout.attachments.find(item => item.kind === "box")!.regions;
        const lyrics = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
        ok(lyrics.every(r => r.y >= frame.y + frame.h || r.y + r.h <= frame.y)
            && (!source.includes("@br()") || lyrics.some(r => r.y + r.h <= frame.y)), source);
    }

    const crossFrame = (volta: string) => `@voice({@box(@stack(1,2),padding=20px) @br() @stack(3@a,4) 5@b ${volta}}, , "a b c")`;
    const line1Offsets = (source: string) => {
        const layout = layoutOf(source);
        const top = Math.min(...layout.hosts.filter(h => layout.lineOf(h.node) === 1).map(h => h.box.y));
        return layout.attachments.filter(a => a.kind === "lyrics").flatMap(a => a.regions)
            .filter(r => r.line === 1).map(r => Math.round((r.y - top) * 1e3));
    };
    const withVolta = line1Offsets(crossFrame("@volta(a,b,1)"));
    strictEqual(withVolta.length, 2);
    deepStrictEqual(withVolta, line1Offsets(crossFrame("")));

    const grace = layoutOf(`@grace(1, {@voice({2}, , "啊")})`);
    const [word] = grace.attachments.find(item => item.kind === "lyrics")!.regions;
    const { box } = grace.hosts.find(host => host.box.w > 0)!;
    ok(word && word.y + word.h <= box.y + box.h + 1e-6, "grace voice lyric stays inside grace box");
});

test("歌词只配给本声部所在轨：stack 分支与嵌套 voices 不抢占歌词槽，分支各自写 voice 时排在本轨之下", () => {
    const stacked = layoutOf("N: 1 & 1' 2 3 4 |\nL: a b c d\n");
    const stackedLyrics = stacked.attachments.filter(a => a.kind === "lyrics");
    strictEqual(stackedLyrics.length, 1);
    const mainNotes = stacked.hosts.filter(h => h.node.kind === "note" && h.node.track === stacked.hosts[0].node.track);
    strictEqual(stackedLyrics[0].regions.length, 4);
    for (let i = 0; i < 4; i++) {
        const r = stackedLyrics[0].regions[i], note = mainNotes[i];
        ok(nearly(r.x + r.w / 2, note.box.x + note.ports["lyric"].x) && r.y > note.box.y + note.box.h, `slot ${i}`);
    }

    const nested = layoutOf(`@voice({1 @voices(@voice({2}, , x), @voice({3}, , y)) 4}, , a b)`);
    const nestedLyrics = nested.attachments.filter(a => a.kind === "lyrics");
    deepStrictEqual(nestedLyrics.map(item => item.regions.length).sort(), [1, 1, 2]);
    const outer = nestedLyrics.find(item => item.regions.length === 2)!;
    const outerNotes = nested.hosts.filter(h => h.node.kind === "note" && h.node.track === nested.hosts[0].node.track);
    strictEqual(outerNotes.length, 2);
    for (let i = 0; i < 2; i++) {
        const r = outer.regions[i], note = outerNotes[i];
        ok(nearly(r.x + r.w / 2, note.box.x + note.ports["lyric"].x), `nested outer ${i}`);
    }

    const { attachments, hosts } = layoutOf(`@stack(@voice(1, , a), @voice(2, , b))`);
    const [upper, lower] = [...hosts].sort((l, r) => l.box.y - r.box.y);
    const [word] = attachments.filter(a => a.kind === "lyrics").map(a => a.regions[0]).filter(r => r.y < lower.box.y + lower.box.h);
    ok(word && word.y >= upper.box.y + upper.box.h && word.y + word.h <= lower.box.y);

    const framed = layoutOf(`@voice({@box(@stack(1,2),padding=20px) @br() @stack(3,@voice(4,,d))}, , a c)`);
    const [frame] = framed.attachments.find(item => item.kind === "box")!.regions;
    const words = framed.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
    const line0 = words.filter(r => r.line === 0);
    const [high, low] = framed.hosts.filter(h => framed.lineOf(h.node) === 1).sort((l, r) => l.box.y - r.box.y);
    strictEqual(line0.length, 1);
    ok(line0[0].y >= frame.y + frame.h
        && words.some(r => r.line === 1 && r.y >= high.box.y + high.box.h && r.y + r.h <= low.box.y));
});

test("lyricGap / lyricRowGap：默认、显式、@set、序列化、报错与跨行分页", () => {
    const rows = `"一 二", "三 四"`;
    const [first, , second] = lyricRowOffsets(`@voice({1 2}, , ${rows})`);
    ok(nearly(second - first, 18 * 0.88 + 18 * 0.25));

    for (const [args, gap, rowGap, fontSize] of [
        ["lyricGap=1em", 1, 0.25, 18],
        ["lyricRowGap=1em", 0.4, 1, 18],
        ["lyricGap=-0.2em, lyricRowGap=-0.1em", -0.2, -0.1, 18],
        ["LyricGap=20px", 20 / 36, 0.25, 36],
    ] as const) {
        const [defaultFirst] = lyricRowOffsets(`@voice({1 2}, , ${rows})`, fontSize);
        const [top, , next] = lyricRowOffsets(`@voice({1 2}, , ${rows}, ${args})`, fontSize);
        ok(nearly(top - defaultFirst, (gap - 0.4) * fontSize) && nearly(next - top, fontSize * (0.88 + rowGap)), args);
    }

    const explicit = recordCommands(layoutOf(`@voice({1 2}, , ${rows}, lyricGap=1em, lyricRowGap=0.5em)`));
    for (const source of [
        `@set(voice.lyricGap=1em, v.lyricRowGap=0.5em)\nN: 1 2\nL: 一 二\nL: 三 四`,
        `@set(voice.lyricGap=3em)\n@voice({1 2}, , ${rows}, lyricGap=1em, lyricRowGap=0.5em)`,
    ]) deepStrictEqual(recordCommands(compileValid(source).layout), explicit, source);
    deepStrictEqual(lyricRowOffsets(`{ @set(voice.lyricGap=3em) }\nN: 1 2\nL: 一 二\nL: 三 四`), [first, first, second, second]);

    // 不占位置、覆盖同名歌词行、保留行名大小写并按绝对值序列化
    const node = compileValid(`@voice({1 2}, , "一 二", Male="三 四", LyricGap=1em)`).ast.content[0] as VoiceNode;
    deepStrictEqual(node.lyrics.map(lyric => lyric.name), ["", "Male"]);
    strictEqual(node.lyricGap, 18);
    const invalid = compileScore(`@voice({1 2}, , "一 二", lyricGap=啊 啊)`);
    ok(invalid.diagnostics.some(item => item.code === "E_EXPR_SYNTAX") && (invalid.ast.content[0] as VoiceNode).lyrics.length === 1);

    const cfgSrc = `@set(voice.lyricGap=1em, voice.lyricRowGap=-2px)\nN: 1 2\nL: 一 二\nL(Male): 三 四`;
    const configured = compileValid(cfgSrc);
    const serialized = configured.ast.toString(cfgSrc);
    ok(serialized.includes("Male=") && serialized.includes("lyricGap=18px") && serialized.includes("lyricRowGap=-2px")
        && !compileValid(`@voice({1 2}, A)`).ast.toString("").includes("lyricGap"), serialized);
    deepStrictEqual(recordCommands(compileValid(`@set(voice.lyricGap=5em)\n${serialized}`).layout), recordCommands(configured.layout));

    // 跨行定位、推开下行与触发分页
    const cross = `{1 2 @br() 3 4}, , "一 二 三 四"`;
    const base = lyricRowOffsets(`@voice(${cross})`), shifted = lyricRowOffsets(`@voice(${cross}, lyricGap=1em)`);
    ok(shifted.length === 4 && shifted.every((offset, i) => nearly(offset - base[i], 18 * 0.6)));
    const noteTop = (source: string) => drawn(source)[2].box.y;
    ok(nearly(noteTop(`@voice(${cross}, lyricGap=1em)`) - noteTop(`@voice(${cross})`), 18 * 0.6));

    const paged = (gap: string) => layoutOf(`@page(height=260px) @voice({1 2 @br() 3 4 @br() 5 6}, , "一 二 三 四 五 六", lyricGap=${gap})`);
    strictEqual(paged("0.4em").pages.length, 1);
    const tall = paged("3em");
    ok(tall.pages.length > 1 && tall.attachments.find(a => a.kind === "lyrics")!.regions.every(region => {
        const page = tall.pages.find(item => region.line! >= item.lineStart && region.line! < item.lineEnd)!;
        return region.y + region.h <= page.bounds.y + page.bounds.h;
    }));
});

test("stack 分轨、对齐、复用、gap 与宿主上方避让", () => {
    const stacked = compileScore(`@stack({1 2}, {3 4})`);
    const [host0, branch0] = stacked.layout.hosts;
    ok(stacked.layout.hosts.length === 4
        && host0.node.track === stacked.lowering.rootTrack && host0.node.track !== branch0.node.track
        && nearly(host0.box.x + host0.box.anchor, branch0.box.x + branch0.box.anchor)
        && branch0.box.y < host0.box.y);

    const spacing = (source: string) => {
        const [host, branch] = drawn(source);
        return axisOf(host) - axisOf(branch);
    };
    const base = spacing(`@stack({1}, {2}, gap=0px)`);
    ok(nearly(spacing(`@stack({1}, {2}, gap=10px)`) - base, 10)
        && nearly(spacing(`{1} & {2} @stack({3}, {4}, gap=10px)`) - base, 10));
    expectCompileError(`@stack({1}, {2}, gap=-1px)`, "E_INVALID_STACK_GAP");

    const twoStacks = drawn(`@stack({1},{2}) 3 @stack({4},{5})`);
    ok(twoStacks[1].node.track === twoStacks[4].node.track && nearly(axisOf(twoStacks[1]), axisOf(twoStacks[4])));

    // 分支始终在宿主整块（含和弦与 voices 块）之上，并与首音符列对齐
    type Drawn = ReturnType<typeof drawn>;
    const aboveRest = (objects: Drawn, branch: Drawn[number]) => branch.box.y + branch.box.h
        <= Math.min(...objects.filter(object => object !== branch).map(object => object.box.y));
    const voicesHost = drawn(`@stack({@voices(@voice({1}), @voice({2}))}, {3})`);
    const anchors = voicesHost.map(o => o.box.x + o.box.anchor);
    const topBranch = voicesHost.reduce((a, b) => b.node.ast.sourceSpan.start > a.node.ast.sourceSpan.start ? b : a);
    ok(anchors.every(a => nearly(a, anchors[0])) && aboveRest(voicesHost, topBranch));
    const chordHost = drawn(`1&2 3^4`);
    ok(aboveRest(chordHost, chordHost.find(o => o.node.ast.sourceSpan.start === 2)!));
});

test("voices 居中对齐、空声部、嵌套、音轨复用与不与 stack 串轨", () => {
    for (const source of [
        "@voices(@voice({1}), @voice({@voices(@voice({2}))}))",
        "@voices(@voice({1}, A), @voice({@voices(@voice({2}, B), @voice({3}, C))}, D))",
    ]) {
        const res = compileScore(source);
        ok(res.diagnostics.length === 0 && res.layout.attachments.every(a => a.regions.every(r => Number.isFinite(r.y))));
    }

    const two = drawn(`1 @voices(@voice({2}), @voice({3})) 4`);
    ok(nearly((axisOf(two[1]) + axisOf(two[2])) / 2, axisOf(two[0]))
        && two[1].node.track !== two[0].node.track && two[2].node.track !== two[0].node.track);

    const three = drawn(`1 @voices(@voice({2}), @voice({3}), @voice({4})) 5`);
    ok(nearly((axisOf(three[1]) + axisOf(three[3])) / 2, axisOf(three[0])) && nearly(axisOf(three[2]), axisOf(three[0])));

    // 嵌套 stack 只撑开相邻基线，不移动 voices 语义中心，且三内容轨不串入宿主轨
    const nested = drawn(`1 @voices(@voice({2}), @voice({@stack({3},{9})}), @voice({4})) 5`);
    ok(nearly((axisOf(nested[1]) + axisOf(nested[4])) / 2, axisOf(nested[0]))
        && axisOf(nested[3]) < axisOf(nested[2])
        && axisOf(nested[2]) - axisOf(nested[1]) > axisOf(nested[4]) - axisOf(nested[2]));
    const mixed = compileScore(`@voices(@voice({1}), @voice({@stack({2},{3})}))`);
    const mixedTracks = new Set(mixed.layout.hosts.filter(o => o.box.h > 0).map(o => o.node.track));
    ok(mixedTracks.size === 3 && !mixedTracks.has(mixed.lowering.rootTrack));

    // 空声部保留默认高度槽位并参与居中
    const emptyVoice = drawn(`1 @voices(@voice({}), @voice({3})) 4`);
    const namedEmpty = drawn(`1 @voices(@voice({}, A), @voice({3}, B)) 4`).filter(node => !node.node.T.isZero());
    ok(axisOf(emptyVoice[1]) > axisOf(emptyVoice[0]) && nearly(axisOf(namedEmpty[1]), axisOf(emptyVoice[1])));

    // 同声部数共用音轨，不同声部数各自占轨
    const mixedArity = drawn(`1 @voices(@voice({2}), @voice({3})) 4 @voices(@voice({5}), @voice({6}), @voice({7})) 8`);
    ok(nearly((axisOf(mixedArity[1]) + axisOf(mixedArity[2])) / 2, axisOf(mixedArity[0]))
        && nearly((axisOf(mixedArity[4]) + axisOf(mixedArity[6])) / 2, axisOf(mixedArity[0]))
        && mixedArity[1].node.track !== mixedArity[4].node.track);
    const sameArity = drawn(`1 @voices(@voice({2}), @voice({3})) 4 @voices(@voice({5}), @voice({6})) 7`);
    ok(sameArity[1].node.track === sameArity[4].node.track && sameArity[2].node.track === sameArity[5].node.track
        && nearly(axisOf(sameArity[1]), axisOf(sameArity[4])));
});

test("声部间距：普通连音线借用间距，超高外扩、gap/minGap 与冲突告警", () => {
    const gapOf = (source: string) => {
        const notes = drawn(source);
        return notes[1].box.y - (notes[0].box.y + notes[0].box.h);
    };
    ok(nearly(gapOf(`@voices(@voice({1 2}), @voice({3@a 4@b @tie(a,b)}))`), 18 * 0.75));
    const tall = layoutOf(`@voices(@voice({1 2}), @voice({3@a 4@b @tie(a,b,height=30px)}))`);
    const upper = tall.hosts.find(o => o.box.h > 0)!, tie = tall.attachments.find(a => a.layer === "foreground")!.regions[0];
    ok(nearly(tie.y - (upper.box.y + upper.box.h), 18 * 0.2));

    for (const [source, expected] of [
        [`@voices(@voice({1}), @voice({2}), gap=30px)`, 30],
        [`@set(voices.gap=28px)\nN: 1\nN: 2`, 28],
        [`@set(vs.gap=2em) @vs(@voice({1}), @voice({2}))`, 36],
        [`@voices(@voice({1}), @voice({3^4}), gap=20px, minGap=14px)`, 14],
        [`@set(voices.minGap=12px)\nN: 1\nN: 3^4`, 12],
    ] as const) ok(nearly(gapOf(source), expected), source);

    const configured = compileValid(`@set(voices.gap=32px, voices.minGap=12px)\nN: 1\nN: 2`);
    deepStrictEqual(recordCommands(compileValid(configured.ast.toString("")).layout), recordCommands(configured.layout));
    expectCompileError(`@voices(@voice({1}), @voice({2}), gap=-1px)`, "E_INVALID_VOICES_GAP");
    expectCompileError(`@voices(@voice({1}), @voice({2}), minGap=-1px)`, "E_INVALID_VOICES_GAP");

    for (const [a, b] of [["2em", "20em"], ["20em", "2em"]]) {
        const res = compileScore(`{\n@set(voices.gap=${a})\nN: 1\nN: 2\n}{\n@set(voices.gap=${b})\nN: 3\nN: 4\n}`);
        const [u1, l1, u2, l2] = res.layout.hosts.filter(o => o.box.h > 0);
        ok(res.diagnostics.some(d => d.code === "W_VOICES_GAP_CONFLICT")
            && u1.node.track === u2.node.track && l1.node.track === l2.node.track
            && nearly(u1.box.y, u2.box.y) && nearly(l1.box.y, l2.box.y) && nearly(l1.box.y - (u1.box.y + u1.box.h), 360));
    }
});

const fourVoices = '@voice({1 2}, A), @voice({3 4}, B), @voice({5 6}, C), @voice({7 1}, D)';
const connectionSpecsOf = (source: string) => parseConnections(source, { start: 0, end: source.length });

test("多声部括线、connect 解析校验与局部渲染", () => {
    const bracketed = layoutOf(`@voices(@voice({1}, 上), @voice({2}, 中), @voice({3}, 下))`);
    const bracket = bracketed.attachments.find(item => item.layer === "background")?.regions[0];
    const voices = bracketed.hosts.filter(o => !o.node.T.isZero());
    const nameHost = bracketed.hosts.find(o => o.node.T.isZero());
    ok(bracket && bracket.h > 0 && bracket.y < axisOf(voices[0]) && bracket.y + bracket.h > axisOf(voices[2])
        && nameHost && bracket.x > nameHost.box.x + nameHost.box.anchor && bracket.x + bracket.w < voices[0].box.x);
    strictEqual(layoutOf(`@voices(@voice({1}, 上))`).attachments.length, 0);

    for (const [connect, expanded] of [["[3]", "[3-3]"], ["{1-2}[3]", "{1-2}[3-3]"]]) {
        deepStrictEqual(connectionSpecsOf(connect), connectionSpecsOf(expanded));
        deepStrictEqual(
            recordCommands(compileValid(`@voices(${fourVoices}, connect=${quoteSourceString(connect)})`).layout),
            recordCommands(compileValid(`@voices(${fourVoices}, connect=${quoteSourceString(expanded)})`).layout),
        );
    }

    for (const bad of ["[]", "{}", "[0-2]", "[2-1]", "[1-5]", "{1.5-2}", "[1-2}", "[1-2]oops", "[1 2-3]"]) {
        expectDiagnostic(() => compileScore(`@voices(${fourVoices}, connect=${quoteSourceString(bad)})`, { variables: { strict: true } }), "E_VOICES_CONNECT");
    }

    const emptyCmds = attachmentCommands(layoutOf(`@voices(${fourVoices}, connect="")`).attachments.find(a => a.layer === "background")!);
    strictEqual(emptyCmds.length, 1);
    strictEqual(emptyCmds[0].kind, "rect");

    const members = Array.from({ length: 5 }, (_, i) => `@voice({${i + 1}}, Voice${i + 1})`).join(",");
    const partial = layoutOf(`@voices(${members}, connect="{2-4}")`, 22);
    const curves = attachmentCommands(partial.attachments.find(a => a.layer === "background")!).filter(c => c.kind === "path");
    const notes = partial.hosts.filter(o => !o.node.T.isZero());
    const curveBounds = pathBounds(curves[0].commands);
    ok(nearly(curveBounds.y, axisOf(notes[1]) - 11) && nearly(curveBounds.y + curveBounds.h, axisOf(notes[3]) + 11));
});

test("V 语法糖分组、行内/CRLF、空组报错与组名解析往返", () => {
    const source = "V{}:\nN(A): 1 2\nN(B): 3 4\nV[]:\nN(C): 5 6\nL: la la\nN(D): 7 1";
    const result = compileValid(source);
    strictEqual(result.ast.content[0].children!.length, 4);
    ok(result.lowering.duration.equals(2));
    const serialized = result.ast.content[0].toString(source);
    ok(serialized.includes('connect="{1-2}[3-4]"'), serialized);
    deepStrictEqual(recordCommands(compileValid(serialized).layout), recordCommands(result.layout));

    for (const [inline, expanded] of [
        ["1 V{}: N:2 N:3", '1 @voices(@voice(2), @voice(3), connect="{1-2}")'],
        ["V{}:N:1 N:2 V[]:N:3 N:4 V|:N:5", '@voices(@voice(1), @voice(2), @voice(3), @voice(4), @voice(5), connect="{1-2}[3-4]")'],
    ]) {
        deepStrictEqual(recordCommands(compileValid(inline, { variables: { strict: true } }).layout), recordCommands(compileValid(expanded).layout), inline);
    }

    const crlf = 'V{}:\r\nN:1\r\nL:"la"\r\nV[]:\r\nN:2\r\nN:3';
    deepStrictEqual(recordCommands(compileValid(crlf).layout), recordCommands(compileValid(crlf.replaceAll("\r\n", "\n")).layout));

    for (const empty of ["V{}:", "V{}:\n\nN: 1", "V{}:\nV[]:\nN: 1"]) expectCompileError(empty, "E_VOICES_GROUP_EMPTY");
    expectCompileError("N: 1\nV{}:\nL: la\nN: 2", "E_LYRICS_WITHOUT_VOICE_NOTES");

    // 分组总名称解析、校验与 V 语法糖往返
    deepStrictEqual(connectionSpecsOf('{1-2:钢琴}[ 3 - 4 : Mixed Choir 1 ]{-:总谱}[2:"Solo: [I]"]'), [
        { kind: "brace", from: 1, to: 2, name: "钢琴" },
        { kind: "bracket", from: 3, to: 4, name: "Mixed Choir 1" },
        { kind: "brace", from: undefined, to: undefined, name: "总谱" },
        { kind: "bracket", from: 2, to: 2, name: "Solo: [I]" },
    ]);
    for (const bad of ["{钢琴}", "{:钢琴}", "[合唱]", "[:合唱]", "{1-2:}", "{1-2:   }", '{1-2:""}', "{1-2:钢琴", "[1-2:钢琴}", "{1-2:a:b}", '{1-2:"unclosed}', '{1-2:"\\u12"}', "{1-2}钢琴"]) {
        expectDiagnostic(() => compileScore(`@voices(${fourVoices}, connect=${quoteSourceString(bad)})`, { variables: { strict: true } }), "E_VOICES_CONNECT");
    }

    const sugarSrc = 'V{钢琴}:\nN(右手): 1 2\nN(左手): 3 4\nV["Mixed: [I]"]:\nN(女高): 5 6\nN(女低): 7 1';
    const explicitSrc = `@voices(@voice({1 2}, 右手), @voice({3 4}, 左手), @voice({5 6}, 女高), @voice({7 1}, 女低), connect=${quoteSourceString('{1-2:钢琴}[3-4:"Mixed: [I]"]')})`;
    const sugarRes = compileValid(sugarSrc, { variables: { strict: true } });
    const sugarSer = sugarRes.ast.toString(sugarSrc);
    ok(sugarSer.includes(`connect=${quoteSourceString('{1-2:钢琴}[3-4:"Mixed: [I]"]')}`), sugarSer);
    deepStrictEqual(recordCommands(sugarRes.layout), recordCommands(compileValid(explicitSrc, { variables: { strict: true } }).layout));
    deepStrictEqual(recordCommands(compileValid(sugarSer).layout), recordCommands(sugarRes.layout));
});

test("分组总名称定位、纵向居中、字体与跨轨横向避让", () => {
    const mixed = compileValid(`@set(font="Group Font") @voices(
        @voice({1 2}, 右手), @voice({3 4}, 左手), @voice({5 6}), @voice({7 1}),
        connect="{1-2:钢琴}[3-4:伴奏][-:总谱]"
    )`);
    const connector = mixed.layout.attachments.find(a => a.layer === "background")!;
    const texts = attachmentCommands(connector).filter(c => c.kind === "text");
    deepStrictEqual(texts.map(c => c.text), ["钢琴", "伴奏", "总谱"]);
    ok(texts.every(c => c.style.fontFamily === "Group Font"));

    const anchorX = mixed.layout.hosts.find(o => o.node.T.isZero())!;
    const labelAnchor = anchorX.box.x + anchorX.box.anchor;
    const notes = mixed.layout.hosts.filter(o => !o.node.T.isZero());
    const [piano, accomp, tutti] = texts;
    const innerRight = Math.max(...["右手", "左手"].map(s => layoutContext.textMeasurer.measureText(s, piano.style).w));
    ok(nearly(accomp.x, labelAnchor) && nearly(piano.x, labelAnchor - innerRight - 9) && nearly(tutti.x, piano.x));

    const centerY = (first: number, last: number, text: string) => {
        const m = layoutContext.textMeasurer.measureText(text, piano.style);
        return (axisOf(notes[first]) + axisOf(notes[last])) / 2 - m.h / 2 + m.baseline;
    };
    ok(nearly(piano.y, centerY(0, 1, "钢琴")) && nearly(accomp.y, centerY(2, 3, "伴奏")) && nearly(tutti.y, centerY(0, 3, "总谱")));

    const left = Math.min(...connector.regions.map(r => r.x));
    const pianoW = layoutContext.textMeasurer.measureText("钢琴", piano.style).w;
    ok(left <= piano.x - pianoW + 1e-6 && mixed.layout.bounds.x <= left + 1e-6 && left >= 0);

    // 组名纵跨所连的声部：前序上轨/下轨长文字与宿主轨上的框都要让开它
    for (const source of [
        `@voices(@voice({1 "这是一段非常非常长的行内文字"}), @voice({1 2})) @voices(@voice({3}, 右手, 男声="词"), @voice({4}, 左手), connect="{1-2:非常长的分组总名称}")`,
        `@voices(@voice({1 2}), @voice({1 "abcdefghijklmnop"})) @voices(@voice(1), @voice(2), connect="{2:LongGroup}")`,
        `@box(1,padding=8px) @voices(@voice(1), @voice(2), connect="{1-2:LongGroup}")`,
    ]) {
        const layout = layoutOf(source);
        const before = Math.max(
            ...layout.hosts.filter(({ node }) => node.ast instanceof ASTFunctionNode && node.ast.callName === "text").map(({ box }) => box.x + box.w),
            ...layout.attachments.filter(item => item.kind === "box").map(({ regions: [frame] }) => frame.x + frame.w),
        );
        const brace = layout.attachments.filter(item => item.kind === "voices").at(-1)!;
        ok(Math.min(...brace.regions.map(r => r.x)) >= before - 1e-6, source);
    }
});

test("歌词与标签的 Markdown 富文本、转义、标点悬挂与往返序列化", () => {
    const source = `V{_合唱_}:\nN(女高): 1 2 3 4 5\nL(*领*): *春眠* **不觉** ^晓^\nN(**女低**): 1 2 3 4 5\nL: _hel-lo_ *你 @ ^好^*`;
    const compiled = compileValid(source);
    deepStrictEqual(recordCommands(compileValid(compiled.ast.toString(source)).layout), recordCommands(compiled.layout));

    const cmds = recordCommands(compiled.layout).filter(c => c.kind === "text");
    ok(!cmds.find(c => c.text === "女高")!.style.fontWeight
        && cmds.find(c => c.text === "女低")!.style.fontWeight === "bold"
        && cmds.find(c => c.text === "领")!.style.fontStyle === "italic"
        && !cmds.find(c => c.text === "领")!.style.fontWeight);
    for (const ch of "春眠你好") strictEqual(cmds.find(t => t.text === ch)!.style.fontStyle, "italic");
    for (const ch of "不觉") strictEqual(cmds.find(t => t.text === ch)!.style.fontWeight, "bold");

    // 槽内掩码切换、反斜杠与字面量转义（含引号/无引号/组名）往返不失真
    const escaped = [
        String.raw`@voice({1 2 3 4 5}, , "hel\-lo \@ {你\}好} {\*字面\*} {a\\b}")`,
        String.raw`N: 1 2 3 4 5` + "\n" + String.raw`L: "hel\-lo \@ {你\}好} {\*字面\*} {a\\b}"`,
        String.raw`N: 1 2 3 4 5` + "\n" + String.raw`L: hel\-lo \@ {你\}好} {\*字面\*} {a\\b}`,
    ];
    for (const tricky of [`@voice({1 2}, , "*a_b_* c")`, `@voice({1 2}, , "a\\\\ b")`, `@voice({1 2}, , "{a\\\\\\\\} b")`, ...escaped]) {
        const orig = compileValid(tricky);
        deepStrictEqual(recordCommands(compileValid(orig.ast.toString(tricky)).layout), recordCommands(orig.layout), tricky);
    }
    for (const src of escaped) deepStrictEqual(lyricTexts(src), ["hel-lo", "@", "你}好", "*字面*", String.raw`a\b`], src);

    for (const src of [String.raw`V{\*}:` + "\nN:1\nN:2", String.raw`@voices(@voice({1}), @voice({2}), connect="{1-2:\*}")`]) {
        const res = compileValid(src), rt = res.ast.toString(src);
        ok(recordCommands(res.layout).some(c => c.kind === "text" && c.text === "*") && rt.includes(String.raw`connect="{1-2:\\*}"`), rt);
        deepStrictEqual(recordCommands(compileValid(rt).layout), recordCommands(res.layout));
    }

    const plainLayout = layoutOf(`@voice({1 2}, , "你好")`);
    for (const lyric of [`"“*你好*！”"`, `"*“你好！”*"`, `"_**你好**！_"`]) {
        const rich = layoutOf(`@voice({1 2}, , ${lyric})`);
        ok(plainLayout.hosts.every((host, i) => nearly(rich.hosts[i].box.x, host.box.x)), lyric);
    }
});