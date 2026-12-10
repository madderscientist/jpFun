import type { GrammarNode } from "./grammarType.js";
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

/**
 * 原子去糖 只消耗后向的文本 不允许改动ctx
 * 内部一般不报错；实在有就 throw
 * 传 depth 主要是有的语法糖只能在顶层使用
 */
export type deSugarAtomFunction = (source: string, start: number, end: number, depth: number) => {
    next: number;   // 下一个位置 指文本
    node: GrammarNode;
} | null;

/**
 * 关系去糖：由 deSugarAtom 挂在 sugar 节点上，makeNodes 遇到该节点时直接调用，不再逐个尝试
 * 传入的列表已经被拆为单字符了 会修改 ctx
 * 返回值是下一个位置 指 nodes 数组；返回 null 表示放弃，该 sugar 保留为文本
 * 内部报错需要push到ctx再throw
 */
export type deSugarRelationFunction = (ctx: ParserContext, nodes: (GrammarNode | number)[], at: number) => number | null;