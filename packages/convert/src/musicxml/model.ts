import type { Fraction } from "jpfun";

export interface MusicXmlDiagnostic {
    code: "W_MUSICXML_PERCUSSION_SKIPPED" | "W_MUSICXML_APPROXIMATED"
        | "W_MUSICXML_UNSUPPORTED_ELEMENT" | "W_MUSICXML_UNATTACHED_CONTENT"
        | "W_MUSICXML_UNRESOLVED_RELATION";
    severity: "warning";
    message: string;
    location: {
        element: string;
        partId?: string;
        measureIndex?: number;
        measureNumber?: string;
        staff?: string;
        voice?: string;
    };
}

export type MeasureLocation = { partId: string; measureIndex: number; measureNumber?: string };
type PartLocation = MusicXmlDiagnostic["location"] & MeasureLocation;

export interface Arpeggio {
    direction: "none" | "up" | "down";
    location: Pitch["location"];
    /** 异音色琶音拆轨后，其他轨的成员用无声槽保留原始起奏次序 */
    slots?: (Pitch | undefined)[];
}

/** 书面音高按起音时刻的移调换算为实音，和弦成员各自保留连音和滑音端点 */
export interface Pitch {
    location: PartLocation & { staff: string; voice: string };
    /** 拆轨后仍按原始成员顺序配对端点，用乐器 id 跟踪音色变化 */
    order: number;
    instrument: { id: string; program?: number };
    step: string;
    alter: number;
    octave: number;
    tieStart: boolean;
    tieStop: boolean;
    glissandi?: {
        kind: "slide" | "glissando";
        number: string;
        type: "start" | "stop";
    }[];
}

/** 同起止的音高先合并为和弦事件，异音色成员在声部整理时拆到并行音轨 */
export interface MusicEvent {
    start: Fraction;
    duration: Fraction;
    pitches: Pitch[];
    rest: boolean;
    order: number;
    modifiers: { name: string; placement: "above" | "below" }[];
    annotations: { text: string; placement: "above" | "below"; boxed?: boolean }[];
    preGraces: Pitch[][];
    postGraces: Pitch[][];
    lyrics: Map<string, string>;
    arpeggio?: Arpeggio;
    slides: { side: "pre" | "post"; direction: "up" | "down" }[];
    program?: number;
    /** 受倚音借时和琶音起奏间距约束的最短首片书面时值 */
    minHead?: Fraction;
    timeModification?: {
        actual: number;
        normal: number;
        start: boolean;
        stop: boolean;
    };
}

/** 同一 part、staff、voice 内有重叠时可拆成多条 lane */
export interface Lane {
    partId: string;
    staff: string;
    voice: string;
    events: MusicEvent[];
    /** 同一声部因和弦音色拆轨时，共享原有的事件序列，分别维护连音状态 */
    origin?: Lane;
    dynamics?: ({ at: Fraction; location: MusicXmlDiagnostic["location"] } & MusicEvent["modifiers"][number])[];
}

/** 全谱时间流上的拍号状态点 */
export interface MeterPoint {
    at: Fraction;
    numerator: number;
    denominator: number;
}

/** 全谱时间流上的调号状态点 */
export interface KeyPoint {
    at: Fraction;
    fifths: number;
    mode: string;
}

export interface TempoPoint {
    at: Fraction;
    bpm: number;
    location: MusicXmlDiagnostic["location"];
}

export type RepeatSymbol = "segno" | "coda" | "dc" | "ds" | "fine" | "tocoda";

/** 全谱时间流上的反复与跳转记号 */
export interface RepeatPoint {
    at: Fraction;
    symbol: RepeatSymbol;
    placement: "above" | "below";
    location: MusicXmlDiagnostic["location"];
}

/** 尚未附着到事件的力度、文字和延长线 */
export interface DirectionPoint {
    location: PartLocation & { staff: string };
    at: Fraction;
    placement: "above" | "below";
    dynamic?: string;
    texts: { text: string; boxed: boolean }[];
    lines: { element: "dashes" | "bracket"; number: string; type: "start" | "continue" | "stop" }[];
}

/** 参与楔形线配对的原始起止点 */
export interface WedgePoint {
    location: DirectionPoint["location"];
    at: Fraction;
    number: string;
    type: "crescendo" | "diminuendo" | "stop";
}

/** 已配对的渐强或渐弱区间 */
export interface WedgeSpan {
    from: WedgePoint;
    end: Fraction;
}

/** 参与房子配对的原始起止点 */
export interface EndingPoint {
    location: PartLocation;
    at: Fraction;
    type: "start" | "stop" | "discontinue";
    passes: number[];
}

/** 已配对的房子区间，遍数语义由起点持有 */
export interface EndingSpan {
    from: EndingPoint;
    end: Fraction;
    open: boolean;
}

/**
 * 按记谱时间整理的事件、控制点和关系区间，后续阶段无需再读取 XML DOM
 * 事件描述原谱的起音和时值，一个事件经切分后可以对应多个可标注的片段
 */
export interface ParsedScore {
    title: string;
    subtitle: string;
    creator: string;
    partNames: Map<string, string>;
    page?: {
        width: number;
        height: number;
        top: number;
        bottom: number;
        left: number;
        right: number;
    };
    lanes: Lane[];
    meters: MeterPoint[];
    keys: KeyPoint[];
    tempo: number;
    tempoChanges: { at: Fraction; bpm: number; lane: Lane }[];
    tempoCurves: {
        lane: Lane;
        at: Fraction;
        end: Fraction;
        text: string;
        delta?: number;
    }[];
    repeats: RepeatPoint[];
    wedges: WedgeSpan[];
    endings: EndingSpan[];
    bars: Map<string, { at: Fraction; token: string }>;
    measureBoundaries: Fraction[];
    lineBreaks: Fraction[];
    multipleRests: {
        location: PartLocation;
        start: Fraction;
        end?: Fraction;
        count: number;
    }[];
    end: Fraction;
}