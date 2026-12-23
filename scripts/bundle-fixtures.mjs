import { readFile } from "node:fs/promises";
import vm from "node:vm";

export const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
export const coreSource = await read("packages/jpfun/dist/jpfun.min.js");

export function loadCore(context = vm.createContext({ console })) {
  vm.runInContext(coreSource, context, { filename: "jpfun.min.js" });
  return context.jpfun;
}
