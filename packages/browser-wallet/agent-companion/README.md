# Agent Wallet companion

The companion connects an AI agent on your computer to the Concordium Browser Wallet over MCP. The agent asks to pay. You approve each payment in the wallet, or let the wallet pay automatically within limits you set. Only the wallet signs. There are two separate programs:

-   `live.cjs` makes **real payments** in CCD and protocol-level tokens on Mainnet or Testnet. It is available in every build.
-   `local.cjs` is an offline simulation for reviewers, in development builds on Testnet only. See [Local Agent Wallet review](#local-agent-wallet-review).

They use different directories, native hosts and journals. Simulated and real spending never mix.

## Live payments

The owner gives the agent an ID, pastes one message into the agent and approves the connection in the wallet.

1.  Load the wallet in Chrome, create a second account for the agent and fund it with only what it may spend, plus about 7.5 CCD in network fees for each payment.
2.  Select the robot icon and create the [Agent ID](#agent-id), or select **Skip for now**.
3.  Select **Connect your agent**, then **Copy instructions**, and paste them into an agent that can run commands on this computer.
4.  The agent downloads `agent-companion.cjs`, compares its checksum with the one in the instructions and runs `setup`. It needs Node 22.16 or newer and nothing else.
5.  Open the wallet again, check the account and the limits, and select **Approve connection**. To let the agent pay without a click, select **Change limits** first. See [Automatic payments](#automatic-payments).

The wallet computes the checksum from the copy of the companion in its own package, so the instructions always match the build. The download address is set in `live.ts` and must serve the file that `package.cjs` writes.

### Agent ID

An Agent ID is a token in the Concordium Agent Registry (CIS-8004). It shows publicly who owns the agent and which account pays for it. The owner account signs, the paying account is a separate one.

1.  **Sign the Agent Card.** The wallet signs a small public file with the name of the agent and its owner. [Agent OS Protocol](https://agent-os-protocol.com) hosts it at `lobby.agent-os-protocol.com/agent-cards/…`. The wallet reads the file back and accepts only the exact bytes. You can also give the address and SHA-256 of a card that you host, or go without a card.
2.  **Mint the Agent ID.** The registry stores the address and the SHA-256 of the card, so a changed card can be noticed by everyone.
3.  **Let the account pay for this agent.** The paying account signs a message for the registry and the owner account sends it. This step is left out if both are the same account.

**Create another Agent ID** starts the same steps for the next agent. **I already have an Agent ID** uses one that was made in another app, if one of your accounts owns it.

-   On Mainnet the sponsor service of Concordium pays both transactions. The wallet checks its answer against the request, byte by byte. If the service does not answer, nothing is sent. The wallet never switches to a paid transaction.
-   On Testnet there is no sponsor. The owner pays about 39 CCD for the mint and 34 CCD for the link.
-   The wallet works only with the registry contracts and the exact contract code that are pinned in `registry.ts`. After an upgrade of the registry it refuses until the new code was reviewed.
-   The hash of the transaction is stored before it is sent. You can close the wallet and come back. It never sends a second one while the first is open.
-   The name, the card and both addresses are public. Limits and payments are not. An Agent ID cannot be deleted.
-   The ID does not limit spending. The permissions in the wallet do. The agent sees its ID in `get_budget`.

### Automatic payments

By default every payment needs a click. Under **Change limits** or **Edit limits**, set **When the agent wants to pay** to **Pay automatically within the limits**. The wallet then asks for the passcode and pays each request that fits.

-   It needs a separate account for the agent and an end date within 31 days. Name the accounts it may pay, or allow any account. Then the limits are the only protection.
-   The network fee counts towards the daily and lifetime CCD limits in both modes. It is about 7.4 CCD for a CCD transfer, so allow for it.
-   The wallet window can be closed. The background of the extension keeps the key of the agent account in memory, and nothing else. The badge **AUTO** on the wallet icon shows that it is on.
-   A pause, a revoked or edited permission, a network change, the end date or a browser restart stops it. Turning it on again needs the passcode. Until then requests wait for a click.
-   A request that does not fit is declined with a reason: `over_limit`, `network_fee_over_limit` (the amount fits, but not with the fee), `insufficient_funds` or `unknown_recipient`.
-   The wallet keeps its own record of automatic payments and enforces the limits itself. A changed companion or journal cannot raise them.
-   Payments go out one at a time. The next one normally waits until the previous one is final.

### Agent outside this computer

An agent in a browser tab or on a phone, for example Claude or ChatGPT, cannot reach this computer. It connects through a relay that passes its requests on. The companion is not needed: the same `live-policy.cjs` runs inside the wallet, and its journal is in the storage of the extension.

1.  Select **My agent is in a browser tab or on a phone** and add the address shown there to the agent app as a custom connector.
2.  The app opens a page with a code. Type it into the wallet. Only use a code from a page that you opened yourself.
3.  Set the limits and select **Approve connection**.

The rules are the same as for a local agent, and at most 30 requests an hour are accepted. The relay could change a request or invent one. So the wallet warns when you approve a payment to an account that you have not paid recently. Automatic payments go to the accounts that you name, or to any account if you allow that, within the limits and until the end date. They stop when the relay ends the connection. The relay sees each request, the account and the limits. It cannot sign, approve or change a limit. Payments work only while Chrome is open.

The relay is open source, and **Use another relay** takes any address. The default is `https://relay.agent-os-protocol.com`. Agent OS Protocol runs it as a test, for Testnet and Mainnet. Real payments have been tested on Testnet only. The code is in `src/background/agent-relay.ts`.

### Commands

| Command                             | Purpose                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| `setup --agent NAME --extension ID` | Install in `~/.concordium-agent-wallet`, register with the installed browsers, add the MCP server |
| `wait`                              | Wait up to 90 seconds for the approval, then print the budget. Exit code 2 means try again        |
| `call TOOL JSON`                    | Use a tool without MCP, for example until the agent has been restarted                            |
| `mcp`                               | MCP server over stdio. The agent starts it                                                        |

`NAME` is `claude-desktop`, `claude-code`, `chatgpt`, `codex`, `antigravity`, `cursor` or `other`. `other` prints the MCP settings instead of writing them. Existing settings are kept and the original file is copied to `*.before-concordium` first. The service starts by itself when the agent or the wallet needs it and keeps running in the background.

Start on Testnet. On Mainnet, make the first payment a small one to an account you control.

### Tools

| Tool              | Purpose                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `get_budget`      | Network, Agent ID, assets, decimals, remaining limits, network fee and the largest payment that fits with it              |
| `propose_payment` | Ask for a payment: `order`, `origin`, `payTo`, `asset` and `amount` in atomic units. 1 CCD is `"1000000"`                 |
| `payment_status`  | `pending`, `approved`, `submitted`, `finalized`, `failed`, `declined`, `cancelled` or `expired`. Only `finalized` is paid |
| `cancel_proposal` | Withdraw a proposal that was not approved yet                                                                             |

### How it protects funds

-   Keys never leave the wallet. The companion has no key, no signing code and no network access.
-   A payment needs a click in the wallet, or your earlier approval of automatic payments with the passcode.
-   The wallet builds the transaction from the order on screen. The agent cannot supply a payload, a memo or a contract call.
-   The amount is reserved before signing and the transaction hash is stored before it is broadcast. After a lost connection the wallet reads the result from the chain and never sends again.
-   Only finalized chain data marks a payment as paid. A reservation is returned only when the chain rejected the transaction, or when finalized time is past its expiry and it is absent.
-   The wallet keeps its own copy of the approved permissions. It refuses to work with a companion that reports others, and checks amount, asset and recipient again before it signs.
-   Any program that runs as you can ask to connect, and picks its own name. It gets nothing until you approve it. A new connection ends the earlier permissions.

### Limits of this version

-   The wallet must be open to approve by hand, and Chrome must be running for automatic payments. A proposal expires after ten minutes.
-   While automatic payments are on, the key of the agent account is in the memory of the browser. Keep only what the agent may spend in that account.
-   The merchant origin is a claim made by the agent. The wallet shows it but cannot verify it. Check the recipient address.
-   Payments are plain transfers. This version does not settle x402 invoices with a merchant.
-   The wallet cannot revoke, transfer or edit an Agent ID yet. The [registry dashboard](https://agent-registry.concordium.com/dashboard) shows it.
-   The host of the Agent Card can lose or replace the file. The hash in the registry then no longer matches.
-   Daily and lifetime limits are counted by the companion for your operating system user. For automatic payments the wallet counts them too. Neither protects against malware that can read the memory or the profile of your browser.

Run `node live-verify.cjs` to check the companion.

### Package a test build

From the browser-wallet package run `yarn build:prod && node agent-companion/package.cjs OUTPUT_DIRECTORY`. The result has its own name, icon and fixed extension ID, and the [install guide](INSTALL.md). It asks for the native messaging permission at install time. The companion is written next to it under the name used for the download.

## Local Agent Wallet review

Use a clean Chrome profile and a development build of the browser wallet on **Testnet**. Open a confirmed owner account on Home, select the robot next to the globe and then **Open offline review**. Use only disposable accounts and synthetic data. This is a protocol and UX review for maintainers. The simulation has no production entry point.

The registry and payment flows exercise SDK transactions offline. The companion does not accept a wallet key or a seed. The review generates throwaway credentials and expired transactions. It cannot mint a real ID, broadcast a payment, pay a real merchant or keep a real account unlocked. The separate **Create a real Testnet account** link navigates to the existing wallet flow, which has its own confirmation. The registry link opens Concordium's dashboard. A simulated token has no public record.

### Try it locally

Install the repository dependencies as described in the root README. Use Node 22.16 or newer with SQLite support for the companion. From the browser-wallet package run `yarn build:dev`, load the unpacked development build in Chrome and copy its extension ID from `chrome://extensions`. Run the following commands inside `packages/browser-wallet/agent-companion`.

### Linux and macOS

Use a trusted Node installation on the PATH inherited by Chrome. On Linux with Google Chrome run the following. For Chromium replace `google-chrome` with `chromium`. On macOS with Google Chrome use `$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts`.

```sh
HOSTS="$HOME/.config/google-chrome/NativeMessagingHosts"
mkdir -p "$HOSTS"
chmod 700 ./local.cjs
node local.cjs manifest YOUR_EXTENSION_ID > "$HOSTS/com.concordium.agent_review.json"
node local.cjs start
```

### Windows

The launcher source assumes the official Node installation in `C:\Program Files\nodejs`. Build it with Go next to the script. Keep both in a private directory. Use PowerShell under your own account. The key below is specific to this review host. Check for an existing installation first.

```powershell
go build -o native.exe native_windows.go
$manifest = Join-Path $PWD 'com.concordium.agent_review.json'
$body = node local.cjs manifest YOUR_EXTENSION_ID
if ($LASTEXITCODE -ne 0) { throw 'Check the extension ID' }
[IO.File]::WriteAllText($manifest, ($body -join [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
$reg = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.concordium.agent_review'
New-Item -Path $reg -Value $manifest
node local.cjs start
```

### Pair and review

1. Keep the service terminal open. In the wallet, review the public URL or omit metadata. Only use a public URL you control. You may pin the SHA-256 of the exact hosted bytes. The simulation does not contact that URL. Confirm sponsored registration, then review a separate payer. Existing accounts always require manual review. A disposable simulated payer is required for automatic review.
2. Configure a trusted local stdio MCP client. The wallet copy button supplies setup instructions. Enter the single-use code from the service terminal only in the wallet within five minutes. Check that the client DID printed there matches the wallet before granting access. The code must never enter a prompt. Pairing requests Chrome's optional native messaging permission.
3. Set separate per-payment, UTC day, lifetime and count limits. Zero blocks spending. Select manual approval or allow automatic sessions. Review merchant scope. Add simulated funds separately for each asset. For automatic mode, activate **While you’re away** with finite per-asset spending caps. “Until revoked” removes the time cutoff only.
4. Use **Try a payment** or ask the client to propose one. Refresh the wallet inbox to review a pending payment. A proposal expires after two minutes. Try declining, retrying and cancelling. **Pause and stop signing** stops the companion grant. Starting it again needs review. Revoke disconnects it. To pair again stop the local service and restart it.
5. Ctrl+C stops the companion independently of the browser. Closing the popup or Chrome leaves an already authorized session running until its limits or deadline. Restart pauses the grant, invalidates the control credential and discards automatic authority. Use a new code and reauthorize. A Unix socket left by a crash is replaced on the next start. Never delete the journal to clear a pending payment.

Example client configuration, with absolute paths adjusted for the installation

```json
{
    "mcpServers": {
        "concordium-review": {
            "command": "/absolute/path/to/node",
            "args": ["/absolute/path/to/agent-companion/local.cjs", "mcp"]
        }
    }
}
```

The client can call `propose_payment` with `{"order":"demo-1","origin":"https://shop.example","asset":"CCD","amount":"1250000"}`. Use atomic decimal strings. CCD has six decimals and the DEMO PLT has two. Reuse the same order ID on retry. Use the returned ID for `payment_status` and `cancel_proposal`. No generic sign, transfer, URL fetch, policy change or approval tool is exposed. Hosted chats cannot reach local stdio directly. No public server, tunnel, Agent OS service or account is required.

### What to review

-   The development dialog builds a sponsor-first registration envelope, validates the sponsor signature and transaction intent, signs with an ephemeral fixture owner and decodes synthetic registration events. Binding verifies a separate payer signature and builds the owner's update. The local client DID identifies the MCP client. It does not prove ownership of a live CIS-8004 token.
-   The separate registry preflight functions are for integration tests and maintainer review. They require trusted network, module and sponsor pins. The dialog never invokes the network path. Registration must always be sponsored. For binding prefer sponsorship, then separately show the owner the exact update and estimated fee for explicit approval before any paid submission.
-   Chrome and MCP interact with one serialized service through a private Unix socket or Windows named pipe. The manifest permits one extension ID. The wallet session credential stays in trusted Chrome session storage. The agent proves possession of a local Ed25519 key with a fresh challenge. Multiple clients under the same OS user share this identity. This is **not** isolation from malicious software under the same OS account. Use only a trusted development machine.
-   SQLite under `~/.concordium-agent-review` stores simulated orders, account references, policies and counters. The local client credential is stored there separately. This is sensitive test data. A debit is reserved before an isolated child builds the simulated transfer. A lost result leaves a hold, and closing that hold retains the debit. Policy edits, restarts and reconnects preserve lifetime consumption. The journal fails closed at 5,000 orders. Stop the service and remove the native host registration and private test directory when decommissioning a disposable test profile.
-   Run `node verify.cjs` and `node transport.cjs`. The latter launches subprocesses for the two protocols, exercises both transfer builders and checks restart behavior. Repository CI on Node 18 uses an in-memory journal for the transport test only. Run with Node 22.16+ for SQLite. The wallet Jest suite also checks the registry, address and decimal vectors.

### Before live use

Maintainers should verify the pinned deployment, nonce encoding and sponsor policy on the intended network. Require a fresh finalized receipt, exact owner, token, initial payer, binding nonce and final payer readback before authorizing spending. Confirm the owner-paid binding fallback independently. Validate the hosted card hash against the raw response before anchoring it. The [Concordium Agent Card guide](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/agent-card.html) describes hosting and verification.

Real signing requires an audited key boundary, OS access controls, authenticated and packaged hosts, separate client grants, recovery and an explicit lock-all path even when Chrome has lost its session. Enforce genuine payer creation and sole control from trusted account state. Replace synthetic quotes and balances with verified merchant terms, authenticated payee, trusted network and asset metadata, expiry, fees and settlement reconciliation. Test retries, ambiguous submissions, crash recovery, concurrent writers and rollback. Do not enable unattended real funds based on these simulations alone.
