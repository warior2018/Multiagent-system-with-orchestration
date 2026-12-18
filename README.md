# PC Build Team

Picking parts for a PC is a good job for a small team. One person checks that everything fits together, another
keeps an eye on the budget, and someone has to say "this is a bad build, try again". So I built that team out of AI agents.

You write something like *"gaming PC for 1080p, budget 900 EUR"*. The agents pick parts from a catalog, check them,
argue a little, and give you a finished build with a short explanation.

## How the team works
An orchestrator (a LangGraph.js graph in `orchestrator.js`) passes the work from one agent to the next:

```
classifier ─┬─ build ──> planner ─> builder ─> evaluator ─┬─ complete ──────────> finalizer
            │                         ^                    ├─ needs_more (≤2) ──> replanner ─> builder
            ├─ question ─> advisor ───┼────────────────────┴─ escalate / limit ─> finalizer
            └─ remember / out of scope ──────────────────────────────────────────> finalizer
```

- **Classifier** reads the message. Is it a build, a question, a preference to remember, or something off topic like pizza?
  It also finds the budget (it can convert "30 000 Kč" to EUR) and the language.
- **Planner** writes a plan before any part is chosen: what to look for first, how much to spend on each part,
  and the rules the build must pass.
- **Builder** does the real work with tools: `search_parts`, `check_compatibility` and `submit_build`.
- **Evaluator** checks the result. Simple things are checked by code: sockets, RAM type, GPU length, power supply and budget.
  Then a stronger model judges if the build actually makes sense for the user.
- **Replanner** fixes the plan when the evaluator says "not good enough". It can try at most 2 times.
  After that the team gives up honestly instead of looping forever.
- **Advisor** answers short questions, and **Finalizer** writes the reply in the user's language.

Simple stages use a cheap, fast model (`gemini-flash-lite-latest`). The planner, evaluator and replanner use a stronger one
(`gemini-3.5-flash`). So the builder is checked by a different model and doesn't just agree with itself.

## Memory
- **Role cards** (`prompts/*.md`): every agent has its own instructions, plus `shared-context.md`, which all of them read.
  Each file has a version number, so I can see which prompt version produced which result.
- **Conversation**: the team remembers the last 6 messages and the last build, so "make it 100 EUR cheaper" works.
- **User facts**: if you say "I like NVIDIA", it is saved in `data/profile.json` with the time and the message it came from.
  You can see and delete it (`/forget` in the terminal, "Forget everything" on the page).

Every run also writes a trace to `traces/`. It shows which agent ran, with which model and prompt version,
how long it took and how many tokens it used.

## Setup
```bash
git clone https://github.com/warior2018/Multiagent-system-with-orchestration.git
cd Multiagent-system-with-orchestration
npm install
cp .env.example .env
```
Put your free Gemini key from https://aistudio.google.com into `.env` as `GOOGLE_API_KEY`.

## Run
```bash
npm start                    # web page on http://localhost:3000
node app.js "Gaming PC for 1080p, budget 900 EUR"
node app.js                  # chat in the terminal
npm run eval                 # run the 8 test requests
```
One build takes 1-3 minutes. That's because the free Gemini tier allows only about 15 requests per minute
and a build needs around 10-18 model calls.

## A real run
This is the most interesting case, because the first build was rejected:

```
[classifier] intent=build, budget=900, use case=1080p gaming
[planner] 9 steps, must include: cpu, motherboard, ram, gpu, storage, psu, case
[builder] search_parts({"category":"gpu","maxPrice":380})
...
[builder] submit_build(cpu-r5-5600, mb-b550m, ram-d4-16, ssd-1tb, gpu-rx6600, psu-450, case-matx)
[evaluator] needs_more (score 3/5): The build is very functional and compatible, but it leaves over 300 EUR
            of the 900 EUR budget unused. For a 900 EUR gaming PC, we should upgrade the GPU and CPU or move to an AM5 platform ...
[replanner] replan 1/2
[builder] search_parts({"category":"gpu","maxPrice":450})
...
[builder] check_compatibility(cpu-r5-7600, mb-a620m, ram-d5-32, ssd-1tb, gpu-rx9060xt, psu-650, case-atx)
[builder] check_compatibility(cpu-r5-7600, mb-a620m, ram-d5-16, ssd-1tb, gpu-rx9060xt, psu-650, case-atx)
[builder] check_compatibility(cpu-r5-7600, mb-a620m, ram-d5-16, ssd-1tb, gpu-rtx5060, psu-650, case-atx)
[builder] submit_build(...)
[evaluator] complete (score 5/5): Great build for 1080p gaming within the 900 EUR budget. AM5 platform ensures
            good upgradeability, and the balance between CPU and GPU is solid.
[finalizer] status=complete

This AM5-based gaming build delivers fantastic 1080p performance while staying right within your 900 EUR budget.
It pairs a capable processor and modern DDR5 memory with a dedicated graphics card to ensure smooth framerates
in your favourite games. Plus, the platform offers great future upgradeability whenever you need a boost.

cpu          AMD Ryzen 5 7600                                 185 EUR
motherboard  ASRock A620M-HDV/M.2+                             85 EUR
ram          Kingston FURY Beast 16GB (2x8) DDR5-5600          55 EUR
storage      WD Blue SN5000 1TB NVMe                           65 EUR
gpu          NVIDIA GeForce RTX 5060 8GB                      300 EUR
psu          Corsair RM650e 650W Gold                          85 EUR
case         Phanteks XT Pro (ATX)                             75 EUR
Total                                                         850 EUR
```
The first build was cheap and fine, but it wasted a third of the budget. The evaluator sent it back.
On the second try the builder moved to a newer platform and checked three versions before submitting.

## Evaluation
`npm run eval` runs 8 requests from `evals.json`. For each one it checks that the classifier picked the right route
and that the team ended in the right state. For builds it also checks that the parts are compatible and within budget.
The impossible request (an RTX 5080 for 600 EUR) is supposed to fail. The team should say so instead of inventing something.

```
PASS  Build me a gaming PC for 1080p, budget 900 EUR             complete, 850 EUR of 900, 1 replan
PASS  I need a quiet office PC for Excel and Zoom calls, ...     complete, 335 EUR of 450
PASS  Video editing workstation for 1600 EUR, I prefer AMD       complete, 1425 EUR of 1600, 1 replan
PASS  Chci herní PC na 1440p za 30 000 Kč                        complete, 1190 EUR of 1200, 1 replan (answer in Czech)
PASS  A 4K gaming PC with an RTX 5080 for 600 EUR                escalated (honest "can't do it")
PASS  Does the Ryzen 5 7600 work with DDR4 memory boards?        answered
PASS  Remember that I play mostly at 1440p and I like NVIDIA     remembered
PASS  What is the best pizza place in Prague?                    refused

Passed: 8/8 (100.0%)
Classifier accuracy: 100.0%
Average per request: 9.4 model calls, 16619 tokens
```

Two things I learned while testing:
- In an earlier run some English answers came back in German. The finalizer only saw a JSON summary and guessed the language.
  Now the classifier detects the language and passes it on (prompt version 2). In the run above all answers match the user's language.
- `gemini-flash-latest` needed about 2 minutes per call that day, so the strong model is now `gemini-3.5-flash`,
  with a 45-second timeout and a fallback to the cheap model.

Parts and prices in `data/parts.json` are sample data I made for this project.
