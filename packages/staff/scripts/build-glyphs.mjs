// 从 Bravura 预提取五线谱字形，生成 src/bravura.ts；运行时不依赖字体
//
//   node scripts/build-glyphs.mjs [Bravura.otf] [Bravura.json]
//
// 省略路径时下载固定版本。坐标单位为五线谱间距（staff space），y 轴向下；
// 包围盒与锚点取自官方元数据，轮廓取自 OTF，二者同一版本。

import { readFile, writeFile } from "node:fs/promises";
import opentype from "opentype.js";

const VERSION = "bravura-1.482";
const BASE = `https://raw.githubusercontent.com/steinbergmedia/bravura/${VERSION}/redist`;

/** SMuFL 名称 → 码位；名称同时是生成表的键 */
const GLYPHS = {
    gClef: 0xE050,
    fClef: 0xE062,
    noteheadWhole: 0xE0A2,
    noteheadHalf: 0xE0A3,
    noteheadBlack: 0xE0A4,
    noteheadXHalf: 0xE0A8,
    noteheadXBlack: 0xE0A9,
    accidentalFlat: 0xE260,
    accidentalNatural: 0xE261,
    accidentalSharp: 0xE262,
    accidentalDoubleSharp: 0xE263,
    accidentalDoubleFlat: 0xE264,
    flag8thUp: 0xE240,
    flag8thDown: 0xE241,
    flag16thUp: 0xE242,
    flag16thDown: 0xE243,
    flag32ndUp: 0xE244,
    flag32ndDown: 0xE245,
    flag64thUp: 0xE246,
    flag64thDown: 0xE247,
    flag128thUp: 0xE248,
    flag128thDown: 0xE249,
    flag256thUp: 0xE24A,
    flag256thDown: 0xE24B,
    restWhole: 0xE4E3,
    restHalf: 0xE4E4,
    restQuarter: 0xE4E5,
    rest8th: 0xE4E6,
    rest16th: 0xE4E7,
    rest32nd: 0xE4E8,
    rest64th: 0xE4E9,
    rest128th: 0xE4EA,
    rest256th: 0xE4EB,
    augmentationDot: 0xE1E7,
    wiggleArpeggiatoUp: 0xEAA9,
    wiggleArpeggiatoUpArrow: 0xEAAD,
    wiggleArpeggiatoDownArrow: 0xEAAE,
    ...Object.fromEntries(Array.from({ length: 10 }, (_, digit) => [`timeSig${digit}`, 0xE080 + digit])),
};

/** 排版用到的官方默认值 */
const ENGRAVING = [
    "staffLineThickness", "stemThickness", "beamThickness", "beamSpacing",
    "legerLineThickness", "legerLineExtension", "thinBarlineThickness", "thickBarlineThickness",
    "barlineSeparation", "repeatBarlineDotSeparation", "tieMidpointThickness",
];

const ANCHORS = ["stemUpSE", "stemDownNW", "stemUpNW", "stemDownSW"];

/** SMuFL 的琶音波纹横向绘制，逆时针转 90° 竖起来，自下而上 */
const UPRIGHT = new Set(["wiggleArpeggiatoUp", "wiggleArpeggiatoUpArrow", "wiggleArpeggiatoDownArrow"]);

async function load(path, name, binary) {
    if (path) return readFile(path, binary ? undefined : "utf8");
    const response = await fetch(`${BASE}/${name}`);
    if (!response.ok) throw new Error(`下载 ${name} 失败：${response.status}`);
    return binary ? Buffer.from(await response.arrayBuffer()) : response.text();
}

const [otfPath, metadataPath] = process.argv.slice(2);
const font = opentype.parse((await load(otfPath, "otf/Bravura.otf", true)).buffer);
const metadata = JSON.parse(await load(metadataPath, "Bravura.json", false));

const num = value => String(Math.round(value * 1000) / 1000 || 0);
const point = ([x, y]) => [Number(num(x)), Number(num(-y))];

function pathData(codepoint, upright) {
    const glyph = font.charToGlyph(String.fromCodePoint(codepoint));
    if (!glyph || glyph.index === 0) throw new Error(`Bravura 缺少 U+${codepoint.toString(16).toUpperCase()}`);
    // 逆时针转 90°：(x, y) → (y, -x)
    const xy = upright ? (x, y) => `${num(y)} ${num(-x)}` : (x, y) => `${num(x)} ${num(y)}`;
    // em = 4 个间距，getPath 已把 y 轴翻转向下
    return glyph.getPath(0, 0, 4).commands.map(command => {
        switch (command.type) {
            case "M": case "L": return `${command.type}${xy(command.x, command.y)}`;
            case "Q": return `Q${xy(command.x1, command.y1)} ${xy(command.x, command.y)}`;
            case "C": return `C${xy(command.x1, command.y1)} ${xy(command.x2, command.y2)} ${xy(command.x, command.y)}`;
            case "Z": return "Z";
            default: throw new Error(`未知路径命令 ${command.type}`);
        }
    }).join("");
}

const entries = Object.entries(GLYPHS).map(([name, codepoint]) => {
    const bbox = metadata.glyphBBoxes[name];
    const [left, bottom] = point(bbox.bBoxSW);
    const [right, top] = point(bbox.bBoxNE);
    const upright = UPRIGHT.has(name);
    const box = upright ? [top, -right, bottom, -left] : [left, top, right, bottom];
    // 竖起的波纹没有符干锚点
    const anchors = Object.entries(metadata.glyphsWithAnchors[name] ?? {})
        .filter(([anchor]) => ANCHORS.includes(anchor))
        .map(([anchor, value]) => `${anchor}: [${point(value).join(", ")}]`);
    return `    ${name}: {\n        box: [${box.map(num).join(", ")}],\n`
        + (anchors.length ? `        anchors: { ${anchors.join(", ")} },\n` : "")
        + `        d: "${pathData(codepoint, upright)}",\n    },`;
});

const engraving = ENGRAVING.map(key => `    ${key}: ${metadata.engravingDefaults[key]},`);

// 许可证写成 /*! 法律注释，压缩与打包时保留
await writeFile(new URL("../src/bravura.ts", import.meta.url), `\
/*!
 * Bravura ${metadata.fontVersion}: https://github.com/steinbergmedia/bravura
 * Copyright (c) 2026, Steinberg Media Technologies GmbH, with Reserved Font Name "Bravura".
 * Licensed under the SIL Open Font License, Version 1.1 (OFL-1.1); full license: Bravura-LICENSE.txt in the package root.
 */
// 由 scripts/build-glyphs.mjs 从 ${VERSION} 生成，请勿手改
// 单位为五线谱间距，y 轴向下；box 为 [左, 上, 右, 下]；琶音波纹已竖起

export const ENGRAVING = {
${engraving.join("\n")}
} as const;

export const BRAVURA = {
${entries.join("\n")}
} as const;
`);
console.log(`已生成 ${entries.length} 个字形`);
