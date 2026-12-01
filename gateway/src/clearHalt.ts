// Clear a halt from the gateway's own machine (F7 security review): the one way to lift a halt raised for a suspected
// key compromise, which the API refuses to clear. Run it with the gateway stopped, after the agent's key is checked.
//
//   pnpm --filter @daruma/gateway clear-halt --journal <journal.sqlite> --by <who>
import { parseArgs } from "node:util";
import { Journal } from "./engine/journal.js";

// pnpm hands on a "--" typed before the flags; it separates nothing here
const args = process.argv.slice(2).filter((a, i) => !(i === 0 && a === "--"));
const { values } = parseArgs({ args, options: { journal: { type: "string" }, by: { type: "string" } } });
if (values.journal === undefined || values.by === undefined || values.by.trim() === "") {
  console.error("usage: clear-halt --journal <journal.sqlite> --by <who>");
  process.exit(2);
}
const journal = new Journal(values.journal, "clear-halt", values.by);
try {
  const was = journal.flag("halted");
  if (was === undefined) {
    console.log(JSON.stringify({ cleared: false, why: "the journal is not halted" }));
  } else {
    journal.event("halt.cleared", { by: values.by, was, where: "on the gateway's machine" });
    journal.clearFlag("halted");
    console.log(JSON.stringify({ cleared: true, was, by: values.by }));
  }
} finally {
  journal.close();
}
