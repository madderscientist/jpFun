import { NOTE_LETTERS, type NoteTemporalNode } from "jpfun";

/** 音级以 C0 为 0，每个字母加一，每八度加七；谱面位置是相对中线的音级差，向上为正 */
interface Spelling {
    step: number;
    alter: number; // 实际升降的半音数
}

const NATURAL = [0, 2, 4, 5, 7, 9, 11];
const FIFTHS = "FCGDAEB";

const mod7 = (value: number) => ((value % 7) + 7) % 7;

/** 调号的五度数与数字音名的字母偏移：超出 ±7 时换成等音调，如 A# 大调记作 Bb 大调 */
export function keyOf(tonality: string): { fifths: number; shift: number } {
    const fifths = FIFTHS.indexOf(tonality[0]) - 1 + (tonality[1] === "#" ? 7 : tonality[1] === "b" ? -7 : 0);
    return fifths > 7 ? { fifths: fifths - 12, shift: 1 } : fifths < -7 ? { fifths: fifths + 12, shift: -1 } : { fifths, shift: 0 };
}

/** 调号赋予某个字母的升降 */
export function keyAlter(fifths: number, step: number): number {
    const order = FIFTHS.indexOf(NOTE_LETTERS[mod7(step)]);
    return order < fifths ? 1 : 6 - order < -fifths ? -1 : 0;
}

/**
 * 由固化后的简谱级数还原拼写：字母音名还原原字母，数字音名按调号拼写；休止、占位、打击记号与非整数八度返回 undefined
 * 实际音高取 resolvedMidi，因此 carry 读到的前文变音也已计入
 */
export function spell(note: NoteTemporalNode): Spelling | undefined {
    if (note.resolvedMidi === null || !/^[1-7]$/.test(note.name)) return;
    const tonic = note.keySignature;
    const octave = Number(tonic.slice(tonic[1] === "#" || tonic[1] === "b" ? 2 : 1));
    const shift = /^[A-G]$/.test(note.ast.name) ? 0 : keyOf(tonic).shift;
    const step = octave * 7 + NOTE_LETTERS.indexOf(tonic[0]) + Number(note.name) - 1 + note.octave * 7 + shift;
    const alter = note.resolvedMidi - (Math.floor(step / 7) + 1) * 12 - NATURAL[mod7(step)];
    // 非整数八度落不到谱线上或写不出升降，与打击记号一样不画音高
    if (Number.isInteger(step) && Number.isInteger(alter)) return { step, alter };
}

export type Clef = "treble" | "bass";

/** 谱号字形、字形原点所在位置、中线音级 */
export const CLEFS = {
    treble: { glyph: "gClef", position: -2, middle: 34 },
    bass: { glyph: "fClef", position: 2, middle: 22 },
} as const;

const SHARPS = [4, 1, 5, 2, -1, 3, 0];
const FLATS = [0, 3, -1, 2, -2, 1, -3];

/** 调号各记号的谱面位置；低音谱号整体低两格 */
export function keyPositions(fifths: number, clef: Clef): number[] {
    const offset = clef === "bass" ? -2 : 0;
    const order = fifths > 0 ? SHARPS : FLATS;
    const positions: number[] = [];
    for (let i = 0; i < Math.abs(fifths); i++) positions.push(order[i] + offset);
    return positions;
}
