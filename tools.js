const fs = require("fs");
const path = require("path");
const { tool } = require("@langchain/core/tools");
const { z } = require("zod");

const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "parts.json"), "utf8"));
const CATEGORIES = ["cpu", "motherboard", "ram", "gpu", "storage", "psu", "case", "cooler"];
let profileFile = path.join(__dirname, "data", "profile.json");

// ---------- Parts catalog ----------

function getPart(id) {
  return CATALOG.find((p) => p.id === id);
}

// Short one-line description of a part for the model
function describe(p) {
  const extra = Object.entries(p)
    .filter(([k]) => !["id", "category", "name", "price"].includes(k))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("/") : v}`)
    .join(", ");
  return `${p.id} | ${p.name} | ${p.price} EUR | ${extra}`;
}

// Search parts by category and filters, best value first
function searchParts({ category, maxPrice, socket, ramType, formFactor, brand, minCapacityGB }) {
  let parts = CATALOG.filter((p) => p.category === category);
  if (maxPrice) parts = parts.filter((p) => p.price <= maxPrice);
  if (socket) parts = parts.filter((p) => !p.socket || p.socket === socket || p.sockets?.includes(socket));
  if (ramType) parts = parts.filter((p) => !p.ramType || p.ramType === ramType);
  if (formFactor) parts = parts.filter((p) => (p.formFactor ? p.formFactor === formFactor : !p.supports || p.supports.includes(formFactor)));
  if (brand) parts = parts.filter((p) => !p.brand || p.brand.toLowerCase() === brand.toLowerCase());
  if (minCapacityGB) parts = parts.filter((p) => !p.capacityGB || p.capacityGB >= minCapacityGB);
  return parts.sort((a, b) => a.price - b.price);
}

// Power the build needs: CPU + GPU + 100 W for the rest, plus 30% headroom
function neededWatts(parts) {
  const cpu = parts.find((p) => p.category === "cpu");
  const gpu = parts.find((p) => p.category === "gpu");
  return Math.round(((cpu?.tdp || 0) + (gpu?.tdp || 0) + 100) * 1.3);
}

// Check that the parts work together. Returns a list of problems (empty = OK)
function checkCompatibility(ids) {
  const problems = [];
  const parts = [];
  for (const id of ids) {
    const p = getPart(id);
    if (p) parts.push(p);
    else problems.push(`Unknown part id "${id}"`);
  }
  const one = (c) => parts.find((p) => p.category === c);
  const cpu = one("cpu"), mb = one("motherboard"), ram = one("ram"), gpu = one("gpu");
  const psu = one("psu"), pcCase = one("case"), cooler = one("cooler");

  for (const c of CATEGORIES) {
    if (parts.filter((p) => p.category === c).length > 1) problems.push(`More than one ${c}`);
  }
  if (cpu && mb && cpu.socket !== mb.socket) problems.push(`CPU socket ${cpu.socket} does not fit motherboard socket ${mb.socket}`);
  if (ram && mb && ram.ramType !== mb.ramType) problems.push(`RAM is ${ram.ramType} but the motherboard needs ${mb.ramType}`);
  if (mb && pcCase && !pcCase.supports.includes(mb.formFactor)) problems.push(`Case ${pcCase.name} does not fit a ${mb.formFactor} motherboard`);
  if (gpu && pcCase && gpu.lengthMm > pcCase.maxGpuLengthMm) problems.push(`GPU is ${gpu.lengthMm} mm, case fits only ${pcCase.maxGpuLengthMm} mm`);
  if (cpu && !cpu.includesCooler && !cooler) problems.push(`${cpu.name} has no box cooler: add a cooler`);
  if (cpu && cooler && !cooler.sockets.includes(cpu.socket)) problems.push(`Cooler does not support socket ${cpu.socket}`);
  if (cpu && !gpu && !cpu.igpu) problems.push(`${cpu.name} has no integrated graphics: add a GPU`);
  if (psu && psu.watts < neededWatts(parts)) problems.push(`PSU ${psu.watts} W is too weak, need at least ${neededWatts(parts)} W`);

  const total = parts.reduce((sum, p) => sum + p.price, 0);
  return { ok: problems.length === 0, problems, total, neededWatts: neededWatts(parts), parts };
}

// ---------- Semantic memory: user profile (facts the user asked us to remember) ----------

function setProfileFile(file) {
  profileFile = file;
}

function readProfile() {
  if (!fs.existsSync(profileFile)) return { facts: [] };
  return JSON.parse(fs.readFileSync(profileFile, "utf8"));
}

// Save one fact with provenance (when and from which message)
function remember(fact, source) {
  const profile = readProfile();
  if (profile.facts.some((f) => f.fact.toLowerCase() === fact.toLowerCase())) return profile;
  profile.facts.push({ fact, source, savedAt: new Date().toISOString() });
  fs.mkdirSync(path.dirname(profileFile), { recursive: true });
  fs.writeFileSync(profileFile, JSON.stringify(profile, null, 2));
  return profile;
}

// Delete everything we know about the user (delete-on-request)
function forgetAll() {
  fs.rmSync(profileFile, { force: true });
}

// ---------- Tools for the Builder agent (tool loop) ----------

const searchPartsTool = tool(
  async (args) => {
    const found = searchParts(args);
    return found.length ? found.map(describe).join("\n") : "Nothing found. Try a higher maxPrice or fewer filters.";
  },
  {
    name: "search_parts",
    description: "Search the parts catalog. Returns matching parts, cheapest first, with their specs.",
    schema: z.object({
      category: z.enum(CATEGORIES),
      maxPrice: z.number().optional().describe("Max price of this part in EUR"),
      socket: z.string().optional().describe("CPU socket, e.g. AM5 or LGA1700 (cpu, motherboard, cooler)"),
      ramType: z.string().optional().describe("DDR4 or DDR5 (motherboard, ram)"),
      formFactor: z.string().optional().describe("ATX, mATX or ITX (motherboard, case)"),
      brand: z.string().optional().describe("AMD, Intel or NVIDIA (cpu, gpu)"),
      minCapacityGB: z.number().optional().describe("Minimum capacity in GB (ram, storage)"),
    }),
  }
);

const checkCompatibilityTool = tool(
  async ({ partIds }) => {
    const r = checkCompatibility(partIds);
    return JSON.stringify({ ok: r.ok, problems: r.problems, totalEUR: r.total, neededPsuWatts: r.neededWatts });
  },
  {
    name: "check_compatibility",
    description: "Check that a list of parts works together (socket, RAM type, size, power) and get the total price.",
    schema: z.object({ partIds: z.array(z.string()).describe("Part ids from search_parts") }),
  }
);

const submitBuildTool = tool(
  async ({ partIds }) => `Build with ${partIds.length} parts submitted for review.`,
  {
    name: "submit_build",
    description: "Submit the final build for review. Call it once, when check_compatibility says ok and the total is within budget.",
    schema: z.object({
      partIds: z.array(z.string()),
      reasoning: z.string().describe("One or two sentences: why these parts fit the user's needs"),
    }),
  }
);

const builderTools = [searchPartsTool, checkCompatibilityTool, submitBuildTool];
const advisorTools = [searchPartsTool, checkCompatibilityTool];

module.exports = {
  CATALOG,
  CATEGORIES,
  getPart,
  checkCompatibility,
  readProfile,
  remember,
  forgetAll,
  setProfileFile,
  builderTools,
  advisorTools,
};
