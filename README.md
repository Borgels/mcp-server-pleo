# mcp-server-pleo

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Pleo](https://www.pleo.io) API. It lets Claude, or any other MCP-capable assistant, answer questions about company spending, receipts and the month-end export, and, when changes are turned on, keep vendors, tags, teams and the bookkeeping setup in order.

This is an independent, unofficial project. It is not developed, endorsed or supported by Pleo.

> "Pleo" and the Pleo
> API are referenced only to describe what this server talks to. You need your
> own Pleo API credentials, and use of the API is subject to Pleo's own terms.

- **Reads by default.** Changes run only when you turn them on.
- **Moves no money.** Pleo's API has no card, payment or reimbursement endpoint, and a vendor holds no bank details.
- **Answers, not raw lists.** Summaries total spending per account, team, tag, merchant or month, and say what stands between a period and the export.
- **Built to be run for others.** The credential is kept out of errors, logs and results, and a host can embed the tools and act for the person asking.

## What you can ask

The answers below are shortened. The company, people and numbers are made up.

**"What did we spend per team in October?"**
> 412,380.00 DKK in total: Sales 168,200.00, Operations 121,940.00, Marketing 84,610.00 and Product 37,630.00.

Uses `pleo_expense_summary` with `groupBy: ["team"]`.

**"Who is missing receipts, and for how long?"**
> 11 expenses without a receipt: Maria Holm has 5 (the oldest from 38 days ago), Jonas Berg 4 and Ida Lund 2.

Uses `pleo_expenses_missing_receipts`.

**"Is November ready for export to the accounts?"**
> Not yet. 7 expenses have no account, 3 are missing a receipt and 2 wait for review. 214 expenses can be exported now.

Uses `pleo_month_end_status`.

**"Which expenses are waiting for review?"**
> 6 expenses for 9,420.00 DKK, the largest a hotel stay of 3,150.00 DKK on Sales.

Uses `pleo_search_accounting_entries` with `reviewStatus` and `withNames`.

**"Create the tag 'Harbour Lofts' in the group Projects."**
> Tag created in Projects.

Uses `pleo_create_tag`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Spending | Search expenses with all of Pleo's filters; totals per account, team, tag, merchant, month or employee |
| Receipts | Find missing receipts; attach a receipt to a card purchase |
| Month end | What stands in the way of the export; export jobs and their items |
| Vendors, tags, teams | Read; create, update, archive and delete what has no history |
| Bookkeeping setup | Chart of accounts, VAT codes and bookkeeping categories: read, create, update, and delete what has no history |
| Employees | Read; delete an employee with no expenses or receipts |

Every tool, with what it refuses, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 20.11 or later and a Pleo API key, created in Pleo under Settings, API Keys, with the permissions listed in [docs/tools.md](docs/tools.md#changes). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-pleo.git
cd mcp-server-pleo
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add pleo \
  --env PLEO_API_KEY=<key> \
  -- node /absolute/path/to/mcp-server-pleo/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), Cursor or any client that starts stdio servers:

```json
{
  "mcpServers": {
    "pleo": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-pleo/dist/transports/stdio.js"],
      "env": {
        "PLEO_API_KEY": "<key>"
      }
    }
  }
}
```

Add `PLEO_ENABLE_WRITES=true` to allow changes. OAuth access tokens, the write policy and the HTTP transport are described in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the rights of one Pleo credential. Give it only the permissions it needs, and put per-user access control in a gateway in front of the server.
- The credential is read from the environment only, sent only to the Pleo API, and redacted from errors, logs, the audit log and every result.
- Text from Pleo (notes, merchant names, file names) is written by people and passed on as it is; treat it as untrusted input.
- Expenses and employees contain personal data, which reaches the language model your client uses.

The security model is in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, the summaries, changes and what they refuse, and the API sources.
- [docs/configuration.md](docs/configuration.md): credentials, client configuration, the write policy and the HTTP transport.
- [docs/security.md](docs/security.md): security, audit and the security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), results, errors and the key check.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
