const express = require("express");
const path = require("path");
const { runTeam, evaluate, readProfile, forgetAll } = require("./orchestrator");

const app = express();
const PORT = process.env.PORT || 3000;

// Read JSON from requests
app.use(express.json());

// Send our HTML page from the "public" folder
app.use(express.static(path.join(__dirname, "public")));

// Send one event to the page (Server-Sent Events)
function send(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// Start sending live events to the page
function startEvents(res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.flushHeaders();
}

// The page sends a message here; the agents' steps and the answer come back live
app.post("/api/chat", async (req, res) => {
  const message = String(req.body?.message ?? "").trim();
  const sessionId = String(req.body?.sessionId ?? "web");
  if (!message) return res.status(400).json({ error: "Please write a message" });

  startEvents(res);
  try {
    const result = await runTeam(message, sessionId, (step) => send(res, step));
    send(res, { type: "answer", ...result });
  } catch (err) {
    console.error(`Error: ${err.message}`);
    send(res, { type: "error", text: err.message });
  }
  res.end();
});

// Semantic memory: show or delete what the team remembers about the user
app.get("/api/profile", (req, res) => res.json(readProfile()));
app.delete("/api/profile", (req, res) => {
  forgetAll();
  res.json({ facts: [] });
});

// The page runs the evaluation here; each result comes back live
app.post("/api/eval", async (req, res) => {
  startEvents(res);
  try {
    const summary = await evaluate((result) => send(res, { type: "result", ...result }));
    delete summary.results;
    send(res, { type: "summary", ...summary });
  } catch (err) {
    send(res, { type: "error", text: err.message });
  }
  res.end();
});

// Start the server
app.listen(PORT, () => {
  console.log(`PC Build Team is running: http://localhost:${PORT}`);
});
