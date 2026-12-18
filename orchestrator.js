const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ChatGoogleGenerativeAI } = require("@langchain/google-genai");
const { StateGraph, Annotation, START, END } = require("@langchain/langgraph");
const { SystemMessage, HumanMessage, ToolMessage } = require("@langchain/core/messages");
const { z } = require("zod");
const tools = require("./tools");

// Read settings from the .env file (if it exists)
try {
  process.loadEnvFile();
} catch {
  // no .env file, use normal environment variables
}

const env = process.env;
const config = {
  apiKey: env.GOOGLE_API_KEY,
  cheapModel: env.CHEAP_MODEL || "gemini-flash-lite-latest",
  strongModel: env.STRONG_MODEL || "gemini-3.5-flash",
  maxReplans: Number(env.MAX_REPLANS || 2),
  maxToolSteps: Number(env.MAX_TOOL_STEPS || 16),
  callTimeoutMs: Number(env.CALL_TIMEOUT_MS || 45000),
  keepTurns: Number(env.KEEP_TURNS || 6),
  minCallGapMs: Number(env.MIN_CALL_GAP_MS || 4000),
};

// Model per role: small fast model for simple stages, stronger model for planning and judging.
// The Evaluator uses a different model than the Builder, so it does not just agree with itself.
const ROLE_MODELS = {
  classifier: config.cheapModel,
  planner: config.strongModel,
  builder: config.cheapModel,
  evaluator: config.strongModel,
  replanner: config.strongModel,
  advisor: config.cheapModel,
  finalizer: config.cheapModel,
};

// ---------- Procedural memory: role cards in prompts/*.md (versioned like code) ----------

function loadPrompt(name) {
  const raw = fs.readFileSync(path.join(__dirname, "prompts", `${name}.md`), "utf8");
  const match = raw.match(/^---\s*\nversion:\s*(\S+)\s*\n---\s*\n([\s\S]*)$/);
  return { version: match ? match[1] : "0", text: (match ? match[2] : raw).trim() };
}
const SHARED = loadPrompt("shared-context");
const PROMPTS = Object.fromEntries(Object.keys(ROLE_MODELS).map((role) => [role, loadPrompt(role)]));

// System message = shared context (read by every role) + the role card
function systemFor(role) {
  return new SystemMessage(`${SHARED.text}\n\n${PROMPTS[role].text}`);
}

// ---------- Model calls (with a simple rate limit for the free Gemini tier) ----------

let nextSlot = 0;
async function waitTurn() {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + config.minCallGapMs;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
}

function makeModel(name) {
  return new ChatGoogleGenerativeAI({ model: name, apiKey: config.apiKey, temperature: 0, maxRetries: 4 });
}

// Call the model of a role. With a schema it returns parsed JSON, with tools it returns the AI message.
// Every call is saved in the trace (stage, model, prompt version, time, tokens).
async function callLLM(role, messages, { trace, schema, toolList }) {
  const primary = ROLE_MODELS[role];
  // Structured stages may fall back to the cheap model; the tool loop keeps one model per conversation
  const names = schema && primary !== config.cheapModel ? [primary, config.cheapModel] : [primary];
  let lastError;
  for (const name of names) {
    const start = Date.now();
    try {
      await waitTurn();
      let runnable = makeModel(name);
      if (schema) runnable = runnable.withStructuredOutput(schema, { includeRaw: true, name: `${role}_output` });
      else if (toolList) runnable = runnable.bindTools(toolList);
      const out = await runnable.invoke(messages, { signal: AbortSignal.timeout(config.callTimeoutMs) });
      const raw = schema ? out.raw : out;
      const usage = raw?.usage_metadata || {};
      trace.spans.push({
        stage: role,
        model: name,
        promptVersion: PROMPTS[role].version,
        ms: Date.now() - start,
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
      });
      if (!schema) return out;
      if (!out.parsed) throw new Error(`${role}: the model did not return valid JSON`);
      return out.parsed;
    } catch (err) {
      lastError = err;
      trace.spans.push({ stage: role, model: name, ms: Date.now() - start, error: err.message.slice(0, 200) });
    }
  }
  throw lastError;
}

// Turn message content (string or parts) into plain text
function textOf(message) {
  const content = message.content;
  return typeof content === "string" ? content : content.map((part) => part.text || "").join("");
}

// ---------- Output schemas of the stages ----------

const CATEGORY = z.enum(tools.CATEGORIES);

const ClassifierSchema = z.object({
  intent: z.enum(["build", "question", "remember", "out_of_scope"]),
  language: z.string().describe("Language of the user's message, e.g. English, Czech, Russian"),
  budgetEUR: z.number().describe("Budget in EUR, 0 if the user did not give one"),
  useCase: z.string(),
  facts: z.array(z.string()).describe("Preferences or facts to remember, empty if none"),
});

const PlanSchema = z.object({
  steps: z.array(z.object({ step: z.string(), tool: z.enum(["search_parts", "check_compatibility", "submit_build"]) })),
  budgetSplit: z.array(z.object({ category: CATEGORY, maxEUR: z.number() })),
  exitCriteria: z.object({
    maxTotalEUR: z.number(),
    requiredCategories: z.array(CATEGORY),
    minRamGB: z.number(),
  }),
});

const VerdictSchema = z.object({
  verdict: z.enum(["complete", "needs_more", "escalate"]),
  score: z.number().describe("1 (bad) to 5 (great)"),
  feedback: z.string(),
});

// ---------- Shared state of the graph ----------

const State = Annotation.Root({
  request: Annotation(),
  history: Annotation(), // episodic memory: last turns of this session as text
  lastBuild: Annotation(), // part ids of the last finished build in this session
  profile: Annotation(), // semantic memory: saved facts about the user
  route: Annotation(), // classifier output
  plan: Annotation(),
  scratchpad: Annotation({ reducer: (a, b) => a.concat(b), default: () => [] }), // all tool observations
  build: Annotation(), // { partIds, reasoning } from submit_build
  check: Annotation(), // result of the automatic checks
  verdict: Annotation(),
  replans: Annotation({ reducer: (a, b) => b, default: () => 0 }),
  advice: Annotation(),
  answer: Annotation(),
  status: Annotation(),
});

function factsText(profile) {
  return profile?.facts?.length ? profile.facts.map((f) => `- ${f.fact}`).join("\n") : "(none)";
}

function buildText(ids) {
  if (!ids?.length) return "(none)";
  return ids.map((id) => tools.getPart(id)).filter(Boolean).map((p) => `${p.category}: ${p.id} ${p.name} ${p.price} EUR`).join("\n");
}

// Stage 1: Classifier - what kind of request is it? Also writes facts to semantic memory.
async function classifier(state, runConfig) {
  const { trace } = runConfig.configurable;
  trace.step("classifier", "reading the request");
  const route = await callLLM(
    "classifier",
    [
      systemFor("classifier"),
      new HumanMessage(
        `Saved facts about the user:\n${factsText(state.profile)}\n\nConversation so far:\n${state.history || "(none)"}\n\n` +
          `Last build:\n${buildText(state.lastBuild)}\n\nNew message: ${state.request}`
      ),
    ],
    { trace, schema: ClassifierSchema }
  );
  for (const fact of route.facts) tools.remember(fact, state.request);
  if (route.facts.length) trace.step("memory", `saved: ${route.facts.join("; ")}`);
  trace.step("classifier", `intent=${route.intent}, budget=${route.budgetEUR || "-"}, use case=${route.useCase || "-"}`);
  return { route, profile: tools.readProfile() };
}

// Stage 2: Planner - a written plan with machine-checkable exit criteria, before any part is chosen
async function planner(state, runConfig) {
  const { trace } = runConfig.configurable;
  trace.step("planner", "writing the plan");
  const plan = await callLLM(
    "planner",
    [
      systemFor("planner"),
      new HumanMessage(
        `Request: ${state.request}\nUse case: ${state.route.useCase}\nBudget: ${state.route.budgetEUR} EUR\n` +
          `Saved facts about the user:\n${factsText(state.profile)}\n\nConversation so far:\n${state.history || "(none)"}\n\n` +
          `Last build:\n${buildText(state.lastBuild)}`
      ),
    ],
    { trace, schema: PlanSchema }
  );
  plan.exitCriteria.maxTotalEUR = state.route.budgetEUR; // the budget is a hard limit, not the model's choice
  trace.step("planner", `${plan.steps.length} steps, must include: ${plan.exitCriteria.requiredCategories.join(", ")}`);
  return { plan };
}

// Stage 3: Builder - the tool loop, constrained by the plan
async function builder(state, runConfig) {
  const { trace } = runConfig.configurable;
  const feedback = state.verdict
    ? `\n\nThe Evaluator rejected your last build:\n${buildText(state.build?.partIds)}\nFeedback: ${state.verdict.feedback}`
    : "";
  const messages = [
    systemFor("builder"),
    new HumanMessage(
      `Plan:\n${JSON.stringify(state.plan, null, 1)}\n\nUse case: ${state.route.useCase}\n` +
        `Saved facts about the user:\n${factsText(state.profile)}${feedback}`
    ),
  ];
  const toolByName = Object.fromEntries(tools.builderTools.map((t) => [t.name, t]));
  const scratchpad = [];
  let build = null;

  for (let i = 0; i < config.maxToolSteps && !build; i++) {
    if (i === config.maxToolSteps - 3) {
      messages.push(new HumanMessage("You are almost out of steps. Pick the parts now, call check_compatibility and then submit_build."));
    }
    const ai = await callLLM("builder", messages, { trace, toolList: tools.builderTools });
    messages.push(ai);
    if (!ai.tool_calls?.length) {
      messages.push(new HumanMessage("Continue with the tools. Finish with check_compatibility and submit_build."));
      continue;
    }
    for (const call of ai.tool_calls) {
      const result = String(await toolByName[call.name].invoke(call.args));
      messages.push(new ToolMessage({ content: result, tool_call_id: call.id, name: call.name }));
      scratchpad.push({ tool: call.name, args: call.args, result: result.slice(0, 300) });
      trace.step("builder", `${call.name}(${JSON.stringify(call.args)})`);
      if (call.name === "submit_build") build = call.args;
    }
  }
  return { build, scratchpad };
}

// Stage 4: Evaluator - automatic checks first (free), then an LLM judge with a rubric
async function evaluator(state, runConfig) {
  const { trace } = runConfig.configurable;
  if (!state.build) {
    trace.step("evaluator", "needs_more: no build was submitted");
    return { verdict: { verdict: "needs_more", score: 1, feedback: "No build was submitted. Follow the plan and call submit_build.", by: "rules" } };
  }
  const check = tools.checkCompatibility(state.build.partIds);
  const exit = state.plan.exitCriteria;
  const problems = [...check.problems];
  if (check.total > exit.maxTotalEUR) problems.push(`Total ${check.total} EUR is over the budget of ${exit.maxTotalEUR} EUR`);
  const missing = exit.requiredCategories.filter((c) => !check.parts.some((p) => p.category === c));
  if (missing.length) problems.push(`Missing required parts: ${missing.join(", ")}`);
  const ram = check.parts.find((p) => p.category === "ram");
  if (exit.minRamGB && ram && ram.capacityGB < exit.minRamGB) problems.push(`RAM is ${ram.capacityGB} GB, the plan needs ${exit.minRamGB} GB`);

  if (problems.length) {
    trace.step("evaluator", `needs_more (automatic checks): ${problems.join("; ")}`);
    return { check, verdict: { verdict: "needs_more", score: 1, feedback: problems.join("; "), by: "rules" } };
  }

  const verdict = await callLLM(
    "evaluator",
    [
      systemFor("evaluator"),
      new HumanMessage(
        `Request: ${state.request}\nUse case: ${state.route.useCase}\nBudget: ${exit.maxTotalEUR} EUR\n` +
          `Saved facts about the user:\n${factsText(state.profile)}\n\nBuild (total ${check.total} EUR):\n` +
          check.parts.map((p) => `${p.category}: ${p.name} ${p.price} EUR (perf=${p.perf ?? "-"}, ${p.capacityGB ? p.capacityGB + " GB" : ""})`).join("\n") +
          `\n\nBuilder's reasoning: ${state.build.reasoning}`
      ),
    ],
    { trace, schema: VerdictSchema }
  );
  verdict.by = "llm-judge";
  trace.step("evaluator", `${verdict.verdict} (score ${verdict.score}/5): ${verdict.feedback}`);
  return { check, verdict };
}

// Stage 5: Replanner - update the plan with the evaluator's feedback (hard cap on replans)
async function replanner(state, runConfig) {
  const { trace } = runConfig.configurable;
  trace.step("replanner", `replan ${state.replans + 1}/${config.maxReplans}`);
  const plan = await callLLM(
    "replanner",
    [
      systemFor("replanner"),
      new HumanMessage(
        `Request: ${state.request}\nOld plan:\n${JSON.stringify(state.plan, null, 1)}\n\n` +
          `Rejected build:\n${buildText(state.build?.partIds)}\n\nEvaluator feedback: ${state.verdict.feedback}`
      ),
    ],
    { trace, schema: PlanSchema }
  );
  plan.exitCriteria.maxTotalEUR = state.route.budgetEUR;
  return { plan, replans: state.replans + 1 };
}

// Question route: a small advisor agent with read-only tools
async function advisor(state, runConfig) {
  const { trace } = runConfig.configurable;
  const messages = [
    systemFor("advisor"),
    new HumanMessage(`Saved facts about the user:\n${factsText(state.profile)}\n\nQuestion (answer in ${state.route.language}): ${state.request}`),
  ];
  const toolByName = Object.fromEntries(tools.advisorTools.map((t) => [t.name, t]));
  for (let i = 0; i < 6; i++) {
    const ai = await callLLM("advisor", messages, { trace, toolList: tools.advisorTools });
    messages.push(ai);
    if (!ai.tool_calls?.length) return { advice: textOf(ai) };
    for (const call of ai.tool_calls) {
      const result = String(await toolByName[call.name].invoke(call.args));
      messages.push(new ToolMessage({ content: result, tool_call_id: call.id, name: call.name }));
      trace.step("advisor", `${call.name}(${JSON.stringify(call.args)})`);
    }
  }
  return { advice: "I could not find a clear answer in the catalog." };
}

// Final stage: Finalizer - one reply for the user
function partsTable(check) {
  const rows = check.parts.map((p) => `${p.category.padEnd(12)} ${p.name.padEnd(46)} ${String(p.price).padStart(5)} EUR`);
  return `${rows.join("\n")}\n${"Total".padEnd(59)} ${String(check.total).padStart(5)} EUR`;
}

async function finalizer(state, runConfig) {
  const { trace } = runConfig.configurable;
  const intent = state.route.intent;
  let status;
  if (intent === "out_of_scope") status = "refused";
  else if (intent === "remember") status = "remembered";
  else if (intent === "question") status = "answered";
  else if (!state.route.budgetEUR) status = "need_budget";
  else status = state.verdict?.verdict === "complete" ? "complete" : "escalated";

  const context = {
    status,
    replyLanguage: state.route.language,
    request: state.request,
    useCase: state.route.useCase,
    budgetEUR: state.route.budgetEUR,
    savedFacts: state.route.facts,
    advisorAnswer: state.advice,
    builderReasoning: state.build?.reasoning,
    evaluatorFeedback: state.verdict?.feedback,
    replans: state.replans,
  };
  if (status === "need_budget") context.note = "Ask the user for a budget in EUR.";
  const ai = await callLLM("finalizer", [systemFor("finalizer"), new HumanMessage(JSON.stringify(context, null, 1))], { trace });
  let answer = textOf(ai).trim();
  if (status === "complete") answer += `\n\n${partsTable(state.check)}`;
  trace.step("finalizer", `status=${status}`);
  return { answer, status };
}

// ---------- The orchestration graph ----------

function afterClassifier(state) {
  const { intent, budgetEUR } = state.route;
  if (intent === "build" && budgetEUR > 0) return "planner";
  if (intent === "question") return "advisor";
  return "finalizer"; // out_of_scope (refusal), remember, or a build without a budget
}

function afterEvaluator(state) {
  if (state.verdict.verdict === "complete") return "finalizer";
  if (state.verdict.verdict === "needs_more" && state.replans < config.maxReplans) return "replanner";
  return "finalizer"; // escalate, or the replan limit is reached
}

const graph = new StateGraph(State)
  .addNode("classifier", classifier)
  .addNode("planner", planner)
  .addNode("builder", builder)
  .addNode("evaluator", evaluator)
  .addNode("replanner", replanner)
  .addNode("advisor", advisor)
  .addNode("finalizer", finalizer)
  .addEdge(START, "classifier")
  .addConditionalEdges("classifier", afterClassifier, ["planner", "advisor", "finalizer"])
  .addEdge("planner", "builder")
  .addEdge("builder", "evaluator")
  .addConditionalEdges("evaluator", afterEvaluator, ["replanner", "finalizer"])
  .addEdge("replanner", "builder")
  .addEdge("advisor", "finalizer")
  .addEdge("finalizer", END)
  .compile();

// ---------- Episodic memory: last turns per session (sliding window) ----------

const sessions = new Map();
function getSession(id) {
  if (!sessions.has(id)) sessions.set(id, { turns: [], lastBuild: null });
  return sessions.get(id);
}

// ---------- Observability: a trace per run, saved to traces/<id>.json ----------

function makeTrace(request, sessionId, onStep) {
  return {
    id: `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`,
    sessionId,
    request,
    spans: [],
    steps: [],
    step(stage, detail) {
      this.steps.push({ stage, detail, at: new Date().toISOString() });
      onStep({ type: "step", stage, detail });
    },
  };
}

function summarize(trace) {
  const ok = trace.spans.filter((s) => !s.error);
  const byStage = {};
  for (const s of ok) {
    byStage[s.stage] ??= { calls: 0, tokens: 0, models: [], promptVersion: s.promptVersion };
    byStage[s.stage].calls += 1;
    if (!byStage[s.stage].models.includes(s.model)) byStage[s.stage].models.push(s.model);
    byStage[s.stage].tokens += s.inputTokens + s.outputTokens;
  }
  return {
    llmCalls: ok.length,
    errors: trace.spans.length - ok.length,
    inputTokens: ok.reduce((n, s) => n + s.inputTokens, 0),
    outputTokens: ok.reduce((n, s) => n + s.outputTokens, 0),
    ms: ok.reduce((n, s) => n + s.ms, 0),
    byStage,
  };
}

// Run the whole team for one user message
async function runTeam(request, sessionId = "default", onStep = () => {}) {
  if (!config.apiKey) throw new Error("GOOGLE_API_KEY is not set. Copy .env.example to .env and add your key");
  const session = getSession(sessionId);
  const trace = makeTrace(request, sessionId, onStep);
  const history = session.turns.map((t) => `User: ${t.user}\nTeam: ${t.team}`).join("\n");

  const final = await graph.invoke(
    { request, history, lastBuild: session.lastBuild, profile: tools.readProfile() },
    { configurable: { trace }, recursionLimit: 40 }
  );

  if (final.status === "complete") session.lastBuild = final.build.partIds;
  session.turns.push({ user: request, team: final.answer.slice(0, 600) });
  session.turns = session.turns.slice(-config.keepTurns);

  const summary = summarize(trace);
  const record = {
    ...trace,
    route: final.route,
    plan: final.plan,
    verdict: final.verdict,
    replans: final.replans,
    status: final.status,
    answer: final.answer,
    summary,
  };
  delete record.step;
  fs.mkdirSync(path.join(__dirname, "traces"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "traces", `${trace.id}.json`), JSON.stringify(record, null, 2));

  return {
    answer: final.answer,
    status: final.status,
    intent: final.route.intent,
    replans: final.replans,
    check: final.check ? { ok: final.check.ok, total: final.check.total, problems: final.check.problems } : null,
    traceId: trace.id,
    summary,
  };
}

// ---------- Evaluation: test requests from evals.json ----------

async function evaluate(onResult = () => {}) {
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, "evals.json"), "utf8"));
  const evalProfile = path.join(__dirname, "data", "eval-profile.json");
  fs.rmSync(evalProfile, { force: true });
  tools.setProfileFile(evalProfile);

  const results = [];
  try {
    for (const [i, c] of cases.entries()) {
      let r = null;
      let error = null;
      try {
        r = await runTeam(c.request, `eval-${Date.now()}-${i}`);
      } catch (err) {
        error = err.message;
      }
      const checks = [];
      if (r) {
        checks.push(["intent", r.intent === c.intent]);
        if (c.status) checks.push(["status", r.status === c.status]);
        if (r.status === "complete") {
          checks.push(["compatible", r.check.ok]);
          checks.push(["budget", r.check.total <= c.budget]);
        }
      }
      const passed = !error && checks.every(([, ok]) => ok);
      const result = {
        request: c.request,
        expected: `${c.intent}${c.status ? " / " + c.status : ""}`,
        got: r ? `${r.intent} / ${r.status}${r.check ? ` (${r.check.total} EUR)` : ""}` : "-",
        replans: r?.replans ?? 0,
        llmCalls: r?.summary.llmCalls ?? 0,
        tokens: r ? r.summary.inputTokens + r.summary.outputTokens : 0,
        failed: checks.filter(([, ok]) => !ok).map(([name]) => name),
        passed,
        error,
      };
      results.push(result);
      onResult(result);
    }
  } finally {
    tools.setProfileFile(path.join(__dirname, "data", "profile.json"));
  }

  const passed = results.filter((r) => r.passed).length;
  const intentOk = results.filter((r) => !r.error && !r.failed.includes("intent")).length;
  return {
    passed,
    total: results.length,
    accuracy: passed / results.length,
    classifierAccuracy: intentOk / results.length,
    avgLlmCalls: results.reduce((n, r) => n + r.llmCalls, 0) / results.length,
    avgTokens: Math.round(results.reduce((n, r) => n + r.tokens, 0) / results.length),
    results,
  };
}

module.exports = { config, ROLE_MODELS, PROMPTS, runTeam, evaluate, readProfile: tools.readProfile, forgetAll: tools.forgetAll };
