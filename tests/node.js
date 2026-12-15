#!/usr/bin/env node
// Run the Deflated test suite in Node 18+: `node tests/node.js`
const D = require("../inflate.js");
const F = require("./fixtures.js");
const run = require("./runner.js");

run(D, F).then((results) => {
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? "\u2713" : "\u2716"} ${r.name}${r.ok ? "" : "  \u2014 " + r.detail}`);
  }
  console.log(`\n${results.length - failed} / ${results.length} passed`);
  process.exit(failed ? 1 : 0);
});
