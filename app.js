const readline = require("readline");
const { config, ROLE_MODELS, runTeam, evaluate, readProfile, forgetAll } = require("./orchestrator");

// Print what the team is doing right now
function printStep(step) {
  console.log(`  [${step.stage}] ${step.detail.slice(0, 140)}`);
}

// Print cost and calls of one run
function printSummary(r) {
  const s = r.summary;
  console.log(`\n(${s.llmCalls} model calls, ${s.inputTokens + s.outputTokens} tokens, replans: ${r.replans}, trace: traces/${r.traceId}.json)`);
}

// Ask one question and print the steps and the answer
async function askOnce(request, sessionId) {
  const r = await runTeam(request, sessionId, printStep);
  console.log(`\n${r.answer}`);
  printSummary(r);
}

// Run the evaluation and print a table
async function runEvaluation() {
  console.log(`Evaluating the team | cheap model: ${config.cheapModel} | strong model: ${config.strongModel}\n`);
  const summary = await evaluate((r) => {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(`${status}  ${r.request}`);
    console.log(`      expected: ${r.expected} | got: ${r.got} | replans: ${r.replans} | calls: ${r.llmCalls}${r.failed.length ? ` | failed: ${r.failed.join(", ")}` : ""}${r.error ? ` | error: ${r.error}` : ""}`);
  });
  console.log(`\nPassed: ${summary.passed}/${summary.total} (${(summary.accuracy * 100).toFixed(1)}%)`);
  console.log(`Classifier accuracy: ${(summary.classifierAccuracy * 100).toFixed(1)}%`);
  console.log(`Average per request: ${summary.avgLlmCalls.toFixed(1)} model calls, ${summary.avgTokens} tokens`);
}

// Chat mode: one session, so the team remembers the last turns and the last build
async function chat() {
  const sessionId = `cli-${Date.now()}`;
  console.log("PC Build Team - tell us what PC you need and your budget. /profile shows saved facts, /forget deletes them, /exit quits.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "\n> " });
  rl.prompt();

  for await (const input of rl) {
    const line = input.trim();
    if (line === "/exit") break;
    if (line === "/profile") console.log(readProfile().facts.map((f) => `- ${f.fact} (${f.savedAt})`).join("\n") || "(nothing saved)");
    else if (line === "/forget") {
      forgetAll();
      console.log("All saved facts deleted.");
    } else if (line) {
      try {
        await askOnce(line, sessionId);
      } catch (err) {
        console.error(`Error: ${err.message}`);
      }
    }
    rl.prompt();
  }
  rl.close();
}

// Main program
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(`Usage:
  node app.js "your request"   one request
  node app.js                  chat mode (the team remembers the conversation)
  node app.js --eval           run the test requests from evals.json
  node app.js --models         show which model each agent uses`);
    return;
  }
  if (args[0] === "--models") return console.table(ROLE_MODELS);
  if (args[0] === "--eval") return runEvaluation();
  if (args.length > 0) return askOnce(args.join(" "), `cli-${Date.now()}`);
  return chat();
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exitCode = 1;
});
