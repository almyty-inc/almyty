# @almyty/n8n-nodes-almyty

Run an almyty agent from an n8n workflow. Pass it input from an earlier node, choose the agent, and use its result or current run status in the next step.

## Install

In n8n, open **Settings → Community nodes**, choose **Install**, and enter:

```
@almyty/n8n-nodes-almyty
```

Self-hosted n8n without the settings page can install it from the n8n user
folder instead:

```bash
cd ~/.n8n/nodes
npm install @almyty/n8n-nodes-almyty
```

Restart n8n afterwards. The node shows up as **almyty** in the node panel.

## Credentials

Create an **almyty API** credential:

| Field    | What to put in it |
|----------|-------------------|
| Base URL | `https://api.almyty.com`. Change it only if you run almyty yourself, then use your own API address. |
| API Key  | An API key from almyty: **Settings → API keys → Create**. The key works in the organization it was created in, so create it in the organization whose agents you want to run. |
| App URL  | Optional. Where people open almyty in the browser, used for links to runs. Left empty, it is worked out from the base URL (`api.almyty.com` becomes `app.almyty.com`). |

n8n checks the key when you save the credential by listing your agents.

## Usage

The node has one action, **Run agent**.

| Field                     | What it does |
|---------------------------|--------------|
| Agent                     | The agent to run, picked from your organization's agents. |
| Input type                | **Text** (the default): one text, what you ask the agent to do. **Fields** or **JSON**: named values the agent's steps can read one by one; see [Send fields instead of text](#send-fields-instead-of-text). |
| Input                     | Shown for Text. What you ask the agent to do. Use an expression to pass data from earlier steps. |
| Fields / JSON             | Shown for Fields or JSON. A list of names and values, or one JSON object whose keys are the names. |
| Wait for result           | On (the default): wait for the agent's answer. Off: start the agent and carry on straight away. Workflow agents always answer in one call; this applies to autonomous agents. |
| If the run needs a person | Shown while Wait for result is on. What the step does when an autonomous agent stops for an approval or for more input. **Return the status now** (the default) ends the step at once with the waiting status and a link to the run. **Keep waiting** keeps checking the run while someone approves or answers in almyty, and returns the answer once the run completes. **Resume a Wait Node** ends the step at once and has almyty send the result to a Wait node after it when the run ends, so the workflow pauses in n8n meanwhile; see [Pause the workflow with a Wait node](#pause-the-workflow-with-a-wait-node). |
| Max wait                  | How long this step waits for the answer, in seconds (default 300, at most 86400, which is 24 hours). For a workflow agent, the time limit on its one call. The limit only stops the waiting: the run may carry on in almyty, and running the node again starts a new run. |

### What comes out

**Finished:**

```json
{
  "runId": "38561140-581b-4024-936b-8feec08ba9c7",
  "status": "completed",
  "output": "The capital of Croatia is Zagreb.",
  "cost": 0.001438,
  "durationMs": 764
}
```

`cost` is in US dollars and `durationMs` in milliseconds. Either is `null`
when almyty did not record it.

**Wait for result off:** the run as it stands right after it started. Usually
that is the status `running` with the run ID and `runUrl`; look the run up in
almyty later. A run that has already finished comes back finished, and one
that has already failed fails the step, as below.

**Waiting for someone:** when the agent stops to ask for an approval or for
more input, the step does not fail. With **If the run needs a person** set to
**Return the status now**, you get the status (`waiting_approval` or
`waiting_input`), the run ID, and `runUrl`, a link to the run in almyty
where someone can approve or answer.

With **Keep waiting**, the step checks the run every 10 seconds while it
waits for the person, and comes back when the run ends: with the answer when
it completes, as a failed step when it fails or is cancelled. If Max wait runs
out first, you get the waiting status, the run ID and `runUrl` as above. The
step never reports an unfinished run as finished. Set Max wait to how long
the person may take. The n8n execution keeps running that whole time, so an
execution timeout set in n8n ends it sooner.

**Still working when the max wait runs out:** you get the run ID, the status
`running`, and `runUrl`. `runStatus` says what the run was doing at that
moment (`running`, or `sleeping` while, say, its hosted machine starts). The
agent keeps working in almyty.

`waiting_approval`, `waiting_input` and `running` are status results, not
pauses. With the first two choices the n8n execution does not pause and
resume with the run: it goes on to the next step with that status. Running
the node again starts a new run; it does not pick up the old one. To pause
the workflow until the run ends, use **Resume a Wait Node**, below.

**Failed:** the step fails with the run's own error message. This holds for
`failed`, `cancelled` and `timeout`, and with Wait for result off too. With
n8n's **On Error → Continue** setting, the item goes on instead, carrying
`status`, `error`, `runId` and `runUrl`.

### Pause the workflow with a Wait node

When a person may take hours or days to approve or answer, keeping an n8n
execution running all that time is wasteful, and n8n may time it out. With
**If the run needs a person** set to **Resume a Wait Node**, the workflow
pauses in n8n instead and carries on when the run ends:

1. In the almyty node, set **If the run needs a person** to
   **Resume a Wait Node**.
2. Right after it, add n8n's **Wait** node and set:
   - **Resume**: On Webhook Call
   - **HTTP Method**: POST
   - **Authentication**: None. almyty sends no credentials; in recent n8n
     versions the address it calls carries n8n's own token for the execution.
   - **Respond**: Immediately (the default). almyty waits only a few
     seconds for the answer.
   - **Limit Wait Time**: on, set to how long a person may take. Without it,
     a result that never arrives leaves the execution waiting for good.
3. Use the Wait node's output in the steps after it.

There is nothing to copy: the almyty step reads this execution's resume
address itself (the one n8n calls `$execution.resumeUrl`) and gives it to
almyty when it starts the run. The step then ends at once with the run as it
stands at that moment, and the execution waits in the Wait node without
running. That is usually the status `running`, or `waiting_approval` or
`waiting_input` with `runUrl` when the agent already stopped for a person. A
workflow agent that needed nobody may already be finished, so the step
returns its result; almyty still sends it to the Wait node a few seconds
later, once n8n has reached it. Use the Wait node's output, not the almyty
step's, for the result.

When the run ends, almyty sends the result to the Wait node, which outputs
it under `body`:

```json
{
  "body": {
    "runId": "38561140-581b-4024-936b-8feec08ba9c7",
    "agentId": "9d0c1b8e-5f0a-4c41-a7f3-2f6d1c3e8a10",
    "status": "completed",
    "output": "Refund of $120 approved and sent.",
    "cost": 0.001438,
    "durationMs": 764,
    "error": null,
    "runUrl": "https://app.almyty.com/agents/9d0c1b8e-5f0a-4c41-a7f3-2f6d1c3e8a10/runs/38561140-581b-4024-936b-8feec08ba9c7"
  }
}
```

A run that fails, is cancelled (a person rejected the approval, say) or
times out also carries the Wait node on, with its `status` and its `error`.
The Wait node does not fail on it, so check `body.status` with an **If**
node when the next steps need a completed run.

Things to know:

- almyty has to be able to reach your n8n. It sends results only to public
  addresses, never to `localhost` or a private network, so a self-hosted n8n
  needs a public address, set as its `WEBHOOK_URL`. An address like
  `localhost` or `192.168.…` makes the step fail straight away; a name that
  only leads to a private network is refused when the result is sent, and
  the Wait node is not carried on.
- If n8n does not take the result (the execution has not reached the Wait
  node yet, or n8n is briefly down), almyty tries again three more times
  over about two and a half minutes, then stops. The result stays in almyty,
  at `runUrl`.
- The step runs one item at a time with this choice, since one Wait node is
  carried on once. To run the agent for several items, call a sub-workflow
  per item with n8n's **Execute Workflow** node.
- Max wait still limits a workflow agent's one call; an autonomous agent's
  step does not wait at all.

### Workflow agents and autonomous agents

With **Input type** set to **Text**, an autonomous agent gets your input as
its task. A workflow agent gets it as `input.message`, which its steps read
as `{{input.message}}`.

Workflow agents always answer in one call, so Wait for result applies to
autonomous agents only: a workflow agent's result comes back whole even with
it off. Max wait is the time limit on that one call; if the workflow agent
has not answered by then, the step fails.

### Send fields instead of text

When the agent's steps need separate values, an amount and a tag, say, set
**Input type** to **Fields** and add one row per value: a name and its value,
usually an expression from an earlier step. **JSON** does the same with one
JSON object, which is handy for passing a whole item along, like
`{{ $json }}`.

A workflow agent gets the fields as its input, so each step reads them by
name. With these fields:

| Name   | Value                  |
|--------|------------------------|
| amount | `{{ $json.total }}`    |
| tag    | `{{ $json.category }}` |

an LLM step in the agent can say:

```
File an expense of {{input.amount}} under {{input.tag}}.
```

and a condition step can check `{{input.amount}}` on its own. There is no
`input.message` in this case; add a field named `message` if a step reads it.

An autonomous agent reads its task as text, so it gets the fields as one
line each, `name: value`:

```
amount: 120
tag: travel
```

A value that is a list or an object is written out as JSON on its line.

## Example workflow

Copy this into n8n (select the canvas and paste). It runs an agent on a
schedule and keeps its answer. Pick your credential and agent in the
almyty step after pasting.

```json
{
  "nodes": [
    {
      "parameters": { "rule": { "interval": [{ "field": "days", "triggerAtHour": 8 }] } },
      "name": "Every morning",
      "type": "n8n-nodes-base.scheduleTrigger",
      "typeVersion": 1.2,
      "position": [0, 0]
    },
    {
      "parameters": {
        "operation": "runAgent",
        "input": "Summarise yesterday's new support tickets in five bullet points."
      },
      "name": "almyty",
      "type": "@almyty/n8n-nodes-almyty.almyty",
      "typeVersion": 1,
      "position": [220, 0]
    },
    {
      "parameters": {
        "assignments": {
          "assignments": [
            { "id": "summary", "name": "summary", "value": "={{ $json.output }}", "type": "string" }
          ]
        },
        "options": {}
      },
      "name": "Keep the answer",
      "type": "n8n-nodes-base.set",
      "typeVersion": 3.4,
      "position": [440, 0]
    }
  ],
  "connections": {
    "Every morning": { "main": [[{ "node": "almyty", "type": "main", "index": 0 }]] },
    "almyty": { "main": [[{ "node": "Keep the answer", "type": "main", "index": 0 }]] }
  }
}
```

Replace **Keep the answer** with whatever should get the summary: a Slack
or email step, a row in a sheet. For a run that may need someone to
approve first, see [Pause the workflow with a Wait node](#pause-the-workflow-with-a-wait-node).

## Development

```bash
npm ci
npm run build   # dist/
npm run lint    # n8n's community node rules
npm test
```

To try it in a local n8n, link the package into `~/.n8n/custom`:

```bash
npm run build
mkdir -p ~/.n8n/custom && cd ~/.n8n/custom
npm link /path/to/almyty/packages/n8n-nodes-almyty
```

## Links

- almyty agents: https://docs.almyty.com/agents
- Agents API: https://docs.almyty.com/api-reference/agents-api
- All docs: https://docs.almyty.com
- Source: https://github.com/almyty-inc/almyty/tree/master/packages/n8n-nodes-almyty
- Issues: https://github.com/almyty-inc/almyty/issues

MIT © almyty