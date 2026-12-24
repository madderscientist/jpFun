import test from "node:test";
import { deepStrictEqual, ok as assert, throws } from "node:assert/strict";
import { DOMParser } from "@xmldom/xmldom";

import { ASTFunctionNode, compilePlayback, compileScore, paintLayout, RecordingPainter } from "jpfun";
import { musicXmlToJpFun as convertMusicXmlElement, type MusicXmlToJpFunOptions } from "@jpfun/convert/musicxml";
import { assertProgramsAt, compileValid, playbackOf, playedNotes } from "./helpers.js";

function importMusicXml(source: string, options?: MusicXmlToJpFunOptions) {
  const errors: string[] = [];
  const document = new DOMParser({
    onError(level, message) {
      if (level !== "warning") errors.push(message);
    },
  }).parseFromString(source, "application/xml");
  if (errors.length > 0 || !document.documentElement) {
    throw new SyntaxError(`Invalid MusicXML: ${errors[0] ?? "missing document element"}`);
  }
  return convertMusicXmlElement(document.documentElement, options);
}

function musicXmlToJpFun(source: string, options?: MusicXmlToJpFunOptions) {
  return importMusicXml(source, options).script;
}

function compileMusicXml(xml: string, options?: MusicXmlToJpFunOptions) {
  const { script, diagnostics } = importMusicXml(xml, options);
  deepStrictEqual(diagnostics, []);
  const compiled = compileValid(script);
  const playback = compilePlayback(compiled.lowering);
  deepStrictEqual(playback.diagnostics, [], script);
  return { ...compiled, script, playback };
}

function drawnTexts(source: string) {
  const recording = new RecordingPainter();
  paintLayout(compileScore(source).layout, recording);
  return recording.commands.filter(command => command.kind === "text");
}

function expectTokens(script: string, ...tokens: string[]) {
  for (const token of tokens) assert(script.includes(token), `Missing ${token} in ${script}`);
}

const warningLocations = (result: ReturnType<typeof importMusicXml>) =>
  result.diagnostics.map(({ code, location }) => [code, location.element]);

type Part = [id: string, name: string, measures: string, instruments?: string];

function scoreParts(...parts: Part[]) {
  const list = parts.map(([id, name, , instruments = ""]) =>
    `<score-part id="${id}"><part-name>${name}</part-name>${instruments}</score-part>`);
  const bodies = parts.map(([id, , measures]) => `<part id="${id}">${measures}</part>`);
  return `<part-list>${list.join("")}</part-list>${bodies.join("")}`;
}

const partwise = (measures: string, name = "Part") =>
  `<score-partwise version="4.0">${scoreParts(["P1", name, measures])}</score-partwise>`;
const fullScore = (...parts: Part[]) =>
  `<?xml version="1.0"?><score-partwise version="4.0">${scoreParts(...parts)}</score-partwise>`;
const singlePart = (name: string, measures: string, instruments = "") =>
  `<score-partwise>${scoreParts(["P1", name, measures, instruments])}</score-partwise>`;

const bar = (number: number, attributes: string, body: string) =>
  `<measure number="${number}">${attributes && `<attributes>${attributes}</attributes>`}${body}</measure>`;
const key = (fifths: number, attributes = "") => `<key${attributes}><fifths>${fifths}</fifths></key>`;
const time = (beats: number, unit = 4) => `<time><beats>${beats}</beats><beat-type>${unit}</beat-type></time>`;
const meter = (beats: number, divisions = 1, unit = 4) => `<divisions>${divisions}</divisions>${time(beats, unit)}`;
const backup = (duration = 1) => `<backup><duration>${duration}</duration></backup>`;
const pitch = (step: string, octave = 4) => `<pitch><step>${step[0]}</step>${
  step[1] === "#" ? "<alter>1</alter>" : ""}<octave>${octave}</octave></pitch>`;
const C4 = pitch("C"), D4 = pitch("D"), E4 = pitch("E"), F4 = pitch("F");
const note = (body: string, duration = 1, extra = "") => `<note>${body}<duration>${duration}</duration>${extra}</note>`;
const voiced = (body: string, duration = 1, extra = "", voice = 1) =>
  note(body, duration, `<voice>${voice}</voice>${extra}`);
const notations = (marks: string) => `<notations>${marks}</notations>`;
const convertBar = (beats: number, body: string, divisions = 1) =>
  musicXmlToJpFun(partwise(bar(1, meter(beats, divisions), body)));

const threeFour = `<divisions>4</divisions>${key(1)}${time(3)}`;
const piano = voiced(pitch("G"), 4, "<staff>1</staff>") + voiced("<chord/>" + pitch("B"), 4, "<staff>1</staff>")
  + voiced("<rest/>", 8, "<staff>1</staff>") + backup(12) + voiced(pitch("G", 3), 12, "<staff>2</staff>", 5);
const SCORE = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>Example</work-title></work>
  ${scoreParts(["P1", "Piano", bar(1, threeFour, piano)], ["P2", "Flute", bar(1, threeFour, voiced(pitch("D", 5), 12))])}
</score-partwise>`;

function restScore(count: number, style = count, extra = "", beats = 4) {
  const attributes = meter(beats) + `<measure-style><multiple-rest>${style}</multiple-rest></measure-style>`;
  const rest = voiced('<rest measure="yes"/>', beats);
  const bars = Array.from({ length: count }, (_, i) =>
    bar(i + 1, i === 0 ? attributes : "", (i === 1 ? extra : "") + rest));
  return singlePart("Rest", bars.join(""));
}

function slideScore(marks: string[], middle = "") {
  const notes = marks.map((mark, i) =>
    (i === 1 ? middle : "") + note(i === 1 ? pitch("F", 5) : pitch("B"), 1, notations(mark)));
  return singlePart("Flute", bar(1, "<divisions>1</divisions>", notes.join("")));
}

test("MusicXML MuseScore slide and four chord-line articulations retain visual marks and playback", () => {
  const marks = [
    '<slide line-type="solid" number="1" type="start"/>',
    '<slide line-type="solid" number="1" type="stop"/>',
    '<articulations><doit line-shape="straight"/><scoop line-shape="straight"/></articulations>',
    '<articulations><falloff line-shape="straight"/><plop line-shape="straight"/></articulations>',
  ];
  const result = compileMusicXml(slideScore(marks));
  assert((result.script.match(/@gliss\(/g) ?? []).length === 1, result.script);
  expectTokens(result.script, "side=pre, direction=up", "side=pre, direction=down",
    "side=post, direction=up", "side=post, direction=down");
  assert(result.layout.attachments.filter(item => item.sourceSpan
    && /^@(gliss|slide)\(/.test(result.script.slice(item.sourceSpan.start))).length === 5,
    "one gliss and four slide arrows");
  const plain = compileMusicXml(slideScore(["", "", "", ""]));
  const notes = (plan: typeof result.playback) => playedNotes(plan)
    .map(note => [note.midi, note.start.toString(), note.end.toString()]);
  deepStrictEqual(notes(result.playback), [
    [71, "0", "1/6"],
    [72, "1/6", "1/3"],
    [73, "1/3", "1/2"],
    [74, "1/2", "2/3"],
    [75, "2/3", "5/6"],
    [76, "5/6", "1"],
    ...notes(plain.playback).slice(1),
  ]);
});

test("MusicXML glissando kinds and numbers pair independently and report unsupported shapes", () => {
  const result = importMusicXml(slideScore([
    '<slide type="start" number="1"/><glissando type="start" number="1" line-type="wavy"/>',
    '<slide type="stop" number="1"/><glissando type="stop" number="1"/>',
  ]));
  assert((result.script.match(/@gliss\(/g) ?? []).length === 2, result.script);
  deepStrictEqual(result.diagnostics.map(item => item.code), ["W_MUSICXML_APPROXIMATED"]);
  compileValid(result.script);
  const start = '<slide type="start"/>', stop = '<slide type="stop"/>';
  for (const marks of [[start, ""], ["", stop], [start, start]]) {
    const unmatched = importMusicXml(slideScore(marks));
    assert(unmatched.diagnostics.length > 0 && unmatched.diagnostics.every(item =>
      item.code === "W_MUSICXML_UNRESOLVED_RELATION"), "unmatched relationships must warn");
    assert(!unmatched.script.includes("@gliss("), "no dangling labels");
    assert(unmatched.diagnostics.every(item => item.location.element === "slide"));
  }
  const crossLine = compileMusicXml(slideScore([start, stop], '</measure><measure number="2"><print new-system="yes"/>'));
  const crossLineGliss = crossLine.layout.attachments.find(item => item.sourceSpan
    && crossLine.script.slice(item.sourceSpan.start).startsWith("@gliss("));
  assert(crossLineGliss?.regions.length === 2, "cross-line glissando spans two lines");
  const F5 = pitch("F", 5);
  const simultaneous = importMusicXml(slideScore([start, stop]).replace(F5, "<chord/>" + F5));
  assert(simultaneous.diagnostics.some(item => item.code === "W_MUSICXML_UNRESOLVED_RELATION"), "simultaneous warns");
  assert(!simultaneous.script.includes("@gliss("), "simultaneous relation omitted");
  compileValid(simultaneous.script);

  const crossVoice = compileMusicXml(bareMeasure(voiced(C4) + voiced(D4, 1, notations(stop)) + backup(2)
    + voiced(pitch("B"), 1, notations(start), 2) + voiced(F4, 1, "", 2)));
  assert(playedNotes(crossVoice.playback).some(n => n.midi === 70), "第二声部的 B4 应逐半音滑至第一声部的 D4");
});

test("MusicXML multiple-rest grouping, fallbacks, repeats and diagnostics", () => {
  const xml = restScore(4, 4, '<print new-system="yes"/>', 3).replace('<measure number="1">',
    '<measure number="1"><direction><direction-type><dynamics><p/></dynamics></direction-type><sound tempo="80"/></direction>');
  const result = compileMusicXml(xml);
  expectTokens(result.script, "@rest(4)", "$p");
  assert(result.playback.performanceDuration.equals(12) && Math.abs(result.playback.durationSeconds - 9) < 1e-6, "silent time retains tempo");

  const plainXml = restScore(2, 2, "", 3).replace("<measure-style><multiple-rest>2</multiple-rest></measure-style>", "");
  assert(!compileMusicXml(plainXml).script.includes("@rest("), "ordinary rests without multiple-rest stay 0");

  for (const count of [0, -1, 1.5]) throws(() => importMusicXml(restScore(1, count)), RangeError);
  for (const broken of [
    restScore(3, 3, '<direction><sound tempo="80"/></direction>'),
    restScore(2, 32),
  ]) {
    const imported = importMusicXml(broken);
    assert(!imported.script.includes("@rest(") && imported.diagnostics.some(d => d.location.element === "multiple-rest"), broken);
  }

  const twoVoice = restScore(2).replace("</measure>", backup(4) + voiced(C4, 4, "", 2) + "</measure>");
  assert(!importMusicXml(twoVoice).script.includes("@rest("), "active second voice prevents global @rest");

  const silentVoice = backup(4) + voiced('<rest measure="yes"/>', 4, "", 2);
  const syncVoices = compileMusicXml(restScore(2).replaceAll("</measure>", silentVoice + "</measure>"));
  assert(syncVoices.script.match(/@rest\(2\)/g)?.length === 2 && syncVoices.lowering.duration.equals(8), syncVoices.script);
});

const drum = '<midi-instrument id="D"><midi-channel>10</midi-channel></midi-instrument>';
const unpitched = (step: string, octave: number) =>
  `<unpitched><display-step>${step}</display-step><display-octave>${octave}</display-octave></unpitched>`;

test("MusicXML diagnoses omitted percussion with original XML location", () => {
  const result = importMusicXml(`<score-partwise><part-list><score-part id="P2">${drum}</score-part></part-list>
    <part id="P2"><measure number="pickup"><attributes><divisions>1</divisions></attributes>
      ${voiced(unpitched("C", 2), 1, "<staff>2</staff>", 3)}
    </measure></part></score-partwise>`);
  deepStrictEqual(result.diagnostics.map(({ code, severity, location }) => ({ code, severity, location })), [{
    code: "W_MUSICXML_PERCUSSION_SKIPPED",
    severity: "warning",
    location: { element: "note", partId: "P2", measureIndex: 1, measureNumber: "pickup", staff: "2", voice: "3" },
  }]);
  assert(!result.script.includes("C2"), "percussion must remain omitted");
});

test("MusicXML unequal-duration and cross-staff chords preserve every onset", () => {
  for (const [duration, staff] of [[1, 1], [2, 2], [1, 2]]) {
    const chord = voiced(C4, 2, "<staff>1</staff>") + voiced("<chord/>" + E4, duration, `<staff>${staff}</staff>`);
    const source = musicXmlToJpFun(singlePart("Chord", bar(1, "<divisions>1</divisions><staves>2</staves>", chord)));
    const notes = playedNotes(compilePlayback(compileValid(source).lowering));
    deepStrictEqual(notes.length, 2, source);
    assert(notes.every(note => note.start.equals(0)), "cross-staff chord members must share the leading onset");
    assert(notes.find(note => note.midi === 60)?.duration.equals(2), "leading duration must be retained");
    assert(notes.find(note => note.midi === 64)?.duration.equals(duration), "member duration must be retained");
  }
});

test("MusicXML diagnoses only discarded children of supported musical containers", () => {
  const xml = SCORE.replace("<note><pitch>", `
    <harmony><root><root-step>C</root-step></root><kind>major</kind></harmony>
    <direction><direction-type><dynamics><p/><sfz/><f/></dynamics><pedal type="start"/></direction-type></direction>
    <note><notations><fermata/><articulations><accent/><staccato/></articulations>
      <ornaments><trill-mark/><tremolo>3</tremolo></ornaments><slur type="start"/>
    </notations><pitch>`);
  const result = importMusicXml(xml);
  deepStrictEqual(result.diagnostics.map(item => item.location.element).sort(),
    ["f", "harmony", "pedal", "sfz", "slur", "tremolo"]);
  assert(result.diagnostics.every(item => item.code === "W_MUSICXML_UNSUPPORTED_ELEMENT"),
    "only discarded semantics should be diagnosed");
  expectTokens(result.script, "$fermata", "$accent", "$tr", "$p", "$staccato");
});

test("MusicXML imports basic articulations, turns, and diagnoses unsupported or approximated marks", () => {
  for (const [container, tag, name] of [
    ["articulations", "staccato", "staccato"],
    ["articulations", "tenuto", "tenuto"],
    ["articulations", "strong-accent", "marcato"],
    ["articulations", "staccatissimo", "staccato"],
    ["articulations", "accent", "accent"],
    ["ornaments", "trill-mark", "tr"],
    ["ornaments", "turn", "turn"],
    ["ornaments", "inverted-turn", "iturn"],
  ] as const) {
    const result = compileMusicXml(slideScore([`<${container}><${tag} placement="below"/></${container}>`]));
    assert(result.script.includes(`_ $${name}`), result.script);
  }
  assert(compileMusicXml(slideScore(['<fermata type="inverted"/>'])).script.includes("_ $fermata"), "inverted fermata goes below");
  const approx = importMusicXml(slideScore(['<ornaments><turn slash="yes"/></ornaments>']));
  deepStrictEqual(approx.diagnostics.map(item => item.code), ["W_MUSICXML_APPROXIMATED"]);

  const breath = importMusicXml(slideScore(["<articulations><breath-mark>comma</breath-mark></articulations>"]));
  deepStrictEqual(warningLocations(breath),
    [["W_MUSICXML_UNSUPPORTED_ELEMENT", "breath-mark"]]);
});

const bareMeasure = (body: string) => `<score-partwise><part id="P1">${bar(1, "", body)}</part></score-partwise>`;
const metronome = (bpm: number, unit = "quarter") =>
  `<metronome><beat-unit>${unit}</beat-unit><per-minute>${bpm}</per-minute></metronome>`;
const soft = "<dynamics><p/></dynamics>";
const direction = (marks: string, extra = "") => `<direction><direction-type>${marks}</direction-type>${extra}</direction>`;
const crescendo = '<wedge type="crescendo"/>';
const wedgeStop = direction('<wedge type="stop"/>');

test("MusicXML diagnoses unattached controls, unresolved relations, and overwritten tempos", () => {
  const terminal = importMusicXml(bareMeasure(note(C4) + direction(soft + metronome(88))));
  deepStrictEqual(terminal.diagnostics.map(item => item.location.element).sort(), ["dynamics", "metronome"]);

  const staff = "<staff>2</staff>";
  const missingVoice = importMusicXml(bareMeasure(
    direction(soft + crescendo, staff) + note(C4) + direction('<wedge type="stop"/>', staff)));
  deepStrictEqual(warningLocations(missingVoice), [
    ["W_MUSICXML_UNATTACHED_CONTENT", "dynamics"],
    ["W_MUSICXML_UNRESOLVED_RELATION", "wedge"],
  ]);

  const tempo = direction(metronome(120), '<sound tempo="90"/>');
  const conflictTempo = importMusicXml(SCORE.replace("<note><pitch>", tempo + "<note><pitch>"));
  assert(conflictTempo.script.includes("H.tempo: 90"), "sound tempo must retain precedence");
  deepStrictEqual(conflictTempo.diagnostics.map(item => item.location.element), ["metronome"]);

  const displayPitch = importMusicXml(SCORE.replace(pitch("G"), unpitched("G", 4)));
  deepStrictEqual(warningLocations(displayPitch), [["W_MUSICXML_APPROXIMATED", "unpitched"]]);
});

test("MusicXML percussion warnings do not cascade or alter chord and grace timing", () => {
  const drums = '<instrument id="D"/>', melody = '<instrument id="M"/>';
  const notes = note(drums + C4, 1, notations('<articulations><staccato/></articulations><glissando type="start"/>'))
    + note("<chord/>" + melody + E4) + note("<chord/>" + drums + pitch("G"))
    + `<note><grace/>${drums}${unpitched("C", 2)}</note>` + note(melody + D4);
  const result = importMusicXml(`<score-partwise><part-list><score-part id="P1">${drum}
    <midi-instrument id="M"><midi-channel>1</midi-channel></midi-instrument>
    </score-part></part-list><part id="P1">${bar(1, "", notes)}</part></score-partwise>`);
  deepStrictEqual(result.diagnostics.map(item => item.code), new Array(3).fill("W_MUSICXML_PERCUSSION_SKIPPED"));
  deepStrictEqual(playedNotes(result.script).map(note => [note.midi, note.start.toString()]), [[64, "0"], [62, "1"]]);
  throws(() => importMusicXml(`<score-partwise><part-list><score-part id="P1">
    <midi-instrument><midi-channel>10</midi-channel></midi-instrument></score-part></part-list>
    <part id="P1"><measure>${note("<unpitched/>")}</measure></part></score-partwise>`), RangeError);
});

test("MusicXML diagnoses after-grace fallback without changing its converted host", () => {
  const xml = bareMeasure(`<note><grace steal-time-previous="10"/>${D4}</note>${note(C4)}`);
  const result = importMusicXml(xml);
  deepStrictEqual(warningLocations(result), [["W_MUSICXML_APPROXIMATED", "grace"]]);
  assert(result.script === musicXmlToJpFun(xml.replace(' steal-time-previous="10"', "")),
    "the existing before-grace fallback must be retained");
});

const soundChange = '<sound><midi-instrument id="I1"><midi-program>42</midi-program></midi-instrument></sound>';
function instrumentScore(body: string, channel = "") {
  const instrument = `<midi-instrument id="I1">${channel}<midi-program>41</midi-program></midi-instrument>`;
  return musicXmlToJpFun(singlePart("Instrument", bar(1, "<divisions>1</divisions>", body), instrument));
}

test("MusicXML sound instrument changes honor direction offsets", () => {
  for (const change of [soundChange, `<direction><offset>0</offset>${soundChange}</direction>`]) {
    const source = instrumentScore(note(C4) + change + note(D4), "<midi-channel>1</midi-channel>");
    const programs = playbackOf(source).events.filter(event => event.kind === "program-change");
    deepStrictEqual(programs.map(event => [String(event.at), event.program]), [["0", 40], ["1", 41]], source);
  }
});

test("MusicXML future program changes do not leak through backup", () => {
  const source = instrumentScore(`<direction><offset>2</offset>${soundChange}</direction>`
    + voiced(C4) + voiced(D4) + voiced(E4) + backup(3) + voiced(F4, 3, "", 2));
  deepStrictEqual(assertProgramsAt(source, 2, 40, 41), 4, source);
});

test("MusicXML 在 backup 后补写的同刻声道和音色对两个声部都生效", () => {
  const change = '<sound><midi-instrument id="I1"><midi-channel>1</midi-channel><midi-program>42</midi-program></midi-instrument></sound>';
  const first = voiced(C4) + backup();
  for (const head of [change + first, first + change]) {
    const script = instrumentScore(head + voiced(E4, 1, "", 2), "<midi-channel>10</midi-channel>");
    deepStrictEqual(playedNotes(script).map(n => [n.midi, String(n.start)]), [[60, "0"], [64, "0"]], script);
    deepStrictEqual(assertProgramsAt(script, 0, 40, 41), 2, script);
  }
});

const instrumentI = '<instrument id="I"/>', instrumentJ = '<instrument id="J"/>';
const duo = (body: string, beats: number, divisions = 1) => singlePart("Duo", bar(1, meter(beats, divisions), body),
  '<midi-instrument id="I"><midi-program>41</midi-program></midi-instrument>'
  + '<midi-instrument id="J"><midi-program>43</midi-program></midi-instrument>');
const duoChord = (duration = 1, extra = "") => note(C4, duration, instrumentI + extra)
  + note("<chord/>" + E4, duration, instrumentJ + extra);

test("MusicXML 异音色和弦按音色拆轨，连音组补齐空缺成员", () => {
  for (const ratio of ["", tripletTime]) {
    const body = duoChord(1, ratio) + note(D4, 1, ratio) + note(F4, 1, ratio);
    const { playback } = compileMusicXml(duo(body, ratio ? 1 : 3, ratio ? 3 : 1));
    const programs = new Map(playback.events.filter(e => e.kind === "program-change").map(e => [e.track, e.program]));
    deepStrictEqual(playedNotes(playback).map(n => [n.midi, programs.get(n.track)]), [[60, 40], [64, 42], [62, 40], [65, 40]]);
    assert(playback.performanceDuration.equals(ratio ? 1 : 3));
  }
  const arp = compileMusicXml(duo(duoChord(1, notations("<arpeggiate/>")), 1));
  expectTokens(arp.script, "@arp({C4 ^ 0})", "@arp({0 ^ E4})");
  deepStrictEqual(playedNotes(arp.playback).map(n => String(n.start)), ["0", "1/8"]);
});

test("MusicXML 跨乐器琶音保留上下行的空槽和各自的连音", () => {
  for (const arrow of ["up", "down"]) {
    const arp = duoChord(1, tieStart + notations(`<arpeggiate direction="${arrow}"/>`));
    const { playback } = compileMusicXml(duo(arp + duoChord(1, tieStop), 2));
    const [a, b] = arrow === "up" ? [60, 64] : [64, 60];
    deepStrictEqual(playedNotes(playback).map(n => [n.midi, String(n.start), String(n.end)]), [[a, "0", "2"], [b, "1/8", "2"]]);
  }
});

test("MusicXML 拆轨后同音连音按乐器延续，交换主副音、独奏或换音色也只起奏一次", () => {
  const pair = (i: string, j: string, tie: string) => note(C4, 1, tie + i) + note("<chord/>" + C4, 1, tie + j);
  const unison = pair(instrumentI, instrumentJ, tieStart) + pair(instrumentJ, instrumentI, tieStop);
  deepStrictEqual(playedNotes(compileMusicXml(duo(unison, 2)).playback).map(n => n.duration.toNumber()), [2, 2]);
  const solo = note(C4, 1, instrumentI) + note("<chord/>" + E4, 1, tieStart + instrumentJ) + note(E4, 1, tieStop + instrumentJ);
  deepStrictEqual(playedNotes(compileMusicXml(duo(solo, 2)).playback).map(n => [n.midi, n.duration.toNumber()]), [[60, 1], [64, 2]]);

  const change = '<sound><midi-instrument id="I"><midi-program>43</midi-program></midi-instrument></sound>';
  const held = duoChord() + note(D4, 1, tieStart + instrumentI) + change + note(D4, 1, tieStop + instrumentI);
  const notes = playedNotes(compileMusicXml(duo(held, 3)).playback);
  deepStrictEqual(notes.filter(n => n.midi === 62).map(n => String(n.duration)), ["2"]);
});

test("MusicXML 拆轨后同一和弦中同号滑音先停后起，沿用 XML 成员顺序", () => {
  const start = notations('<slide type="start" number="1"/>'), stop = notations('<slide type="stop" number="1"/>');
  const body = note(C4, 1, instrumentI) + note("<chord/>" + D4, 1, instrumentJ + start)
    + note(F4, 1, instrumentJ + stop) + note("<chord/>" + pitch("G"), 1, instrumentI + start)
    + note(pitch("B"), 1, instrumentI + stop);
  const { script, playback } = compileMusicXml(duo(body, 3));
  deepStrictEqual(script.match(/@gliss\(/g)?.length, 2);
  const pitches = playedNotes(playback).map(n => n.midi);
  assert(pitches.includes(63) && pitches.includes(70), script);
});

test("MusicXML 拆轨共享渐强端点、奏法和倚音借时", () => {
  const ramp = importMusicXml(duo(direction(crescendo) + note(D4) + duoChord() + note(F4) + wedgeStop, 3));
  deepStrictEqual(warningLocations(ramp), [["W_MUSICXML_APPROXIMATED", "wedge"]]);
  deepStrictEqual(playedNotes(ramp.script).map(n => n.velocity), [80, 92, 92, 104]);

  const marks = notations("<articulations><staccato/><accent/></articulations>");
  const head = `<note><grace/>${D4}${instrumentJ}</note>` + duoChord(1, marks);
  const { playback } = compileMusicXml(duo(head, 1));
  const notes = playedNotes(playback);
  assert(notes[0].track === notes.find(n => n.midi === 64)?.track);
  assert(notes.length === 3 && notes.slice(1).every(n => n.velocity === 100 && n.start.equals(1, 8)
    && n.duration.equals(7, 16)));

  const after = `<note><grace steal-time-previous="25"/>${D4}${instrumentJ}</note>`;
  const tail = compileMusicXml(duo(note(C4, 2, instrumentI) + after + note(F4), 3));
  deepStrictEqual(playedNotes(tail.playback).map(n => String(n.end)), ["7/8", "2", "3"]);

  const pizz = direction("<words>pizz.</words>", "<offset>1</offset>");
  const solo = compileMusicXml(duo(duoChord() + pizz + note(D4, 2, instrumentJ), 3));
  expectTokens(solo.script, '{D4 ^ "pizz."}');
});

test("MusicXML imports repeated dynamics with placement, persistence and velocity clamping", () => {
  for (const [name, velocity] of [["pppppp", 1], ["p", 49], ["f", 96], ["ffffffff", 127]] as const) {
    const mark = `<direction placement="below"><direction-type><dynamics><${name}/></dynamics></direction-type></direction>`;
    const result = compileMusicXml(slideScore(["", "", ""], mark));
    assert(result.script.includes(`_ $${name}`), result.script);
    deepStrictEqual(playedNotes(result.playback).map(note => [note.start.toString(), note.velocity]),
      [["0", 80], ["1", velocity], ["2", velocity]]);
  }
  const result = importMusicXml(slideScore(["", ""], direction("<dynamics><fp/><ppppf/><ffff/><pppp/></dynamics>")));
  deepStrictEqual(warningLocations(result), ["fp", "ppppf", "pppp"].map(name => ["W_MUSICXML_UNSUPPORTED_ELEMENT", name]));
  deepStrictEqual(playedNotes(compilePlayback(compileValid(result.script).lowering)).map(note => note.velocity), [80, 127]);
});

function notesAtDynamic(source: string, denominator: number) {
  const { lowering } = compileScore(source);
  const dynamic = [...lowering.astToTemporal.values()].flat().find(node =>
    node.ast instanceof ASTFunctionNode && node.ast.callName === "symbol");
  assert(dynamic?.t.equals(1, denominator), source);
  return playedNotes(compilePlayback(lowering));
}

test("MusicXML dynamics preserve offsets inside sustained notes and rests", () => {
  const change = `<direction placement="below"><direction-type>${soft}</direction-type><offset>1</offset></direction>`;
  for (const first of [C4, "<rest/>"]) {
    const body = change + note(first, 4) + note(D4, 2);
    const source = musicXmlToJpFun(singlePart("Offset", bar(1, "<divisions>2</divisions>", body)));
    const notes = notesAtDynamic(source, 2);
    const leading = notes.find(note => note.midi === 60);
    if (first === C4) assert(leading?.velocity === 80 && leading.start.equals(0) && leading.duration.equals(2), source);
    else assert(!leading, source);
    assert(notes.find(note => note.midi === 62)?.velocity === 49, "the next onset must inherit the dynamic");
    assert(source.includes("_ $p"), "below placement must be retained");
  }
});

const tripletTime = "<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>";

test("MusicXML dynamics inside tuplets stay local to the selected voice", () => {
  const tuplet = ["G", "A", "B"].map(step => voiced(pitch(step), 2, tripletTime, 2)).join("");
  const change = direction(soft, "<offset>1</offset><voice>2</voice>");
  const body = voiced(C4, 12) + backup(12) + change + tuplet + voiced(pitch("C", 5), 6, "", 2);
  const source = musicXmlToJpFun(singlePart("Voices", bar(1, "<divisions>6</divisions>", body)));
  const notes = notesAtDynamic(source, 6);
  assert(notes.find(note => note.midi === 60)?.velocity === 80, "the other voice must retain its own dynamic");
  assert(notes.find(note => note.midi === 67)?.velocity === 80, "the first tuplet onset precedes the change");
  for (const [index, midi] of [67, 69, 71].entries()) {
    const note = notes.find(note => note.midi === midi);
    assert(note && note.start.equals(index, 3) && note.duration.equals(1, 3), "control slicing must preserve tuplet timing");
    if (index > 0) assert(note.velocity === 49, "later tuplet onsets must inherit the dynamic");
  }
  assert(notes.find(note => note.midi === 72)?.velocity === 49, "the dynamic must survive the end of the tuplet");
});

test("MusicXML 的 part、staff、voice、chord、rest 和 backup 转成可播放 jpFun", () => {
  const { script, playback } = compileMusicXml(SCORE);
  expectTokens(script, "H.title: Example", "H.signature: 1=G4 3/4", "H.tempo: 120", 'N("Piano"):', 'N("Flute"):');
  assert(!/@(head|note|div|voices?)\(/.test(script), script);
  const intro = script.slice(script.indexOf("\n\n") + 2, script.indexOf("N("));
  assert(!/@(1|tempo|meter)\(/.test(intro), script);
  deepStrictEqual(playedNotes(playback).map(note => `${note.midi}@${note.start}+${note.duration}`).sort(),
    ["55@0+3", "67@0+1", "71@0+1", "74@0+3"]);
});

test("MusicXML 保留复合拍号的书面分母", () => {
  const source = musicXmlToJpFun(partwise(bar(1, meter(6, 2, 8), voiced("<rest/>", 6))));
  assert(source.includes("H.signature: 1=C4 6/8"), `6/8 不得约分成 3/4：${source}`);
});

const staffTag = (staff?: number) => staff ? `<staff>${staff}</staff>` : "";
const staffNote = (step: string, staff?: number, duration = 1) => note(pitch(step), duration, staffTag(staff));
const rest = (staff?: number) => note("<rest/>", 1, staffTag(staff));
const scale = (fifths: number, pitches: string[], transpose = "", number = 1) =>
  bar(number, key(fifths) + transpose, pitches.map(step => staffNote(step)).join(""));
const duet = (first: string, second: string, instrument = "") =>
  `<score-partwise>${scoreParts(["P1", "P1", first, instrument], ["P2", "P2", second])}</score-partwise>`;
const bbClarinet = "<transpose><chromatic>-2</chromatic></transpose>";
const aClarinet = "<transpose><diatonic>-2</diatonic><chromatic>-3</chromatic></transpose>";

test("MusicXML 移调乐器的音符与调号一起换算为实音", () => {
  const sax = "<transpose><diatonic>-5</diatonic><chromatic>-9</chromatic><octave-change>-1</octave-change></transpose>";
  for (const [name, xml, pitchMode, expected, midi] of [
    ["降 B 单簧管中途转调", partwise(scale(2, ["D", "E", "F#", "G"], bbClarinet) + scale(0, ["C"], "", 2)),
      "relative", ["1=C4", "1 2 3 4", "@1(Bb4)"], [60, 62, 64, 65, 58]],
    ["换 A 单簧管但不重写调号", partwise(scale(2, ["D"], bbClarinet) + bar(2, aClarinet, staffNote("D"))),
      "relative", ["1=C4", "@1(B4)"], [60, 59]],
    ["低音域萨克斯的八度移调不改变调号", partwise(scale(0, ["C"], sax)), "absolute", ["1=Eb4", "Eb2"], [39]],
  ] as const) {
    const { script, playback } = compileMusicXml(xml, { pitchMode });
    assert(expected.every(text => script.includes(text)), `${name}\n${script}`);
    deepStrictEqual(playedNotes(playback).map(item => item.midi), midi, name);
  }
});

test("MusicXML 按谱表合成全谱实音调号", () => {
  const twoBarsOfD = scale(2, ["D"]) + scale(2, ["D"], "", 2);
  const drums = bar(1, key(0) + "<clef><sign>percussion</sign></clef>",
    note(unpitched("C", 5)));
  const visibleThenHidden = scale(0, ["C"]) + bar(2, key(2, ' print-object="no"'), staffNote("D"));
  const concertG = scale(3, ["A"], bbClarinet);
  const hiddenUpperVisibleLower = `<staves>2</staves>${key(0, ' number="1" print-object="no"')}${key(2, ' number="2"')}`;
  const visibleBothStaves = `<staves>2</staves>${key(0, ' number="1"')}${key(2, ' number="2"')}`;
  const laterLowerStaff = (staves: string) =>
    bar(1, staves + key(0), rest(1)) + bar(2, "<staves>2</staves>", staffNote("C", 2));
  const staffDrop = `<divisions>1</divisions><staves>2</staves>${key(1, ' number="1" print-object="no"')}${key(2, ' number="2"')}`;
  // [名称, XML, 首调, 后续换调, 冲突警告的 [声部, 小节, 谱表]]
  const cases: [string, string, string, string[], (string | number | undefined)[][]][] = [
    ["打击乐声部在前", duet(drums, twoBarsOfD), "D4", [], []],
    ["隐藏调号声部在前", duet(bar(1, key(0, ' print-object="no"'), staffNote("C")), twoBarsOfD), "D4", [], []],
    ["通道 10 鼓轨在前", duet(scale(0, ["C"]), twoBarsOfD,
      `<midi-instrument id="P1-I1"><midi-channel>10</midi-channel></midi-instrument>`), "D4", [], []],
    ["钢琴与单簧管实音一致", duet(scale(0, ["C"]), scale(2, ["D"], bbClarinet)), "C4", [], []],
    ["单簧管与钢琴实音一致", duet(scale(2, ["D"], bbClarinet), scale(0, ["C"])), "C4", [], []],
    ["冲突时保留控制声部", duet(scale(0, ["C"]), concertG + scale(1, ["G"], "", 2)), "C4", [], [["P2", 1, undefined], ["P2", 2, undefined]]],
    ["控制声部为单簧管", duet(concertG, scale(0, ["C"]) + scale(1, ["G"], "", 2)), "G4", [], [["P2", 1, undefined]]],
    ["独奏调号改为隐藏", partwise(visibleThenHidden), "C4", ["D4"], []],
    ["隐藏后让给其他声部", duet(visibleThenHidden, scale(1, ["G"]) + scale(1, ["G"], "", 2)), "C4", ["G4"], [["P2", 1, undefined]]],
    ["控制声部转调后首次冲突", duet(scale(0, ["C"]) + scale(2, ["D"], "", 2) + scale(2, ["D"], "", 3),
      scale(0, ["C"]) + bar(2, "", rest()) + bar(3, "", rest())), "C4", ["D4"], [["P2", 2, undefined]]],
    ["显式等音换调号", partwise(scale(6, ["F#"]) + scale(-6, ["G"], "", 2)), "F#4", ["Gb4"], []],
    ["只有下谱表转调", partwise(bar(1, `<staves>2</staves>${key(0)}`, staffNote("C", 1) + backup() + staffNote("C", 2))
      + bar(2, key(2, ' number="2"'), staffNote("C", 1) + backup() + staffNote("D", 2))), "C4", [], [["P1", 2, "2"]]],
    ["全休止上谱表", partwise(bar(1, visibleBothStaves, rest(1) + backup() + staffNote("D", 2))), "D4", [], []],
    ["只有无宿主倚音的上谱表", partwise(bar(1, visibleBothStaves, rest(1)
      + `<note><grace/><pitch><step>C</step><octave>5</octave></pitch><staff>1</staff></note>` + backup() + staffNote("D", 2))), "D4", [], []],
    ["只有下谱表移调", partwise(bar(1, `<staves>2</staves>${key(0)}<transpose number="2"><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose>`,
      staffNote("C", 1) + backup() + staffNote("D", 2))), "C4", [], [["P1", 1, "2"]]],
    ["移除可见调号的谱表", partwise(bar(1, hiddenUpperVisibleLower, staffNote("C", 1) + backup() + staffNote("D", 2))
      + bar(2, `<staves>1</staves>${key(1, ' print-object="no"')}`, staffNote("G", 1))), "D4", ["G4"], []],
    ["移除唯一有调号的谱表", partwise(bar(1, `<divisions>1</divisions><staves>2</staves>${key(2, ' number="2"')}`, staffNote("D", 2))
      + bar(2, "<staves>1</staves>", staffNote("C", 1))), "D4", ["C4"], []],
    ["首个 staves 省略", duet(laterLowerStaff(""), twoBarsOfD), "D4", ["C4"], [["P2", 2, undefined]]],
    ["首个 staves 为 1", duet(laterLowerStaff("<staves>1</staves>"), twoBarsOfD), "D4", ["C4"], [["P2", 2, undefined]]],
    ["首小节只有 forward", partwise(bar(1, `<divisions>1</divisions><staves>1</staves>${key(2)}`, "<forward><duration>4</duration></forward>")
      + bar(2, "<staves>2</staves>", staffNote("D", 2))), "D4", [], []],
    ["谱表数减为 0", duet(scale(0, ["C"]) + bar(2, "<staves>0</staves>", ""), twoBarsOfD), "C4", ["D4"], [["P2", 1, undefined]]],
    ["谱表数按时间生效", partwise(bar(1, staffDrop, staffNote("G", 1, 2) + "<attributes><staves>1</staves></attributes>" + staffNote("G", 1, 2)
      + backup(4) + staffNote("D", 2, 2))), "D4", ["G4"], []],
    ["谱表数不按 XML 顺序生效", partwise(bar(1, "<divisions>1</divisions>", "<forward><duration>2</duration></forward>"
      + "<attributes><staves>1</staves></attributes>" + backup(2) + `<attributes>${staffDrop}</attributes>`
      + staffNote("G", 1, 4) + backup(4) + staffNote("D", 2, 2))), "D4", ["G4"], []],
  ];
  for (const [name, xml, signature, changes, warnings] of cases) {
    const { script, diagnostics } = importMusicXml(xml);
    assert(script.includes(`H.signature: 1=${signature}`), `${name}\n${script}`);
    deepStrictEqual([...script.matchAll(/@1\(([^)]+)\)/g)].map(match => match[1]), changes, name);
    deepStrictEqual(diagnostics.filter(({ location }) => location.element === "key" || location.element === "transpose")
      .map(({ location }) => [location.partId, location.measureIndex, location.staff]), warnings, name);
  }
});

test("MusicXML 按 part-list 而非正文顺序决定声部顺序与调号优先级", () => {
  const partList = `<part-list>${["P1", "P2"].map(id =>
    `<score-part id="${id}"><part-name>${id}</part-name></score-part>`).join("")}</part-list>`;
  const timewisePart = (id: string, fifths: number, step: string) => `<part id="${id}"><attributes>${key(fifths)}</attributes>${staffNote(step)}</part>`;
  for (const xml of [
    `<score-partwise>${partList}<part id="P2">${scale(2, ["D"])}</part><part id="P1">${scale(0, ["C"])}</part></score-partwise>`,
    `<score-timewise>${partList}<measure number="1">${timewisePart("P2", 2, "D")}${timewisePart("P1", 0, "C")}</measure></score-timewise>`,
  ]) {
    const { script, diagnostics } = importMusicXml(xml);
    assert(script.includes("H.signature: 1=C4") && script.indexOf('N("P1")') < script.indexOf('N("P2")'), script);
    deepStrictEqual(diagnostics.map(({ location }) => [location.partId, location.element]), [["P2", "key"]]);
  }
});

test("MusicXML instrument 切换 program 且 channel 10 鼓点跳过", () => {
  const instrument = (id: string, name: string) =>
    `<score-instrument id="${id}"><instrument-name>${name}</instrument-name></score-instrument>`;
  const midi = (id: string, channel: number, program: number) =>
    `<midi-instrument id="${id}"><midi-channel>${channel}</midi-channel><midi-program>${program}</midi-program></midi-instrument>`;
  const lead = voiced('<instrument id="P1-I1"/>' + C4) + voiced('<instrument id="P1-I2"/>' + D4);
  const drums = ["C", "D"].map(step => voiced('<instrument id="P2-I1"/>' + unpitched(step, 2))).join("");
  const source = musicXmlToJpFun(fullScore(
    ["P1", "Lead", bar(1, meter(2), lead),
      instrument("P1-I1", "A") + instrument("P1-I2", "B") + midi("P1-I1", 1, 41) + midi("P1-I2", 1, 42)],
    ["P2", "Drums", bar(1, meter(2), drums), instrument("P2-I1", "Drums") + midi("P2-I1", 10, 1)],
  ));
  const plan = playbackOf(source);
  const programs = plan.events.filter(event => event.kind === "program-change");
  assert(!source.includes("Drums"), source);
  deepStrictEqual(playedNotes(plan).map(note => note.midi), [60, 62], source);
  deepStrictEqual(programs.map(event => [String(event.at), event.program]), [["0", 40], ["1", 41]], source);
});

const tempo80 = '<direction><sound tempo="80"/></direction>';
const delayedTempo = (offset: number) => `<direction><offset>${offset}</offset><sound tempo="80"/></direction>`;

test("首个 MusicXML lane 全休止时仍保留中途状态", () => {
  const rests = bar(1, "<divisions>1</divisions>" + key(0) + time(1), voiced("<rest/>"))
    + bar(2, key(1) + time(2), tempo80 + voiced("<rest/>", 2));
  const melody = bar(1, meter(1), voiced(C4)) + bar(2, "", voiced(D4, 2));
  const source = musicXmlToJpFun(fullScore(["P0", "Rest", rests], ["P1", "Melody", melody]));
  expectTokens(source, "@1(G4)", "@meter(2, 4)", "@tempo(80)");
  playbackOf(source);
});

test("MusicXML 状态变化在持续音内部的精确时刻生效", () => {
  const source = musicXmlToJpFun(partwise(bar(1, meter(4), delayedTempo(2) + voiced(C4, 4)) + bar(2, "", voiced(D4, 4))));
  const next = playedNotes(source).find(note => note.midi === 62);
  assert(/\{-+\s+\^\s+@tempo\(80\)\}/.test(source), `长音必须在变化点切出带状态的 dash：${source}`);
  assert(next?.bpm === 80, `变化后的音符必须使用新速度：${source}`);
});

test("MusicXML 在增时线中间切分时保留后倚音的借时位置", () => {
  const body = note(C4, 4) + `<note><grace steal-time-previous="25"/>${D4}</note>` + note(F4, 2);
  const { playback } = compileMusicXml(partwise(bar(1, meter(3, 2), delayedTempo(3) + body)));
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "7/8", "2"]);
  deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [1.5, 80]]);
});

test("MusicXML 半拍处的速度和力度保留前倚音借时与琶音间距", () => {
  const change = direction(soft, '<offset>6</offset><sound tempo="80"/>');
  const play = (first: string) => {
    const body = change + first + note(pitch("A"), 12);
    const { script, playback } = compileMusicXml(partwise(bar(1, meter(2, 12), body)));
    const notes = playedNotes(playback);
    deepStrictEqual(notes.find(n => n.midi === 69)?.velocity, 49, script);
    deepStrictEqual(playback.durationSeconds, 1.375, script);
    return notes;
  };
  const [grace] = play(`<note><grace/>${D4}</note>` + note(C4, 12));
  assert(grace.midi === 62 && grace.duration.equals(1, 8));
  const chord = note(C4, 12, notations("<arpeggiate/>"))
    + note("<chord/>" + E4, 12) + note("<chord/>" + pitch("G"), 12);
  deepStrictEqual(play(chord).map(n => String(n.start)), ["0", "1/8", "1/4", "1"]);
});

test("MusicXML 前倚音与琶音同在时，切分须容纳借时和所有成员的起奏间距", () => {
  const chord = `<note><grace/>${D4}</note>` + note(C4, 16, notations("<arpeggiate/>"))
    + note("<chord/>" + E4, 16) + note("<chord/>" + pitch("G"), 16);
  const score = (offset: number) => partwise(bar(1, meter(2, 8), delayedTempo(offset) + chord));
  const { playback } = compileMusicXml(score(6));
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "1/8", "1/4", "3/8"]);
  deepStrictEqual(playback.tempoMap.map(p => p.performance), [0, 0.75]);
  // 5/8 拍会拆成 1/2 + 1/8，首片不足以保留原琶音间距
  const short = importMusicXml(score(5));
  deepStrictEqual(warningLocations(short), [["W_MUSICXML_UNATTACHED_CONTENT", "sound"]]);
  deepStrictEqual(playedNotes(short.script).map(n => String(n.start)), ["0", "1/8", "1/4", "3/8"]);
});

test("MusicXML 五连音中两个带前倚音的成员在切分前后均保留借时", () => {
  const grace = `<note><grace/>${pitch("G")}</note>`;
  const ratio = "<time-modification><actual-notes>5</actual-notes><normal-notes>4</normal-notes></time-modification>";
  const body = grace + note(C4, 8, "<type>eighth</type>" + ratio + notations('<tuplet type="start"/>'))
    + grace + note(D4, 12, "<type>eighth</type><dot/>" + ratio + notations('<tuplet type="stop"/>'))
    + note(pitch("B"), 20);
  for (const tempo of ["", delayedTempo(16)]) {
    const { script, playback } = compileMusicXml(partwise(bar(1, meter(2, 20), tempo + body)));
    const notes = playedNotes(playback);
    deepStrictEqual(notes.map(n => String(n.start)), ["0", "1/8", "2/5", "21/40", "1"], script);
    deepStrictEqual(notes.filter(n => n.midi === 67).map(n => String(n.duration)), ["1/8", "1/8"], script);
    deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]),
      tempo ? [[0, 120], [0.8, 80]] : [[0, 120]], script);
  }
});

const afterGraceBeat = note(C4, 2) + `<note><grace steal-time-previous="25"/>${D4}</note>`;

test("MusicXML 半拍处的速度可由第二声部承载，保留第一声部后倚音的起点", () => {
  const body = delayedTempo(1) + afterGraceBeat + backup(2) + voiced(E4, 2, "", 2);
  const { playback } = compileMusicXml(partwise(bar(1, meter(1, 2), body)));
  assert(playedNotes(playback).find(n => n.midi === 62)?.start.equals(7, 8));
  deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [0.5, 80]]);
});

test("MusicXML 第二声部的 segno 可避开第一声部的后倚音", () => {
  const body = afterGraceBeat + note(E4, 2) + '<sound dalsegno="s"/>' + backup(4)
    + voiced(C4, 1, "", 2) + direction("<segno/>") + voiced(F4, 1, "", 2) + voiced(C4, 2, "", 2);
  const { playback } = compileMusicXml(partwise(bar(1, meter(2, 2), body)));
  assert(playback.performanceDuration.equals(7, 2));
  assert(playedNotes(playback).find(n => n.midi === 62)?.start.equals(7, 8));
});

test("MusicXML 力度复用调号在后倚音宿主半拍处切出的片段", () => {
  const body = afterGraceBeat + note(E4, 2) + backup(3) + `<attributes>${key(1)}</attributes>` + direction(soft);
  const { script } = compileMusicXml(partwise(bar(1, meter(2, 2), body)));
  expectTokens(script, "@1(G4)");
  deepStrictEqual(notesAtDynamic(script, 2).find(n => n.midi === 64)?.velocity, 49, script);
  const mixed = duoChord(2) + `<note><grace steal-time-previous="25"/>${D4}</note>`
    + note(F4, 2) + backup(3) + `<attributes>${key(1)}</attributes>` + direction(soft);
  const { playback } = compileMusicXml(duo(mixed, 2, 2));
  deepStrictEqual(playedNotes(playback).map(n => String(n.end)), ["3/8", "3/8", "1", "2"]);
});

const tripletNote = (body: string, marker = "", duration = 2, extra = "") =>
  voiced(body, duration, tripletTime + (marker ? notations(`<tuplet type="${marker}"/>`) : "") + extra);
const tripletLead = voiced(pitch("B", 3), 6);
const tripletEnd = tripletNote(D4) + tripletNote(E4, "stop");
const triplet = tripletNote(C4, "start") + tripletEnd;
const lyric = (word: string) => `<lyric><text>${word}</text></lyric>`;

test("MusicXML 调拍号可以落在另一声部的连音组，避免切开首声部的长音", () => {
  const body = voiced(F4, 3) + backup(3) + voiced(C4, 1, tripletTime, 2)
    + `<attributes>${key(1)}${time(2)}</attributes>`
    + voiced(D4, 1, tripletTime, 2) + voiced(E4, 1, tripletTime, 2);
  const { script, playback } = compileMusicXml(partwise(bar(1, meter(1, 3), body)));
  expectTokens(script, "@1(G4)", "@meter(2, 4)");
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "0", "1/3", "2/3"]);

  const arp = note(C4, 4, notations("<arpeggiate/>")) + note("<chord/>" + E4, 4) + note("<chord/>" + pitch("G"), 4);
  const split = compileMusicXml(duo(arp + duoChord(4) + backup(7) + `<attributes>${key(1)}</attributes>`, 2, 4));
  deepStrictEqual(playedNotes(split.playback).slice(0, 3).map(n => String(n.start)), ["0", "1/8", "1/4"]);
});

test("MusicXML 状态变化可附着到 tuplet 首成员", () => {
  const source = convertBar(4, tripletLead + tempo80 + triplet + voiced("<rest/>", 12), 6);
  assert(/@tuplet\(\{\{C4[/.]*\s+\^\s+@tempo\(80\)\}/.test(source),
    `状态必须附着到 tuplet 首成员，而不是包裹整个 tuplet：${source}`);
  playbackOf(source);
});

test("MusicXML 省略括线时按连音单位识别连续的长短音组", () => {
  const body = [C4, D4, E4, F4].map((p, i) => note(p, i % 2 ? 1 : 2, tripletTime)).join("");
  const { script, playback } = compileMusicXml(partwise(bar(1, meter(2, 3), body)));
  expectTokens(script, "@tuplet({C4 D4/}, 2)", "@tuplet({E4 F4/}, 2)");
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "2/3", "1", "5/3"]);
});

test("MusicXML tuplet 内后续成员消费状态且不切开整组", () => {
  const change = `<attributes>${key(1)}${time(3)}</attributes>${tempo80}`;
  const body = tripletLead + tripletNote(C4, "start") + change + tripletEnd + voiced("<rest/>", 6);
  const source = musicXmlToJpFun(partwise(bar(1, "<divisions>6</divisions>" + key(0) + time(3), body)));
  const tuplet = source.match(/@tuplet\(\{([\s\S]*?)\}, 2\)/)?.[1] ?? "";
  for (const token of ["@1(G4)", "@meter(3, 4)", "@tempo(80)"]) {
    assert(tuplet.includes(token), source);
    deepStrictEqual(source.split(token).length - 1, 1, source);
  }
});

test("MusicXML tuplet 成员内部的状态按 offset 精确切分", () => {
  const source = convertBar(3, tripletLead + delayedTempo(1) + triplet + voiced(F4, 12), 6);
  const tuplet = source.match(/@tuplet\(\{([\s\S]*?)\}, 4\)/)?.[1] ?? "";
  assert(/C4\/{2}\s+\{-\/{2}\s+\^\s+@tempo\(80\)\}/.test(tuplet),
    `成员内部状态必须切出带状态的 continuation：${source}`);
  const notes = playedNotes(source);
  const members = notes.filter(note => note.midi >= 60 && note.midi <= 64);
  deepStrictEqual(members.length, 3, source);
  assert(members.every((note, i) => note.start.equals(i + 3, 3) && note.duration.equals(1, 3)), source);
  deepStrictEqual(notes.find(note => note.midi === 65)?.bpm, 80, source);
});

test("MusicXML tuplet 休止被状态切分后按真实 token 数补歌词槽", () => {
  const body = voiced(pitch("B", 3), 6, lyric("before")) + delayedTempo(1) + tripletNote("<rest/>", "start")
    + tripletNote(D4, "", 2, lyric("after")) + tripletNote(E4, "stop") + voiced("<rest/>", 12);
  const source = convertBar(3, body, 6);
  assert(source.includes('L: "before @ @ after @ @ @"'), source);
  const texts = drawnTexts(source).map(c => c.text);
  assert(texts.includes("before") && texts.includes("after"), source);
});

test("MusicXML 缺失 tempo 的 sound 不会被当作零速度", () => {
  const source = convertBar(1, '<sound dynamics="80"/><sound tempo=""/>' + direction(metronome(90), "<sound/>") + voiced(C4));
  assert(source.includes("H.tempo: 90"), `缺失 tempo 的 sound 应忽略，direction 应回退 metronome：${source}`);

  const equation = "<metronome><beat-unit>quarter</beat-unit><beat-unit>half</beat-unit></metronome>";
  const result = importMusicXml(bareMeasure(direction(equation) + note(C4)));
  deepStrictEqual(warningLocations(result), [["W_MUSICXML_UNSUPPORTED_ELEMENT", "metronome"]]);
  deepStrictEqual(playedNotes(result.script)[0].bpm, 120);
});

test("MusicXML 跨行变速线只生成一条全谱曲线，终点节拍器决定 BPM 增量", () => {
  const start = `<direction><direction-type><words font-style="italic">rit.</words></direction-type>
    <direction-type><dashes type="start" number="2"/></direction-type><sound tempo="120"/></direction>`;
  const line = (type: string) => direction(`<dashes type="${type}" number="2"/>`);
  const measures = bar(1, meter(2), start + note(C4) + note(D4))
    + bar(2, "", direction("<words>rit.</words>") + line("continue") + note(E4)
      + line("stop") + direction(metronome(180, "eighth")) + note(F4));
  const { script, playback } = compileMusicXml(fullScore(["P1", "A", measures], ["P2", "B", measures]), { barsPerLine: 1 });
  assert(/@tempoCurve\(mx\d+, mx\d+, "rit\.", -30\)/.test(script), script);
  deepStrictEqual(script.match(/"rit\."/g), ['"rit."']);
  deepStrictEqual(playedNotes(playback).map(n => n.bpm), [120, 120, 110, 110, 100, 100, 90, 90]);
});

test("MusicXML 空 part 的同刻渐慢标记可由后续 part 承载", () => {
  const rit = direction("<words>rit.</words>");
  const empty = bar(1, meter(3), rit + "<forward><duration>3</duration></forward>");
  const melody = bar(1, meter(3), rit + note(C4) + note(D4) + note(E4));
  const { script, playback } = compileMusicXml(fullScore(["P1", "A", empty], ["P2", "B", melody]));
  deepStrictEqual(script.match(/"rit\."/g), ['"rit."']);
  deepStrictEqual(playedNotes(playback).map(n => n.bpm), [120, 110, 100]);
});

test("MusicXML 无法附着的定速和变速不改变渐慢的起速和终点", () => {
  const score = (before: string, during: string) => importMusicXml(partwise(bar(1, meter(4, 3),
    before + note(C4, 3) + direction("<words>rit.</words>") + note(D4, 3)
    + during + note(E4, 3) + direction(metronome(90)) + note(F4, 3))));
  const fixed = score('<direction><offset>1</offset><sound tempo="150"/></direction>', "");
  const curve = score("", direction('<words>accel.</words><dashes type="start"/>')
    + direction('<dashes type="stop"/>', "<offset>1</offset>"));
  deepStrictEqual(warningLocations(fixed), [["W_MUSICXML_UNATTACHED_CONTENT", "sound"]]);
  deepStrictEqual(warningLocations(curve), [["W_MUSICXML_UNRESOLVED_RELATION", "words"]]);
  for (const { script } of [fixed, curve]) {
    deepStrictEqual(playedNotes(script).map(n => n.bpm), [120, 120, 105, 90], script);
  }
});

test("MusicXML 非正目标回退到原文并重算前一段，明确的正目标优先于文字预设", () => {
  const rit = direction("<words>rit.</words>");
  const score = (target: number) => bareMeasure('<sound tempo="30"/>' + rit + note(C4)
    + rit + note(D4) + note(E4) + direction(metronome(target)) + note(F4));
  const slow = importMusicXml(score(15));
  deepStrictEqual(warningLocations(slow), [["W_MUSICXML_UNRESOLVED_RELATION", "words"]]);
  expectTokens(slow.script, '^ "rit."', '"rit.", -15)');
  deepStrictEqual(playedNotes(slow.script).map(n => n.bpm), [30, 25, 20, 15]);
  const { playback } = compileMusicXml(score(5));
  deepStrictEqual(playedNotes(playback).map(n => n.bpm), [30, 10, 7.5, 5]);

  const candidate = (word: string) => bar(1, meter(3), direction(`<words>${word}</words>`, '<sound tempo="30"/>')
    + note(C4) + note(D4) + note(E4));
  const mixed = importMusicXml(duet(candidate("molto rit."), candidate("accel.")));
  deepStrictEqual(warningLocations(mixed), [["W_MUSICXML_UNRESOLVED_RELATION", "words"]]);
  expectTokens(mixed.script, '^ "molto rit."', '"accel.")');
  deepStrictEqual(playedNotes(mixed.script).map(n => n.bpm), [30, 30, 40, 40, 50, 50]);
});

test("MusicXML 纯文字变速沿用预设，a tempo 恢复最近定速", () => {
  const body = direction("<words>ACCEL.</words>", '<sound tempo="90"/>') + note(C4) + note(D4)
    + direction("<words>poco  rit.</words>") + note(E4) + note(F4)
    + direction("<words>a tempo</words>") + note(C4);
  const { script, playback } = compileMusicXml(partwise(bar(1, meter(5), body)));
  expectTokens(script, '"ACCEL."', '"poco rit."', '"a tempo"', "@tempo(90)");
  deepStrictEqual(playedNotes(playback).map(n => n.bpm), [90, 100, 110, 105, 90]);
});

test("MusicXML 文字渐慢可跨休止延伸到延长号，缺少终点提示时止于下一小节", () => {
  const rest = note('<rest measure="yes"/>', 4);
  const lead = bar(1, meter(4), direction("<words>rit.</words>") + rest) + bar(2, "", rest);
  const withFermata = compileMusicXml(partwise(lead + bar(3, "", note(C4, 1, notations("<fermata/>")) + note(D4, 3))));
  deepStrictEqual(withFermata.playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [8, 50], [9, 100]]);
  const plain = compileMusicXml(partwise(lead + bar(3, "", note(C4, 4))));
  deepStrictEqual(plain.playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [4, 100]]);
});

test("MusicXML bracket 的正负 offset 在持续音内部定位，保留原音时值", () => {
  const offset = (value: number) => `<offset>${value}</offset>`;
  const body = direction("<words>渐快</words>", offset(1))
    + direction('<bracket type="start" line-end="none" line-type="solid"/>', offset(1))
    + note(C4, 4) + direction('<bracket type="stop" line-end="none"/>', offset(-1));
  const { script, playback } = compileMusicXml(partwise(bar(1, meter(4), body)));
  assert(/C4 -@mx\d+ - -@mx\d+/.test(script), script);
  deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [1, 120], [3, 140]]);
  deepStrictEqual(playedNotes(playback).map(n => String(n.duration)), ["4"]);
});

test("MusicXML 曲末变速可与反复房子共用补出的休止端点", () => {
  const body = '<barline location="left"><ending type="start" number="1"/></barline>'
    + direction('<words>rit.</words><dashes type="start"/>') + "<forward><duration>4</duration></forward>"
    + direction('<dashes type="stop"/>', '<sound tempo="80"/>')
    + '<barline location="right"><ending type="stop" number="1"/><repeat direction="backward"/></barline>';
  const { script, playback } = compileMusicXml(partwise(bar(1, meter(4), body)));
  expectTokens(script, "@volta(", "@tempoCurve(");
  deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]), [[0, 120], [3, 80]]);
});

test("MusicXML 变速切分三连音后仍按实际最短音符定比例，恢复原速可落在第二声部", () => {
  for (const [divisions, duration, from, to] of [[12, 8, 2, 11], [24, 16, 3, 9]]) {
    const split = direction('<words>rall.</words><dashes type="start"/>', `<offset>${from}</offset>`)
      + direction('<dashes type="stop"/>', `<offset>${to}</offset>`)
      + tripletNote(C4, "start", duration) + tripletNote(D4, "", duration)
      + tripletNote(E4, "stop", duration) + note(F4, divisions);
    const { playback } = compileMusicXml(partwise(bar(1, meter(3, divisions), split)));
    deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "2/3", "4/3", "2"]);
    deepStrictEqual(playback.tempoMap.map(p => [p.performance, p.bpm]),
      [[0, 120], [from / divisions, 120], [to / divisions, 100]]);
  }

  const second = (body: string) => voiced(body, 2, tripletTime, 2);
  const mark = (text: string) => direction(`<words>${text}</words>`, "<voice>2</voice>");
  const parallel = voiced(C4, 6) + backup(6) + mark("rit.") + second(D4) + second(E4) + mark("a tempo") + second(F4);
  const voices = compileMusicXml(partwise(bar(1, meter(1, 6), parallel)));
  deepStrictEqual(playedNotes(voices.playback).map(n => n.bpm), [120, 120, 110, 120]);
});

test("MusicXML 切分第二个连音成员时保留首个琶音的起奏间距", () => {
  const chord = tripletNote(C4, "start", 16, notations("<arpeggiate/>"))
    + [E4, pitch("G"), pitch("B")].map(p => voiced("<chord/>" + p, 16)).join("");
  const curve = direction('<words>rit.</words><dashes type="start"/>', "<offset>3</offset>")
    + direction('<dashes type="stop"/>', "<offset>9</offset>");
  const tail = tripletNote(D4, "", 16) + tripletNote(E4, "stop", 16) + note(F4, 24);
  const { playback } = compileMusicXml(partwise(bar(1, meter(3, 24), chord + curve + tail)));
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "1/9", "2/9", "1/3", "2/3", "4/3", "2"]);
});

test("MusicXML 无法形成变速区间时保留文字，普通延长线与排练标记不触发变速", () => {
  const one = importMusicXml(bareMeasure(direction("<words>rit.</words>") + note(C4)));
  const fraction = importMusicXml(partwise(bar(1, meter(4, 3),
    direction("<words>rit.</words>", "<offset>1</offset>") + note(C4, 12))));
  for (const result of [one, fraction]) {
    deepStrictEqual(warningLocations(result), [["W_MUSICXML_UNRESOLVED_RELATION", "words"]]);
    expectTokens(result.script, '^ "rit."');
    assert(!result.script.includes("@tempoCurve("), result.script);
  }
  const plain = importMusicXml(bareMeasure(direction('<rehearsal>rit.</rehearsal><words>cresc.</words><dashes type="start"/>')
    + note(C4) + note(D4) + direction('<dashes type="stop"/>')));
  expectTokens(plain.script, '@box("rit.")', '^ "cresc."');
  deepStrictEqual(plain.diagnostics.map(item => item.location.element), ["dashes", "dashes"]);
  assert(!plain.script.includes("@tempoCurve("), plain.script);
});

test("MusicXML 后续和弦成员的 modifier 合并到和弦", () => {
  const accent = '<articulations><accent placement="below"/></articulations>';
  const trill = '<ornaments><trill-mark placement="above"/></ornaments>';
  const source = convertBar(1, voiced(C4, 1, notations(accent)) + voiced("<chord/>" + E4, 1, notations(accent + trill)));
  expectTokens(source, "_ $accent", "^ $tr");
  deepStrictEqual(source.match(/\$accent/g)?.length, 1, source);
});

test("MusicXML arpeggiate 转成上下行 arp", () => {
  const chord = (mark: string) => [pitch("G"), "<chord/>" + pitch("B"), "<chord/>" + pitch("D", 5)]
    .map(body => voiced(body, 2, notations(mark))).join("");
  const source = convertBar(4, chord('<arpeggiate number="1"/>') + chord('<arpeggiate direction="down" number="1"/>'));
  expectTokens(source, "@arp({G4 ^ B4 ^ D5})", "@arp({G4 ^ B4 ^ D5}, direction=down)");
  deepStrictEqual(playedNotes(source).map(note => note.midi), [67, 71, 74, 74, 71, 67], source);

  const upThen = (second: string) => musicXmlToJpFun(partwise(bar(1, "<divisions>1</divisions>",
    voiced(C4, 1, notations('<arpeggiate direction="up"/>'))
    + voiced("<chord/>" + E4, 1, notations(`<arpeggiate${second}/>`)))));
  const explicitUp = upThen("");
  assert(explicitUp.includes("@arp({C4 ^ E4}, direction=up)"),
    `显式 up 必须保留向上箭头，未指定方向的和弦成员不得制造冲突：${explicitUp}`);
  throws(() => upThen(' direction="down"'), /Conflicting MusicXML arpeggiate directions/);
});

test("最上方 MusicXML lane 提前结束后仍在休止时间线上保留状态", () => {
  const short = bar(1, meter(1), voiced(pitch("C", 5))) + bar(2, "", tempo80 + "<forward><duration>1</duration></forward>");
  const long = bar(1, meter(1), voiced(C4)) + bar(2, "", voiced(D4));
  const source = musicXmlToJpFun(fullScore(["P0", "Short", short], ["P1", "Long", long]));
  const next = playedNotes(source).find(note => note.midi === 62);
  assert(/\{0\s+\^\s+@tempo\(80\)\}/.test(source), `首 lane 结束后必须在补出的休止上写状态：${source}`);
  assert(next?.bpm === 80, `其他 lane 的后续音符必须使用新速度：${source}`);
});

test("每个谱面系统都重新生成完整 N 声部组", () => {
  const line = (first: string, second: string) => bar(1, meter(1), voiced(first)) + bar(2, "", voiced(second));
  const source = musicXmlToJpFun(fullScore(["P1", "A", line(C4, D4)], ["P2", "B", line(E4, F4)]), { barsPerLine: 1 });
  assert(source.match(/^N(?:\(|:)/gm)?.length === 4 && !source.includes("@br()"), source);
  const systems = source.split("\n\n").slice(1);
  deepStrictEqual(systems.length, 2, source);
  expectTokens(systems[0], 'N("A"):', 'N("B"):');
  assert(!systems[1].includes('N("') && systems[1].match(/^N:/gm)?.length === 2, source);
  playbackOf(source);
});

const repeatStart = '<barline location="left"><repeat direction="forward"/></barline>';
const tieStart = '<tie type="start"/>', tieStop = '<tie type="stop"/>';

test("MusicXML 的 grace、tie、力度、wedge 和反复线映射到 jpFun", () => {
  const source = convertBar(3, `
    ${repeatStart}
    <direction placement="below"><direction-type>${soft}<wedge type="crescendo" number="1"/></direction-type></direction>
    <note><grace slash="yes"/>${D4}<voice>1</voice></note>
    ${voiced(C4, 4, tieStart + notations('<tied type="start"/>'))}
    ${voiced(C4, 4, tieStop + notations('<tied type="stop"/>'))}
    ${direction('<wedge type="stop" number="1"/>')}
    ${voiced(E4, 4)}
    <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>`, 4);
  expectTokens(source, " > ", "$p", "@tie(", "@dyn(", "|:", ":|");
  assert(/@mx\d+\s+@tie\(mx\d+, mx\d+\)/.test(source), source);
  const notes = playedNotes(source);
  assert(notes.some(note => note.midi === 62) && notes.filter(note => note.midi === 60).length === 2, source);
});

test("跨小节 MusicXML tuplet 保留内部小节线与整组比例", () => {
  const first = tripletNote(C4, "start", 1) + tripletNote(D4, "", 1) + tripletNote(E4, "", 1);
  const second = tripletNote(F4, "", 1) + tripletNote(pitch("G"), "", 1) + tripletNote(pitch("A"), "stop", 1);
  const source = musicXmlToJpFun(partwise(bar(1, meter(1, 6, 8), first) + bar(2, "", second)), { barsPerLine: 1 });
  expectTokens(source, "@tuplet(", ", 4)");
  deepStrictEqual(source.match(/^N/gm)?.length, 1, source);
  const notes = playedNotes(source);
  deepStrictEqual(notes.length, 6, source);
  assert(notes.every((note, index) => note.start.equals(index, 6) && note.duration.equals(1, 6)), source);
});

test("MusicXML 多段歌词保留连字符并为缺词音符补位", () => {
  const first = '<lyric number="1"><syllabic>begin</syllabic><text>Hel</text><elision>‿</elision><text>le</text></lyric>'
    + '<lyric number="2"><text>你好</text></lyric>';
  const second = '<lyric number="1"><syllabic>end</syllabic><text>lo</text></lyric>';
  const source = convertBar(4, voiced(C4, 2, first) + voiced(D4, 1, second) + voiced(E4, 1, '<lyric number="2"><text>呀</text></lyric>'));
  expectTokens(source, '"Hel~le- @ lo @"', '"{你好} @ @ 呀"');
  const texts = drawnTexts(source).map(c => c.text);
  for (const text of ["Hel~le-", "lo", "你好", "呀"]) assert(texts.includes(text), source);
});

test("MusicXML forward 生成的休止为后续歌词补位", () => {
  const source = convertBar(3, voiced(C4, 1, lyric("one")) + "<forward><duration>1</duration></forward>" + voiced(D4, 1, lyric("two")));
  assert(source.includes('L: "one @ two"'), source);
  const commands = drawnTexts(source);
  const one = commands.find(command => command.text === "one");
  const two = commands.find(command => command.text === "two");
  assert(one && two && one.x < two.x, source);
});

test("MusicXML 含空格、槽位控制字符或混合文字的单个歌词保持一个槽并按字面显示", () => {
  for (const [first, second, expected] of [
    ["<text>one word</text>", "<text>two</text>", ["one word", "two"]],
    ["<text>@{a-b}</text>", "<text>C:\Music</text>", ["@{a-b}", "C:\Music"]],
    ["<text>A你</text>", "<syllabic>begin</syllabic><text>你</text>", ["A你", "你-"]],
  ] as const) {
    const source = convertBar(2, voiced(C4, 1, `<lyric>${first}</lyric>`) + voiced(D4, 1, `<lyric>${second}</lyric>`));
    const texts = drawnTexts(source);
    assert(expected.every(text => texts.some(command => command.text === text)), source);
    if (expected[0] === "one word") assert(source.includes('L: "{one word} two"'), `含空格歌词应使用单槽分组：${source}`);
  }
});

test("MusicXML 有显式换行时不叠加 barsPerLine 自动换行", () => {
  const measures = Array.from({ length: 10 }, (_, i) =>
    bar(i + 1, i === 0 ? meter(1) : "", (i === 6 ? '<print new-system="yes"/>' : "") + voiced(C4)));
  const source = musicXmlToJpFun(partwise(measures.join("")), { barsPerLine: 4 });
  deepStrictEqual(source.split("\n\n").length - 1, 2, source);
});

test("MusicXML ending 生成 volta、覆盖延音并支持分支 tie 链", () => {
  const first = bar(1, meter(1), repeatStart + voiced(C4, 1, tieStart));
  const start = '<barline location="left"><ending number="1" type="start"/></barline>';
  const ending1 = bar(2, time(2), start
    + voiced(C4, 1, tieStop + tieStart) + voiced(C4, 1, tieStop)
    + '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>');
  const ending2 = bar(3, "", '<barline location="left"><ending number="2" type="start"/></barline>'
    + voiced(C4, 2, tieStop) + '<barline location="right"><ending number="2" type="discontinue"/></barline>');
  const source = musicXmlToJpFun(partwise(first + ending1 + ending2));
  const ties = [...source.matchAll(/@tie\((mx\d+), (mx\d+)\)/g)].map(match => [match[1], match[2]]);
  assert(ties.length === 3 && ties[0][1] === ties[1][0] && ties[0][0] === ties[2][0], source);
  assert(/@volta\((mx\d+), (?!\1)(mx\d+), 2, open=\2\)/.test(source), source);
  assert(compilePlayback(compileValid(source).lowering).diagnostics.length === 0, source);

  const through = partwise(first + ending1 + ending2.replace(tieStop, tieStop + tieStart)
    + bar(4, "", voiced(C4, 2, tieStop)));
  const { playback, script } = compileMusicXml(through);
  assert(playedNotes(playback).at(-1)?.duration.equals(5), "第二房子中的连音可以接到房子外");

  const empty = '<barline location="middle"><ending number="7" type="start"/></barline>'
    + '<barline location="middle"><ending number="7" type="stop"/></barline>';
  const skipped = importMusicXml(through.replace(start, empty + start));
  deepStrictEqual(warningLocations(skipped), [["W_MUSICXML_UNRESOLVED_RELATION", "ending"]]);
  deepStrictEqual(skipped.script, script, "同刻的空房子应跳过，后续房子仍能接续同一个前音");
});

test("MusicXML defaults 和 credit 生成页面与完整谱头", () => {
  const source = musicXmlToJpFun(`<?xml version="1.0"?>
<score-partwise version="4.0">
  <work><work-title>Untitled Score</work-title></work>
  <identification><creator type="lyricist">Lyricist</creator><creator type="composer">Composer</creator></identification>
  <defaults><scaling><millimeters>10</millimeters><tenths>40</tenths></scaling>
    <page-layout><page-height>1200</page-height><page-width>800</page-width>
      <page-margins type="odd"><left-margin>50</left-margin><right-margin>50</right-margin>
        <top-margin>60</top-margin><bottom-margin>60</bottom-margin>
      </page-margins>
    </page-layout>
  </defaults>
  <credit><credit-type>title</credit-type><credit-words>Real Title</credit-words></credit>
  <credit><credit-type>subtitle</credit-type><credit-words>Subtitle</credit-words></credit>
  ${scoreParts(["P1", "Part", bar(1, meter(4), voiced("<rest/>", 4))])}
</score-partwise>`);
  expectTokens(source, "@page(", "Real Title", "Subtitle", "Composer");
  assert(!source.includes("Untitled Score"), source);
  compileValid(source);
});

test("score-timewise、metronome、minor key 与绝对/相对音高均受支持", () => {
  const xml = `<?xml version="1.0"?>
<score-timewise version="4.0">
  <part-list><score-part id="P1"><part-name>Part</part-name></score-part></part-list>
  <measure number="1"><part id="P1">
  <attributes><divisions>1</divisions><key><fifths>-3</fifths><mode>minor</mode></key><time><beats>2</beats><beat-type>4</beat-type></time></attributes>
  ${direction(metronome(120, "eighth"))}
  <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice></note>
  </part></measure>
</score-timewise>`;
  const absolute = musicXmlToJpFun(xml);
  const relative = musicXmlToJpFun(xml, { pitchMode: "relative" });
  deepStrictEqual(absolute, musicXmlToJpFun(xml, { pitchMode: "absolute" }));
  expectTokens(relative, "H.signature: 1=C4 2/4", "H.tempo: 60", "#2");
  compileValid(relative);
  assert(absolute.includes("Eb4"), absolute);
  const notes = playedNotes(absolute);
  assert(notes.length === 1 && notes[0].midi === 63 && notes[0].duration.equals(2), absolute);
});

test("measure sound、64th metronome、复合拍号和标准调式均正确换算", () => {
  const attributes = "<divisions>2</divisions><key><fifths>0</fifths><mode>dorian</mode></key>"
    + "<time><beats>2</beats><beat-type>4</beat-type><beats>3</beats><beat-type>8</beat-type></time>";
  const body = '<sound tempo="90"/>' + voiced(D4, 2) + direction(metronome(120, "64th"))
    + "<attributes><key><fifths>0</fifths><mode>lydian</mode></key></attributes>" + voiced(F4, 5);
  const source = musicXmlToJpFun(partwise(bar(1, attributes, body)));
  expectTokens(source, "H.signature: 1=D4 7/8", "H.tempo: 90", "^ @tempo(7.5)", "^ @1(F4)");
  const { tempoMap } = playbackOf(source);
  assert(tempoMap.some(point => point.performance === 0 && point.bpm === 90), source);
  assert(tempoMap.some(point => point.performance === 1 && point.bpm === 7.5), source);
});

test("MusicXML repeat times 和未指定 voice 的 dynamics 作用完整", () => {
  const repeated = convertBar(1, repeatStart + voiced(C4)
    + '<barline location="right"><repeat direction="backward" times="3"/></barline>');
  assert(repeated.includes(":| :|"), repeated);
  deepStrictEqual(playedNotes(repeated).map(note => note.midi), [60, 60, 60], repeated);

  const dynamics = convertBar(1, `<direction placement="below"><direction-type>${soft}</direction-type></direction>`
    + voiced(C4) + backup() + voiced(E4, 1, "", 2));
  deepStrictEqual(playedNotes(dynamics).map(note => note.velocity), [49, 49], dynamics);

  const both = convertBar(2, direction(crescendo) + voiced(C4) + voiced(D4) + backup(2)
    + voiced(E4, 1, "", 2) + voiced(F4, 1, "", 2) + wedgeStop);
  const offset = `<direction><offset>-1</offset><direction-type>${crescendo}</direction-type></direction>`;
  const sustained = convertBar(2, voiced(C4, 2) + offset + voiced(D4, 2) + wedgeStop, 2);
  for (const [script, count] of [[both, 2], [sustained, 1]] as const) {
    deepStrictEqual(script.match(/@dyn\(/g)?.length, count, script);
    playbackOf(script);
  }
});

test("带命名空间的 MusicXML direction 后代元素不会丢失", () => {
  const body = `<direction placement="below"><direction-type>${soft}<words>rit.</words>${crescendo}</direction-type>
    <sound tempo="90"/></direction>${voiced(C4)}${voiced(D4)}${wedgeStop}`;
  const parts = scoreParts(["P1", "NS", bar(1, meter(2), body)]).replace(/<(\/?)/g, "<$1m:");
  const source = musicXmlToJpFun(`<?xml version="1.0"?>
    <m:score-partwise xmlns:m="http://www.musicxml.org/ns/musicxml" version="4.0">${parts}</m:score-partwise>`);
  expectTokens(source, "H.tempo: 90", "$p", '"rit."', "@dyn(", "@tempoCurve(");
  deepStrictEqual(playedNotes(source).map(n => n.bpm), [90, 70]);
});

test("MusicXML rehearsal 用 box 包裹且不影响普通 words", () => {
  const mark = '<direction placement="above" system="only-top"><direction-type>'
    + '<rehearsal font-weight="bold" font-size="14">9</rehearsal><words>Verse</words></direction-type></direction>';
  const source = musicXmlToJpFun(partwise(bar(9, meter(1), mark + voiced('<rest measure="yes"/>'))));
  expectTokens(source, '@box("9")', '^ "Verse"');
  assert(!source.includes('@box("Verse")'), source);
  playbackOf(source);
});

test("middle barline 与休止/空 ending 边界处理", () => {
  const body = voiced(C4) + '<barline location="middle"><repeat direction="forward"/></barline>'
    + voiced(D4) + voiced(E4) + '<barline location="middle"><repeat direction="backward"/></barline>' + voiced(F4);
  const middle = musicXmlToJpFun(partwise(bar(1, meter(4), body)), { barsPerLine: 1 });
  deepStrictEqual(playedNotes(middle).map(note => note.midi), [60, 62, 64, 62, 64, 65], middle);
  assert(!middle.includes("@br()"), middle);

  const emptyEnding = convertBar(4, repeatStart + voiced(C4)
    + '<barline location="middle"><ending number="1" type="start"/></barline>'
    + '<barline location="middle"><ending number="1" type="stop"/><repeat direction="backward"/></barline>' + voiced(D4));
  assert(!emptyEnding.includes("@volta("), emptyEnding);

  const gap = "<forward><duration>1</duration></forward>";
  const first = bar(1, meter(2, 2), repeatStart + note(C4) + gap
    + '<barline location="middle"><ending number="1" type="start"/></barline>' + gap + note(D4)
    + '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>');
  const second = bar(2, "", '<barline location="left"><ending number="2" type="start"/></barline>'
    + note(E4, 4) + '<barline location="right"><ending number="2" type="stop"/></barline>');
  const { playback } = compileMusicXml(partwise(first + second));
  deepStrictEqual(playedNotes(playback).map(n => String(n.start)), ["0", "3/2", "2", "3"]);
});

test("短和弦关系端点的标签位于减时线之后", () => {
  const source = convertBar(1, direction(crescendo) + voiced(C4) + voiced("<chord/>" + E4) + voiced(D4) + wedgeStop, 2);
  assert(/\{C4\/ \^ E4\}@mx\d+/.test(source) && !/@mx\d+\s+\//.test(source), source);
  assert(playedNotes(source).every(note => note.duration.equals(1, 2)), source);
});

test("附点和弦把点写在宿主音符上，不拆成减时 dash", () => {
  const source = convertBar(3, voiced(C4, 6) + voiced("<chord/>" + E4, 6) + voiced("<rest/>", 6), 4);
  expectTokens(source, "{C4. ^ E4}", "0.");
  assert(!source.includes("-/"), source);
  const notes = playedNotes(source);
  assert(notes.length === 2 && notes.every(note => note.duration.equals(3, 2)), source);
});

test("多 part 复用控制 part 的首小节边界", () => {
  const source = musicXmlToJpFun(fullScore(
    ["P1", "Control", bar(1, meter(4), voiced(C4, 4)) + bar(2, "", voiced(D4, 4))],
    ["P2", "Sparse", bar(1, meter(4), voiced(E4)) + bar(2, "", voiced(F4, 4))],
  ));
  assert(playedNotes(source).find(note => note.midi === 65)?.start.equals(4), source);
});

test("score-timewise 保留外层 implicit 弱起小节长度", () => {
  const source = musicXmlToJpFun(`<?xml version="1.0"?>
    <score-timewise version="4.0">
      <part-list><score-part id="P1"><part-name>Pickup</part-name></score-part></part-list>
      <measure number="0" implicit="yes"><part id="P1"><attributes>${meter(2)}</attributes>${voiced(C4)}</part></measure>
      <measure number="1"><part id="P1">${voiced(E4)}${voiced("<rest/>")}</part></measure>
    </score-timewise>`);
  deepStrictEqual(playedNotes(source).map(note => String(note.start)), ["0", "1"], source);
});

test("direction voice 精确选择声部，steal-time-previous 生成后倚音", () => {
  const source = convertBar(2, `
    <direction placement="below"><direction-type>${soft}<words>pizz.</words></direction-type><voice>2</voice></direction>
    ${voiced(C4)}${voiced("<rest/>")}${backup(2)}${voiced(E4, 2, "", 2)}
    <note><grace steal-time-previous="20"/>${F4}<voice>2</voice></note>`);
  expectTokens(source, " < ", "$p", '_ "pizz."');
  const notes = playedNotes(source);
  deepStrictEqual(notes.find(note => note.midi === 60)?.velocity, 80, source);
  deepStrictEqual(notes.find(note => note.midi === 64)?.velocity, 49, source);
  assert(notes.some(note => note.midi === 65), source);
});

test("未声明 steal-time-previous 的倚音跨小节绑定后继主音", () => {
  const grace = `<note><grace/>${D4}<voice>1</voice></note>`;
  const source = musicXmlToJpFun(partwise(bar(1, meter(1), voiced(C4)) + bar(2, "", grace + voiced(E4))));
  assert(source.includes("{{D4} > E4}") && !source.includes("< {D4}"), source);
});

test("grace pitch 参与 tie 标签链", () => {
  const grace = `<note><grace/>${C4}<voice>1</voice>${tieStart}</note>`;
  const source = convertBar(1, grace + voiced(C4, 1, tieStop));
  assert(source.includes("@tie("), source);
  playbackOf(source);
});

test("MusicXML 非法 XML、音高、必填时值和选项会抛错", () => {
  throws(() => musicXmlToJpFun("<score-partwise>"));
  throws(() => musicXmlToJpFun(SCORE, { pitchMode: "other" as "relative" }));
  throws(() => musicXmlToJpFun(SCORE, { barsPerLine: 0 }));
  for (const [from, to] of [
    ["<duration>4</duration>", ""],
    ["<duration>4</duration>", "<duration>0</duration>"],
    ["<step>G</step>", "<step>H</step>"],
    ["<octave>4</octave>", "<alter>0.5</alter><octave>4</octave>"],
    [pitch("G"), ""],
    ["<fifths>1</fifths>", "<fifths>oops</fifths>"],
  ]) throws(() => musicXmlToJpFun(SCORE.replace(from, to)), `${from} -> ${to}`);

  for (const number of ["0", "2-1", "x", "257", "9007199254740992"]) {
    const ending = `<barline location="left"><ending number="${number}" type="start"/></barline>${voiced(C4)}
      <barline location="right"><ending number="${number}" type="stop"/></barline>`;
    throws(() => convertBar(1, ending), `非法 ending ${number} 必须抛错`);
  }

  const page = (layout: string) => musicXmlToJpFun(SCORE.replace("<work>", `
    <defaults><scaling><millimeters>7</millimeters><tenths>40</tenths></scaling>
    <page-layout>${layout}</page-layout></defaults><work>`));
  const partial = page("<page-margins><left-margin>40</left-margin><right-margin>40</right-margin>"
    + "<top-margin>40</top-margin><bottom-margin>40</bottom-margin></page-margins>");
  assert(!partial.includes("@page("), partial);
  const noMargins = page("<page-width>800</page-width><page-height>1200</page-height>");
  assert(noMargins.includes("top=48px, bottom=48px, left=40px, right=40px"), noMargins);
});

test("MusicXML 导入 D.C. / D.S. / Segno / Fine / To Coda / Coda 并正确展开播放", () => {
  const words = (text: string, sound: string) =>
    `<direction placement="below"><direction-type><words>${text}</words></direction-type><sound ${sound}/></direction>`;
  const sign = (name: string) =>
    `<direction placement="above"><direction-type><${name}/></direction-type><sound ${name}="${name}"/></direction>`;
  const score = (...measures: string[]) =>
    partwise(measures.map((body, i) => bar(i + 1, i === 0 ? meter(1) : "", body)).join(""), "Lead");

  const dsAlCoda = compileMusicXml(score(
    note(C4),
    sign("segno") + note(D4) + words("To Coda", 'tocoda="coda"'),
    note(E4) + words("D.S. al Coda", 'dalsegno="segno"'),
    sign("coda") + note(F4),
  ), { barsPerLine: 3 });
  expectTokens(dsAlCoda.script, "{D4 ^ $segno}", "{| _ $tocoda}", "{| _ $ds}", "{F4 ^ $coda}");
  for (const mark of ["segno", "tocoda", "ds", "coda"]) {
    deepStrictEqual(dsAlCoda.script.split(`$${mark}`).length - 1, 1, dsAlCoda.script);
  }
  deepStrictEqual(playedNotes(dsAlCoda.playback).map(note => note.midi), [60, 62, 64, 62, 65]);

  const dcAlFine = compileMusicXml(score(note(C4) + words("Fine.", 'fine="yes"'), note(D4) + words("D.C. al Fine", 'dacapo="yes"')));
  expectTokens(dcAlFine.script, "{| _ $fine}", "{||| _ $dc}");
  deepStrictEqual(playedNotes(dcAlFine.playback).map(note => note.midi), [60, 62, 60]);

  const barlineAndSoundOnly = compileMusicXml(score(
    `<barline location="left"><segno/></barline>${note(C4)}<sound tocoda="coda"/>`,
    `${note(D4)}<sound dalsegno="segno"/>`,
    `<barline location="left"><coda/></barline>${note(E4)}`,
  ));
  deepStrictEqual(playedNotes(barlineAndSoundOnly.playback).map(note => note.midi), [60, 62, 60, 64]);
});
