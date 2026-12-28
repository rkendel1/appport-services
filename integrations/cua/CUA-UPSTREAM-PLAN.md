# Upstream plan: AppPort capabilities in Cua

Status: **plan; nothing has been submitted to trycua/cua.** Every step below that touches their repository is for a person to take.

## 1. What to contribute

**One documentation guide in Cua's SDK docs.** Optionally, a small example beside it.

- **No change to Cua's code.**
- **No new dependency.** AppPort is not a dependency of anything in Cua; the guide uses only `@trycua/cua`'s existing `connectMcp` and `AgentRunOptions.mcpServers`.
- **No MCP server, transport or driver interface of our own** in their repository.

| Piece | Where in trycua/cua | Content |
|---|---|---|
| Guide | `docs/content/docs/cua-sdk/guides/` (Diataxis, beside `agent-frameworks.mdx`, `services.mdx`, `own-harness.mdx`), plus its `meta.json` entry | "Use tools from another provider": connect an external MCP server to a Cua application (`connectMcp`) or an agent run (`mcpServers` with headers), with an AppPort provider as the worked example |
| Example (optional, only if the maintainers want one) | `examples/` (it has its own README index) | A trimmed copy of `cua-app/example.mjs`, pointed at a host that the user starts from this repository, so the Cua repo carries no AppPort host code |

**The guide's points:**

- headers are secrets that travel like env keys;
- `--mcp` on the CLI carries none;
- the harness lists and calls the tools;
- calls to outside tools are **not** approved by the Space, so the provider must enforce its own authority;
- `_meta` is the only place for invocation metadata, and harnesses do not set it.

All of these are about Cua's MCP consumption in general. AppPort is the example, not the subject, which is what makes it acceptable as Cua documentation rather than an advertisement.

**Kept in this repository** (rkendel1/appport-services `integrations/cua`): the host, the lab, the tests and these documents. They are Apache-2.0 and released or versioned with AppPort.

## 2. Their process (from `.github/CONTRIBUTING.md`, read at `7b45c0f`)

1. **Search first.** Search issues and pull requests for MCP-consumption docs. If none exists, open a **Feature request** issue describing the user problem: "how do I give a Cua agent or application tools from another MCP server, with credentials?"
2. **Wait for selection.** Comment with the intended scope and evidence (this proof). Selection must be visible as an assignment, a maintainer reply or a review of a linked draft PR. Unselected work may be closed.
3. **Open a draft PR early**, linked to the issue.
4. **Title it with Conventional Commits** (for example `docs(sdk): use tools from an external MCP server`). The squash title becomes the release-please entry.
5. **Run their checks before pushing:** `bin/ci --quick` (or `scripts/ci/prepush.sh`), including the SPDX header check for any new source file in an example.
6. **Sign the CLA** (`legal/CLA.md`). The check warns outside Spaces, but sign it anyway.
7. **Do not touch `.github/workflows/` or `.github/actions/`.** A fork PR that changes them is closed automatically (`.github/workflows/close-fork-workflow-prs.yml`, every 10 minutes).
8. **No RFC is needed for documentation or an example.** An RFC *is* required before any change to a public SDK, CLI, MCP or permission contract (see §4).
9. **Agent-assisted PRs are allowed.** The person who opens it is accountable for it.

**Who reviews** (from `.github/CODEOWNERS`, written without mentions):

- No owner is listed for `docs/content/docs/cua-sdk/`, so the general maintainers review (see their `docs/contributing/MAINTAINERS.md`).
- The Python SDK (`libs/python/`) is owned by ddupont808.
- Cua Driver (`libs/cua-driver/`) is owned by f-trycua and injaneity.
- Repository policy (`.github/`) is owned by f-trycua.

## 3. Licensing

- **Our contribution:** a guide, plus optionally an example, under the repository's root **MIT** licence, contributed under the Cua CLA. Nothing in it is FSL and nothing depends on FSL code, so it respects their license-direction check.
- **What the guide must say about Cua's own licences:**
  - `connectMcp` and the SDK are MIT.
  - An *agent run* executes inside `cua-spacesd`, which is FSL-1.1-MIT.
- **AppPort:** stays Apache-2.0 in its own repositories. The guide links to it; it vendors nothing.
- **Trademarks:** `legal/TRADEMARKS.md` governs the use of "Cua". Our repository names the integration descriptively ("AppPort capabilities in Cua") and claims no endorsement.

## 4. What is *not* proposed as a PR

**1. CLI headers for `--mcp`.**

- `cua agent run --mcp NAME=URL` cannot carry a header [RUN: CLI 0.36.8 `--help`]. The SDK can (`AgentRunMcpServer.headers`).
- A CLI change is a public-contract change, so it needs their RFC.
- **Proposal: an issue only.** Describe the gap and suggest the existing pattern of `--env-from-host` (headers named from environment variables, never argv). Leave the design to them.

**2. Anything that gives MCP tool calls invocation metadata from a harness.** That is between harnesses and MCP clients, not Cua. AppPort's own follow-ups (assessment §5) are the place to address it.

## 5. Acceptance risks

| Risk | Mitigation |
|---|---|
| Seen as promoting a third party | Write the guide about MCP consumption in general. Use the official filesystem server for the first example; AppPort appears as the authenticated, approval-enforcing case. |
| Unselected work closed | Issue first, scope agreed, then a draft PR |
| Their docs are generated or structured differently | Follow `docs/README.md` and the neighbouring guides' front matter and `meta.json` |
| `connectMcp` or `mcpServers` change shape (0.x SDK) | Pin the versions in our example; re-run `npm test` on each Cua minor release |
| The harness `_meta` limitation is read as a Cua defect | State it as a property of MCP clients and harnesses, with the safe outcome (refusal) |
| The guide cites behaviour I have only read about (agent runs, Space approvals) | Before submitting, run one real `cua agent run` with an MCP-capable harness against the host (`CUA-INTEGRATION-PROOF.md`, "Not verified") |

## 6. Order

1. Run the one unverified path: a real `cua agent run` against the host with a harness.
2. Open the issue in trycua/cua with the proof, and wait for scope.
3. Open the draft PR with the guide.
4. Separately, open the CLI-headers issue.
