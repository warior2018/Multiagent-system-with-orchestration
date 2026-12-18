const chat = document.getElementById("chat");
const form = document.getElementById("ask");
const input = form.querySelector("input");
const sendButton = form.querySelector("button");
const stages = document.querySelectorAll(".stage");
let sessionId = `web-${Date.now()}`;

// Add a block of text to the chat
function addToChat(text, className) {
  const element = document.createElement("div");
  element.className = className;
  element.textContent = text;
  chat.append(element);
  chat.scrollTop = chat.scrollHeight;
  return element;
}

// Add one agent step: "[builder] search_parts(...)"
function addStep(stage, detail) {
  const element = addToChat("", "step");
  const name = document.createElement("b");
  name.textContent = `[${stage}] `;
  element.append(name, detail);
}

// Highlight the agent that is working now
function markStage(name) {
  stages.forEach((s) => {
    if (s.classList.contains("active") && s.dataset.stage !== name) s.classList.replace("active", "done");
    if (s.dataset.stage === name) s.classList.add("active");
  });
}

function resetStages() {
  stages.forEach((s) => s.classList.remove("active", "done"));
}

// Send a POST request and call onEvent for every live event from the server
async function postEvents(url, body, onEvent) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error((await response.json()).error || "Something went wrong");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop();
    for (const part of parts) {
      if (part.startsWith("data: ")) onEvent(JSON.parse(part.slice(6)));
    }
  }
}

// Show the saved facts (semantic memory)
async function loadFacts() {
  const profile = await (await fetch("/api/profile")).json();
  const list = document.getElementById("facts");
  list.innerHTML = "";
  for (const f of profile.facts) {
    const item = document.createElement("li");
    item.textContent = `${f.fact} (saved ${new Date(f.savedAt).toLocaleString()})`;
    list.append(item);
  }
  if (!profile.facts.length) list.innerHTML = "<li>Nothing yet</li>";
}

// Send a message to the team and show the steps and the answer
async function sendMessage(message) {
  addToChat(message, "msg user");
  sendButton.disabled = true;
  resetStages();
  try {
    await postEvents("/api/chat", { message, sessionId }, (event) => {
      if (event.type === "step") {
        markStage(event.stage);
        addStep(event.stage, event.detail);
      }
      if (event.type === "answer") {
        markStage("");
        addToChat(event.answer, "msg bot");
        const s = event.summary;
        addToChat(`${event.status} · ${s.llmCalls} model calls · ${s.inputTokens + s.outputTokens} tokens · replans: ${event.replans} · trace ${event.traceId}`, "meta");
      }
      if (event.type === "error") addToChat(`Error: ${event.text}`, "msg bot error");
    });
  } catch (err) {
    addToChat(`Error: ${err.message}`, "msg bot error");
  } finally {
    sendButton.disabled = false;
    input.focus();
    loadFacts();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = input.value.trim();
  input.value = "";
  if (message) sendMessage(message);
});

// Example buttons: send the text, or start a new chat (new session = empty conversation memory)
document.querySelectorAll(".examples button").forEach((button) => {
  button.addEventListener("click", () => {
    if (button.textContent === "New chat") {
      sessionId = `web-${Date.now()}`;
      chat.innerHTML = "";
      resetStages();
    } else {
      sendMessage(button.textContent);
    }
  });
});

document.getElementById("forget").addEventListener("click", async () => {
  await fetch("/api/profile", { method: "DELETE" });
  loadFacts();
});

// Run the evaluation and fill the table row by row
document.getElementById("eval").addEventListener("click", async (event) => {
  const button = event.target;
  const table = document.getElementById("eval-table");
  const summary = document.getElementById("eval-summary");
  button.disabled = true;
  table.innerHTML = "";
  summary.textContent = "Running... (each request takes about a minute on the free Gemini tier)";
  try {
    await postEvents("/api/eval", {}, (e) => {
      if (e.type === "result") {
        const row = table.insertRow();
        const status = row.insertCell();
        status.textContent = e.passed ? "PASS" : "FAIL";
        status.className = e.passed ? "pass" : "fail";
        row.insertCell().textContent = e.request;
        row.insertCell().textContent = `expected: ${e.expected}\ngot: ${e.got}${e.error ? `\nerror: ${e.error}` : ""}`;
        row.insertCell().textContent = `${e.llmCalls} calls, replans ${e.replans}`;
      }
      if (e.type === "summary") {
        summary.textContent = `Passed ${e.passed}/${e.total} (${(e.accuracy * 100).toFixed(1)}%) · classifier accuracy ${(e.classifierAccuracy * 100).toFixed(1)}% · ${e.avgLlmCalls.toFixed(1)} calls per request`;
      }
      if (e.type === "error") summary.textContent = `Error: ${e.text}`;
    });
  } catch (err) {
    summary.textContent = `Error: ${err.message}`;
  } finally {
    button.disabled = false;
  }
});

loadFacts();
