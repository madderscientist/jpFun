import { deepStrictEqual } from "node:assert/strict";
import { compileScore } from "jpfun";
import { staff } from "../src/index.js";
import { buildModel } from "../src/model.js";

export function compile(source: string, notation = staff) {
    const result = compileScore(source, { notation });
    deepStrictEqual(result.layout.diagnostics, [], source);
    return result;
}

export function compileModel(source: string, notation = staff) {
    const { lowering, layout } = compile(source, notation);
    return { lowering, layout, model: buildModel(lowering, layout.lineOf) };
}
