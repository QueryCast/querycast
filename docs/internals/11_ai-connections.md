# AI connections

`/mcp` (`server/routes/mcp.ts`) lets a person's AI tool build and edit reports. The tools are in `server/ai/tools.ts`, and
what they tell the AI is in `server/ai/toolGuide.ts`.

## A tool is the person, with less

A call is admitted as the person behind its token by the same admission as their browser, then goes through `authorise()`
like any request, so suspending someone or ending a grant ends their tools' access too. A session cookie never opens
`/mcp`, and neither does being able to reach a server without sign-in: another web page or program on the machine could
do both.

- Tools that sign in use OAuth, which Better Auth runs. It is offered only where the base URL is HTTPS or this machine.
  The consent row is read on every call, so removing it stops the tool although its access token hasn't expired.
- Access tokens are stored as SHA-256 hashes. Unlike a share link, nobody needs to copy one again.
- What a tool can't do is absent rather than checked: there is no tool to share, delete, connect data or run SQL. Links and
  images are refused in edits, because a page that fetches an address chosen by the AI could carry data out of the report.
  That includes calculated fields shown as a link or an image.

## Data

Reports name data; server rows say what it is. `add_source` links a [saved source](03_data-sources.md#saved-sources) the
person can use, by the same rule as the Data page, in the transaction that saves the report. A saved source's description
goes to the AI with its fields.

Queries go through the same planner, cache and limits as charts, plus one request limit per person across all their tools.

## Edits

An edit is a list of changes applied to the current document (`src/document/reportEdits.ts`). The result must survive the
serialiser without losing a key, so a misspelt setting is an error rather than silence, and every chart it affects runs
before anything is saved. Errors are written for the AI to act on: say what is accepted, not only what was wrong.

The same request sent twice makes one change. AI tools retry after a timeout, so the request's hash is kept with the change.

## One merge

`src/document/merge.ts` is a three-way merge of reports, and everything that combines two versions uses it: a save that
meets a newer revision, a change arriving in an open report, undoing an AI change, and applying a proposal. Undoing merges
the change backwards: its result is the base, and the document before it is the other side. What both sides changed
differently is a conflict, and only a person settles one.

The open report asks for newer revisions every few seconds while it is on screen. A change that arrives is not an undo
step of the person's, and it is carried through their undo history, so Ctrl+Z takes back their own edit and not the AI's.

## Approval

A change waits as a proposal when the report has a share link in force or the person doesn't own it
(`server/ai/approval.ts`). The save asks again inside the workspace lock, which making a share link also takes, so a link
made meanwhile can't publish an unapproved change. A proposal is a row in `ai_changes`, seen only by the person whose tool
made it. Applying one is an ordinary edit in their editor, merged into the report as it is by then.

Saved data that a proposal adds isn't linked to the report until it is applied: everyone who can open the report could
query it from then on. The proposal records which saved sources it wants, and its preview and the tool's own checks read
them through the saved source, which only people who may use it can open.

A tool's later edits join its waiting proposal. They are refused once the person has changed the same thing, because
carrying the proposal forward would drop that part of it unseen. A proposal is replaced only if it is still the one the
edit was built on, so two edits at once both count, and one turned down meanwhile stays turned down.

`ai_changes` keeps the documents on both sides of a change and holds references to their blobs, and gc drops rows after its
grace, when a removed source's binding is gone as well. The files a proposal alone uses are left out of the report's file
list, because an opening editor deletes listed files that its document doesn't use.
