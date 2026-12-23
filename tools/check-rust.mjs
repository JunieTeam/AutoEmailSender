// Clippy over the whole workspace, which compiles every query on the way, and whether .sqlx says
// of them what the migrations do now.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describeQueries, prepared, queryFiles } from "./sqlx.mjs";

const generated = describeQueries(["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"]);
const expected = queryFiles(prepared);
const actual = queryFiles(generated);
if (!isDeepStrictEqual(expected, actual)) {
  console.error(".sqlx 中的查询文件有缺失或多余，运行 pnpm sqlx 重新生成");
  process.exit(1);
}
for (const name of actual) {
  const read = (dir) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const fresh = read(generated);
  if (!isDeepStrictEqual(read(prepared), fresh)) {
    console.error(`.sqlx/${name} 不是最新的，运行 pnpm sqlx 重新生成`);
    process.exit(1);
  }
  // Parameter tokens outside strings, quoted names and comments; `$`, `:` and `@` start them only
  // where no name runs on.
  const code = fresh.query.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, " ");
  const parameters = code.match(/\?\d*|(?<![\p{L}\p{N}_$])[$:@][\p{L}\p{N}_]+/gu) ?? [];
  const named = parameters.some((p) => p[0] !== "?");
  if (named || (parameters.includes("?") && parameters.some((p) => p.length > 1))) {
    console.error(`这条 SQL 的参数只能都写 ?，或者都写 ?1 这样的编号（docs/development.md#数据库）：\n${fresh.query}`);
    process.exit(1);
  }
}
console.log(`已核对全部 ${actual.length} 个查询元数据文件`);
