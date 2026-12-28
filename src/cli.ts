import { createPool } from "./db";
import { PipelineError, runPipeline } from "./pipeline/publish";

const exitCodes = {
  input_error: 2, parse_error: 2, validation_error: 3, database_error: 4,
  import_busy: 5, interrupted: 130, internal_error: 1,
};

async function main() {
  const { Command, CommanderError } = await import("commander");
  const command = new Command().name("pipeline")
    .requiredOption("--data-dir <folder>", "Directory containing all four clinical CSVs")
    .allowExcessArguments(false)
    .configureOutput({ writeErr: () => {} })
    .exitOverride();
  try {
    command.parse();
    if (!command.opts().dataDir.trim()) throw new Error();
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return;
    console.error("Usage: npm run pipeline -- --data-dir <folder>");
    process.exitCode = 2;
    return;
  }

  const started = performance.now();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let pool;
  try {
    pool = createPool();
    console.log("Checking input files");
    const { runId, files } = await runPipeline(pool, command.opts().dataDir, controller.signal, stage => {
      if (stage === "verifying") console.log("Verifying counts and relationships");
      else if (stage === "publishing") console.log("Publishing dataset");
      else console.log(`Processing ${stage}`);
    });
    console.log(`Succeeded | active run ${runId}`);
    for (const [file, stats] of Object.entries(files)) {
      const stored = stats.accepted + stats.accepted_with_warnings;
      console.log(`${file}.csv | input ${stats.input} | accepted ${stats.accepted} | warnings ${stats.accepted_with_warnings} | rejected ${stats.rejected} | duplicates ${stats.duplicate_removed} | stored ${stored}`);
      console.log(`  Issues ${stats.issueCount} | affected rows ${stats.affectedRows}`);
      if (stats.warning) console.log("  Warning: header only");
      for (const [rule, count] of Object.entries(stats.rules)) console.log(`  ${rule}: ${count}`);
    }
  } catch (error) {
    if (error instanceof PipelineError) {
      console.error(`Failed | ${error.message}${error.runId ? " | run " + error.runId : ""}`);
      process.exitCode = exitCodes[error.code];
    } else {
      console.error("Failed | check local configuration");
      process.exitCode = 1;
    }
  } finally {
    await pool?.end();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    console.log(`Duration ${((performance.now() - started) / 1000).toFixed(2)} s | peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(1)} MiB`);
  }
}

main().catch(() => {
  console.error("Failed | unexpected application error");
  process.exitCode = 1;
});
