# Strategies

**Status: BUILT** (2026-09-10). Layer 5 of `docs/design/layers.md`.
Depends on Roles.

A strategy is an execution shape over role slots.

## What a strategy is, and what it is not

It says **how** work is done: one call, a cascade from cheap to dear,
several candidates and a judge, explore then extract then patch.

It says nothing about **who** does it. A strategy that names a model is
broken, because every agent using it silently becomes tied to that vendor,
which is the thing roles exist to prevent.

That is enforced three times over, because the failure is silent:

1. `strategyModelViolations()` rejects a model key, a provider id, or a
   model-shaped value anywhere in the shape, and a role slot that is
   really a model name.
2. Tests assert every built-in is clean and that each disguise is caught.
3. The `strategies` table carries a CHECK constraint, so a direct write
   cannot smuggle one in either.

## The built-ins

| Key | Shape | Slots |
|-----|-------|-------|
| `single` | One call | `principal` |
| `cascade` | Cheap drafts, verifier checks, only a failure escalates | `drafter`, `verifier`, `principal` |
| `best_of_n` | N attempts, a judge picks | `principal`, `verifier` |
| `panel` | Three roles answer, a judge writes one complete answer from what they say | three panelists; `judge` optional (else `principal`, else the organization's default routing) |
| `explore_extract_patch` (experimental) | Explore in parallel, compress to a brief, act on the brief | `explorer`, `summariser`, `principal`, `verifier` |

## Compiling

A strategy plus role bindings compiles to the pipeline the engine already
runs: `input`, `parallel`, `llm_call`, `extract_context`, `verify`,
`condition`, `merge`, `output`.

**The engine does not change shape for strategies.** If a strategy needs
an executor change, the compiler is wrong. That constraint is what keeps
this layer from becoming a second execution model.

Compiled nodes carry `roleKey`, never a model, so a compiled graph is
exactly as portable as the strategy that produced it.

### Workflow agents, and the autonomous counterpart

This layer's strategies, the roles table and the orchestrator apply to
workflow agents: a strategy here compiles to a graph. An autonomous agent
has no graph. Its multi-model shape is its **models** — roles (main,
drafter, checker, panelists, a judge, explorers, a summariser, teammates)
and one of the same five strategy shapes — stored on the agent and applied by the
ReAct loop to each of its steps; see `docs/autonomous-models.md`. So
`PUT /agents/:id/execution` still refuses a strategy or an enabled
orchestrator on an autonomous agent with `STRATEGY_WORKFLOW_ONLY` (400),
pointing at the agent's Models section instead. Clearing a leftover
choice is still accepted.

### A check is a branch

A `verify` step's `next` is its **failure** path, and the compiler emits
it as one: the check feeds a `condition` node reading its verdict, whose
false handle goes to the escalation and whose true handle goes straight to
the output. The engine already skips whatever hangs off the untaken
handle, so a passing check costs nothing past the check.

That branch is the whole of cascade. Compiled as an ordinary edge, the
escalation ran on every request — the expensive role was paid for each
time, and being the only leaf, its answer was the result even when the
draft had been fine.

An unreadable verdict takes the false handle, so "we could not tell"
escalates rather than passing an unchecked draft.

Because a condition branches exactly two ways, a verify step with a
failure path needs exactly one step to escalate to, and cannot itself be
replicated by a fan-out. Both are refused at compile time rather than
compiled into a graph the validator would reject later.

These checks belong to the strategy, and they escalate as designed. They
are not the agent's own final-answer check (`agentConfig.verify`), which
by default only reports its verdict on the finished answer and sends it
back for fixes only when the agent turns `revise` on
(`docs/autonomous-models.md`).

### What a check checks with

A `verify` node runs a panel of refute-only checkers, and a checker needs
a model. The strategy names a slot, so the compiled checker names the role
bound to that slot — the same answer `llm_call` and a judged `merge` give.
A checker list written into the step's params wins, for a shape that wants
to pin its own panel.

### What a call is asked

A compiled `call` step is an `llm_call` node, and an `llm_call` node
with no prompt fails before it reaches a model. The compiler writes one:
the request, read from `{{input.message}}` (where every chat surface and
both compat APIs put it, and where the engine and the orchestrator read it
from), followed by the output of each step that feeds this one — so the
step after an extraction reads the brief, and an escalation reads why the
check failed. A `parallel` feeder adds nothing; a replicated feeder
(`rollout#2`) is not a template path and is left out. A shape can write
its own `userPromptTemplate` into the step's params, which wins.

### Optional slots: the panel's judge

A step may name its slot as optional by listing `fallbackSlots`: when the
agent has no role for the slot, the first fallback it does have a role for
stands in, and with none the compiled node names no role and takes the
organization's default routing policy, like any model node that names
neither a role nor a provider. `describe()` lists these as
`optionalRoleSlots`, and the picker shows them as "judge (optional)".

The panel's `consensus` merge is the one built-in case: slot `judge`,
falling back to `principal`. A panel with none of the three -- no judge
role, no principal role, no default routing -- would pay for every
panelist and then fail at the judge, so `PUT /agents/:id/execution`
refuses to choose it (`STRATEGY_ROLE_MISSING`, 400) with the message
"Panel needs a judge to write one answer from what the panelists said. Add
a judge role (a principal role also works), or set a default routing
policy for your organization." The readiness check reads a judged merge's
model the way it reads an `llm_call`'s, so a judge role removed later
shows up there as `Judge on "consensus" needs a provider or routing
policy`.

### Who caught what: credits backed by quotes

An autonomous panel's judge also lists each finding of its answer and the
reviewers that made it. The judge's credits are only a starting point: a
judge writing a long memo misses reviewers who did make a point. So once
the list is in, one cheap call per reviewer (the cheapest model your
organization can route to that holds the answer, a step of its own named
"Attribution check" with its cost) reads that reviewer's whole answer
against the whole list and returns, for each finding, a short quote copied
from the answer, "not raised", or "unsure". Every quote, the judge's and
these, is checked before the run view shows a mark
(`strategies/attribution.ts`):

- the quote is in that reviewer's full answer (case, quote marks, markdown
  and spacing set aside; a quote of six or more words may differ by one
  word in ten);
- every figure and abbreviation the finding names (EUR 17,100, 12 months,
  DPA) is in the quote, so a figure one reviewer worked out is not
  credited to the others;
- a finding that something is missing has a quote that says so, in words
  or by asking to add it ("Add a DPA as a schedule" does; "they will
  likely accept a standard DPA" and "every sub-processor is bound by a
  data processing agreement" do not);
- when the finding names a clause, the reviewer's answer mentions it.

The credits that pass go to the judge's model in one more call, which
answers yes or no for each: does the quote state the finding, or only
touch the same subject? A no drops the credit. A check that fails leaves
the credit unconfirmed: shown as "?". A finding with no credit left is
dropped. "Only X caught this" shows only when every other reviewer was
checked and did not make the point (its reader said "not raised", its
quote failed the checks, or the yes/no call said no); an "unsure" or a
failed reader means no "only". Where the answer claims "all three
reviewers" for a clause fewer answers mention, the phrase is replaced by
the names of those that do, never by "only"; a claim of agreement on
everything ("agreed on every major risk") is taken out; other claims that
go further than the answers are listed under the comparison (`memoNotes`).

The run view shows at most eight findings, the ones a single reviewer
caught first, then the must-change ones (`priority: "high"`), with "Show
all" for the rest. Opening a finding shows the quotes.

### What a compiled strategy answers with

An output node with no mapping answers with every node's output keyed by
node id: the draft, the verdict, each candidate and the judge's pick as
one JSON object. Nobody asking a strategy a question wants that, so the
compiler gives the output node a `source`:

| Strategy | `source` | The answer |
|---|---|---|
| `single` | `nodes.answer.output` | the principal's reply |
| `cascade` | `[nodes.escalate.output, nodes.draft.output]` | the escalation when the check failed, else the draft it passed |
| `best_of_n` | `nodes.judge.output` | the candidate the judge picked |
| `panel` | `nodes.consensus.output.answer` | the answer the judge wrote |
| `explore_extract_patch` | `nodes.patch.output` | the patched reply, not the verdict |

The rule, for any shape: the answer is what the last step that writes one
produced -- a call's text, a best-of-n pick, a consensus answer. A check
writes none, so a check that ends a shape answers with what it checked. A
check with a failure path answers two ways, listed escalation first; the
output node takes the first path a step that ran produced (a skipped step
has no output). A shape that ends on more than one step, or on a
replicated one, has no single answer and keeps the map.

The list form of `source` is an output-node feature, not a strategy one:
a hand-drawn graph with a branch can name its answer the same way. The
answer is the same on every surface that runs a workflow agent: the run
record, Try it, the OpenAI-compatible API and a gateway's invoke.
`src/modules/agents/__tests__/strategy-final-answer.spec.ts` runs each
strategy through the real engine and reads the answer back from each.

### Fan-out happens at compile time

A `parallel` step with `n` means "run what comes next n times over", and
the compiler makes that real by emitting n copies of each of the step's
**immediate** targets. Everything past those targets converges.

That rule is deliberately one step wide, because it is what both fan-out
shapes want: `best_of_n` becomes three candidates into one judge, and
`explore_extract_patch` becomes three rollouts into one extraction. If the
extraction replicated too, the strategy would defeat itself — its whole
point is one compression read by the expensive role instead of three
transcripts.

The copies are `<step>#1`, `<step>#2`, … and each carries
`strategyBranch`. They all name the same role: fan-out is n attempts on
one slot, not n different models.

Two shapes are refused rather than compiled into something surprising: a
replicated target that is also reached from another step (there would be
no telling which copy the other step feeds), and a `parallel` step whose
target is itself `parallel` — nested fan-out is not compiled, so give the
inner step its own `n`.

The engine's `parallel` node is a pass-through by design. It is the join
marker and the place a hand-drawn graph forks; it does not multiply
anything, which is exactly why the multiplication has to be compiled.

### The judged merges

`merge` with `best_of_n` or `consensus` needs a model to judge with, and
it takes one the same way an `llm_call` node does: the node's `roleKey`,
then a pinned `providerId`, then a routing policy, then the
organization's default. `judgeConfig` still pins a provider for a
hand-drawn graph.

`best_of_n` with one incoming branch returns it without paying for a
judging call — there is nothing to choose between.

`consensus` asks the judge for two things: how many branches agree on the
substance, and one complete answer written from them -- what they agree
on and what any of them raises that the others do not contradict, at the
length and in the form the question asks for, never cut down to a verdict
(`strategies/judging.ts`). A judge with instructions of its own is told
to follow them on how to combine the answers. It replies with an
`AGREEING: <n>` line and the answer under it (the older
`{"agreeing": n, "answer": "..."}` reply is still read). It outputs

```json
{ "answer": "...", "agreement": 0.67, "consensusReached": true, "threshold": 0.5, "responses": 3 }
```

so a downstream `condition` node can branch on disagreement. That is what
`consensusThreshold` applies to. When the judge does not answer in the
asked-for shape, the answer is kept and `agreement` is `undefined` —
`consensusReached` is then false, because "we could not tell" must not
read as "they agreed".

## Eject

Ejecting turns a strategy into an ordinary editable graph. It is
"compile, then save the result", and compilation is deterministic, which
is what makes it safe: an ejected graph cannot behave differently from the
strategy it came from, because it *is* what the strategy would have run.

`POST /agents/:agentId/execution/eject` compiles the agent's **standing**
strategy — the one on its execution settings, not whatever an orchestrator
might pick for a particular request — writes the result to the agent's
pipeline, and clears `strategyKey`. Compiled nodes carry a `roleKey` and
never a model, so ejecting pins nothing: routing still fills each role at
run time.

Two refusals, both 4xx with a code:

- `PIPELINE_NOT_EMPTY` (409) when the agent already has a graph.
  Overwriting one somebody drew by hand is not recoverable from that
  screen, so it is refused rather than done quietly.
- `STRATEGY_NOT_COMPILABLE` (400) when the agent runs no strategy, when
  the strategy named on it no longer exists, or when a role slot the
  shape needs is unbound — the message names the missing slots.

The UI offers this as "Eject to an editable graph" on the Execution tab,
and lands you in the builder afterwards, because the agent you now have
is not the one the tab was describing.

## extract_context

Its own step, with its own cost, on purpose.

It reads prior rollout transcripts plus the task, makes one call on a role
slot, and puts a small structured brief into run context:

```json
{ "relevantFiles": [], "symbols": [], "callers": [], "tests": [], "notes": "" }
```

Explore-extract-patch exists so that the expensive role can read a brief
instead of every transcript. Whether that is *cheaper* is a separate
question, and the answer depends on your workload — see "Experimental"
below. Keeping extraction as its own step is what makes the question
answerable at all: fold it into a neighbouring step and the compression
cost disappears into someone else's line item, and then nobody can tell
whether the strategy was worth running.

The brief is schema-validated. A missing key is an error, **not** an empty
array: an empty brief reads as "nothing relevant was found" and would send
the expensive role in blind. Fences and surrounding prose are tolerated,
because models produce them and failing on that would be flaky for a
reason unrelated to the work.

A brief that does not validate fails the node, with the code
`EXTRACTED_CONTEXT_INVALID` and the model's raw answer attached. Falling
back to passing the transcripts through instead would look like a cheap
extraction on the cost line while handing the expensive role exactly the
context the step existed to spare it.

As a node in a hand-drawn graph, `extract_context` takes the same
provider, role and routing fields as `llm_call` — it goes through the same
call path, so a role is filled once for the run and a routed call is
attributed the same way — plus:

| field | default |
|---|---|
| `task` | the run input |
| `sources` | the outputs of the nodes with edges into this one |
| `instruction` | the built-in extraction instruction |

`task` and `sources` are template-resolved when given as strings. With no
`sources` and nothing upstream, the node fails rather than calling a model
with nothing to compress.

## Cost and latency bands

`describe()` gives a picker what it needs: the slots a shape requires and
coarse cost and latency bands. The bands are coarse deliberately. A
precise number would be a lie, because the cost depends on which models
fill the slots and this layer does not know that.

## Experimental: explore-extract-patch

`explore_extract_patch` is offered, and it is **not** claimed to save
money. The picker badges it experimental for that reason.

The arithmetic only works when two things hold at once:

1. the exploring model is roughly an order of magnitude cheaper than the
   principal, and
2. the principal call stays a single generation over a prepared brief,
   rather than running its own loop anyway.

Break either and it costs more than a single call. A small price ratio
means the rollouts are not free relative to what they save. A brief that
balloons the input hands the expensive model more tokens, not fewer. And
a principal that re-explores on its own has been paid for twice.

The published evidence does not settle it either. SWE-Bench Pro, the
benchmark this shape is usually argued from, is roughly 30% broken, and
its verifier runs about 8% false positives and 24% false negatives, so a
reported delta of a few points is inside the noise. Separately, models
that fail together fail on the same items: the co-failure floor caps how
much any multi-model shape can add, and `docs/routing.md` describes how
we measure that rather than assuming it away.

So what almyty ships here is the machinery and the measurement, not a
promise. Run it against your own traffic, read the all-model failure rate, and
keep it only if your numbers say so.
