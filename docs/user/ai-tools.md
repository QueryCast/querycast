# AI tools

Connect an AI tool such as Claude, ChatGPT or Cursor, and it can build and edit your reports. Ask it for "a sales report
from my orders file" and it looks at your data, makes the charts and gives you the link.

## Connect a tool

Open **AI connections** from the account menu in the library, or from the library itself on a server without sign-in. It
shows the address to give your AI tool, ending in `/mcp`.

- **Tools that can sign in:** add the address as a connector (some tools say MCP server). The tool sends you to QueryCast,
  where you sign in and choose **Connect**.
- **Scripts, and tools that can't sign in:** create an **access token** in the same place and give the tool both the
  address and the token. The token is shown once and expires after 30, 90 or 365 days. Anyone who has it can edit your
  reports, so treat it like a password.

A tool that runs on the web, such as Claude or ChatGPT in the browser, has to reach the server over the internet, and the
server needs an HTTPS address. Tools on your own computer can also use a server only you can reach. A server without
sign-in always needs a token.

**AI connections** lists every connected tool and when it was last used. **Remove** stops a tool at once.

## What a tool can do

A connected tool acts as you. It can:

- see and edit every report you can edit, and make new ones
- use your [saved data](adding-data.md#using-data-again) to answer questions and to start a report, and read the description you gave it

It can't share or delete reports, connect new data, write SQL, or add links and images. It can use
the data you can use on the **Data** page, so a database someone else connected only once they share it.

What a tool reads, including rows of your data, is sent to the company that runs it. Connect only tools you trust with
that data. Text inside your data can also try to give an AI instructions, so check what it made before you rely on it.

## Costs

QueryCast doesn't charge for AI tools; your AI provider may. Queries on **BigQuery** are billed by Google to the project
of the person who connected the source, like any chart's, and queries on **MotherDuck** run on the compute of the
account that connected it. Each source's cap on bytes billed and the server's query limits
apply to AI tools too, and all your tools together share one limit on how fast they can ask.

## See, undo and approve changes

A tool's change is saved completely or not at all, after its charts have run without errors. If you have the report open,
the change appears within a few seconds, and your own edits, undo history and place on the page stay as they were.
**Undo change** in the notice takes back the tool's change and keeps anything done since. If you and the tool changed the
same thing, QueryCast asks which version to keep.

Some reports wait for you first: when a report has a share link, or belongs to someone else, the tool's change is a
**proposal**. The open report offers **Preview**, where you see the result and choose **Apply** or **Discard**. Nobody
else sees a proposal, and nothing changes until you apply it.

## If something goes wrong

- **A change you don't want:** choose **Undo change**, or press Ctrl+Z after applying a proposal. Once the notice is gone,
  restore an earlier version from [version history](getting-started.md#restore-an-earlier-version).
- **A tool you no longer trust, or a token that leaked:** remove it under **AI connections**. It stops at once. Changes it
  already made stay until you undo them.
- **A tool says it isn't connected:** its token expired or it was removed. Connect it again.
- **A tool can't find a report or some data:** it sees only reports you can edit and data on your **Data** page.
  [Add the data](adding-data.md) in QueryCast first.
