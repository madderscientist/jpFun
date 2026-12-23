import assert from "node:assert/strict";
import test from "node:test";
import { coreSource, loadCore, read } from "./bundle-fixtures.mjs";

test("browser bundle references the separately distributed Bravura glyph license", async () => {
  const license = await read("Bravura-LICENSE.txt");
  assert.match(license, /Copyright \(c\) 2026, Steinberg Media Technologies GmbH/);
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.match(license, /OTHER DEALINGS IN THE FONT SOFTWARE\./);
  assert.equal(await read("packages/jpfun/dist/Bravura-LICENSE.txt"), license);
  const manifest = JSON.parse(await read("packages/jpfun/package.json"));
  assert.ok(manifest.files.includes("Bravura-LICENSE.txt") && manifest.files.includes("dist"));
  for (const glyph of ["turn.js", "coda.js"]) {
    const glyphModule = await read(`packages/jpfun/dist/functions/symbol/symbols/${glyph}`);
    const notice = glyphModule.match(/\/\*![\s\S]*?\*\//)?.[0];
    assert.ok(notice?.includes("OFL-1.1") && notice.includes("Bravura-LICENSE.txt"));
    assert.ok(coreSource.includes(notice), `browser bundle must preserve the short OFL notice for ${glyph}`);
  }
});

test("default bundle exports core without converters", () => {
  const core = loadCore();
  assert.equal(typeof core.compileScore, "function");
  assert.equal(typeof core.lowerScore, "function");
  assert.ok(Array.isArray(core.symbols?.core));
  assert.equal(typeof core.SymbolNode?.with, "function");
  assert.equal(core.midiJsonToJpFun, undefined);
  assert.equal(core.musicXmlToJpFun, undefined);
});

test("page opens and configures sheets through ESM and IIFE entry points", async () => {
  const esm = await import("../packages/jpfun/dist/index.js");
  for (const entry of [esm, loadCore()]) {
    const { diagnostics, layout, lowering } = entry.compileScore("@page(width=320px) 1 @page(width=420px,justify=false)");
    assert.equal(diagnostics.length, 0);
    assert.equal(layout.pages.length, 2);
    assert.equal(layout.pages[1].bounds.w, 420);
    assert.equal("pageStarts" in lowering, false);
  }
});
