import type { BuiltinFunction } from "../ASTtypes.js";
import { Diagnostic } from "../../diagnostic.js";
import { evalExpr } from "../../parser/evalExpr.js";

export const IfFunction: BuiltinFunction = {
    def: {
        name: ["if"],
        description: "条件分支，只对命中的一支求值",
        details: `\
~~~jpfun
@set(chorus = true)
@if(@chorus, {5 5 6}, {3 2 1})
@text(@if(@chorus, "副歌", "主歌"))
~~~
写作 \`@if(条件, 是, 否)\`，只接受位置参数，三个都必须写。条件须是布尔值；两支都是表达式，只对命中的一支求值，结果就是 \`@if\` 的值。
与 \`@fun\` 配合可以写递归。`,
        args: [
            { type: "boolean", default: null, description: "条件" },
            { type: "any", default: null, description: "条件为真时的值" },
            { type: "any", default: null, description: "条件为假时的值" },
        ],
    },

    evaluate(ctx, { name, args, span }) {
        // 命名参数只能在位置参数之后，过滤后仍按位置对应；三个都必填，空参数（如 `@if(c, , {1})`）也算缺少
        const [cond, then, otherwise, ...excess] = args.filter(arg => !arg.nameSpan).map(arg => arg.valueSpan);
        if (excess.length) ctx.diagnostics.push(Diagnostic.warning.TooManyPosArgs(name, 3, 3 + excess.length, { start: excess[0].start, end: excess.at(-1)!.end }));
        for (const arg of args) {
            if (arg.nameSpan) ctx.diagnostics.push(Diagnostic.warning.UnknownArg(name, ctx.source.slice(arg.nameSpan.start, arg.nameSpan.end), arg.span));
        }
        const value = cond && ctx.parseArgWithType(cond, "boolean", undefined, true);
        if (value == null) throw Diagnostic.error.MissingArg(name, 0, span);
        const missing = [then, otherwise].findIndex(branch => !branch || branch.start === branch.end);
        if (missing >= 0) throw Diagnostic.error.MissingArg(name, missing + 1, span);
        return evalExpr(ctx, value ? then : otherwise);
    },
};
