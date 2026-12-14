import { appendFileSync } from "node:fs";

const out = process.env.CLI_TEST_IMPORT_TRACE;
if (out)
  Bun.plugin({
    name: "import-trace",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        appendFileSync(out, `${args.importer} -> ${args.path}\n`);
        return undefined;
      });
    },
  });
