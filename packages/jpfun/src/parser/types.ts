import type { GrammarParser } from "./grammar.js";
import type { GrammarItem, GrammarNode } from "./grammarType.js";
import type { ParserContext } from "./parserContext.js";

/**
 * 源码区间（左闭右开）
 */
export interface SourceSpan {
    start: number;
    end: number;
}

/**
 * 复合长度值：绝对像素与相对字号分量各自独立，使用处按当前 fontsize 合成
 */
export interface LengthValue {
    px: number;
    em: number;
}

/** 原子去糖：匹配成功后返回覆盖整个记号的节点，返回 null 时由下一个函数继续试读 */
export type deSugarAtomFunction = (parser: GrammarParser, start: number) => GrammarNode | null;

/**
 * 关系去糖：由 deSugarAtom 挂在 sugar 节点上，makeNodes 遇到该节点时直接调用，不再逐个尝试
 * 返回值是下一个位置 指 nodes 数组；返回 null 表示放弃，该 sugar 保留为文本
 * 失败时直接抛出诊断，由调用方决定恢复或终止
 */
export type deSugarRelationFunction = (ctx: ParserContext, nodes: readonly GrammarItem[], at: number) => number | null;
