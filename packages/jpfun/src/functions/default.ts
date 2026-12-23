import { deepFreeze } from "../freeze.js";
import type { BuiltinFunction } from "./ASTtypes.js";
import { AdjustNode } from "./adjust/index.js";
import { ArpeggioNode } from "./arpeggio/index.js";
import { BarNode } from "./bar/index.js";
import { BeamNode } from "./beam/index.js";
import { BoxNode } from "./box/index.js";
import { DashNode } from "./dash/index.js";
import { DivNode } from "./div/index.js";
import { DotNode } from "./dot/index.js";
import { DynNode } from "./dyn/index.js";
import { GraceNode } from "./grace/index.js";
import { GlissNode } from "./gliss/index.js";
import { SlideNode } from "./slide/index.js";
import { HeadNode } from "./head/index.js";
import { KeyNode } from "./key/index.js";
import { MeterNode } from "./meter/index.js";
import { BrNode } from "./br/index.js";
import { NoteNode } from "./note/index.js";
import { OttavaNode } from "./ottava/index.js";
import { RestNode } from "./rest/index.js";
import { UpNode, DownNode } from "./up/index.js";
import { PageNode } from "./page/index.js";
import { ProgramNode } from "./program/index.js";
import { StackNode } from "./stack/index.js";
import { SymbolNode } from "./symbol/index.js";
import { SetNode } from "./set/index.js";
import { FunFunction } from "./fun/index.js";
import { IfFunction } from "./if/index.js";
import { TempoNode } from "./tempo/index.js";
import { TempoCurveNode } from "./tempoCurve/index.js";
import { TextNode } from "./text/index.js";
import { TremoloNode } from "./tremolo/index.js";
import { VoltaNode } from "./volta/index.js";
import { TieNode } from "./tie/index.js";
import { TupletNode } from "./tuplet/index.js";
import { VoiceNode } from "./voice/voice.js";
import { VoicesNode } from "./voice/voices.js";

/** 默认函数注册表：列表与各函数的定义都冻结，扩展时组成新数组 */
export const defaultFunctions: readonly BuiltinFunction[] = Object.freeze([
    NoteNode, DashNode, RestNode, BarNode,
    DivNode, DotNode, TupletNode, TremoloNode,   // 装饰性
    VoiceNode, VoicesNode,  // 歌词和声部
    BrNode, PageNode, HeadNode,   // 换行、页面与谱头
    StackNode,  // 时间同步
    UpNode, DownNode,
    ArpeggioNode,
    GraceNode, SlideNode,  // 倚音与滑入滑出
    TieNode, BeamNode, GlissNode, DynNode, TempoCurveNode,
    BoxNode, VoltaNode, OttavaNode,
    AdjustNode,   // 手工微调
    SetNode, KeyNode, MeterNode, TempoNode, ProgramNode,    // 设置
    FunFunction, IfFunction, // 函数与条件
    TextNode, SymbolNode,
]);
for (const fn of defaultFunctions) {
    deepFreeze(fn.def);
    // 函数类本身浅冻：def 这类静态绑定也不能被整体替换
    Object.freeze(fn);
}