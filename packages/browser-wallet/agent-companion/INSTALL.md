# Concordium Agent Wallet test build

The Concordium Browser Wallet with the Agent Wallet, packaged as a separate test extension. It is not a Concordium release, it is not in the Chrome Web Store and it has not been audited.

## Install the wallet

1. Put this folder somewhere permanent. Chrome runs the wallet from here.
2. Add a new profile in Chrome. The test wallet then stays apart from your main wallet.
3. Open `chrome://extensions` and turn on **Developer mode** at the top right.
4. Select **Load unpacked** and choose the `extension` folder. The card must say **Concordium Agent Wallet (test build)**.
5. Open the wallet from the puzzle icon in the toolbar. Create a new wallet with a new recovery phrase. Do not restore your main wallet.
6. Start on Testnet. Create a second account for the agent and fund it with only what it may spend, plus about 7.5 CCD in network fees for each payment. The wallet shows the exact fee before you pay by hand. Fees count towards the daily and lifetime limits.

## Give your agent an ID

1. In the wallet, select the robot icon. Enter a name for the agent, then choose the owner account and the account the agent pays from.
2. Select **Sign the Agent Card**. Agent OS Protocol hosts this small public file.
3. Select **Mint the Agent ID** and wait about half a minute.
4. Select **Let the account pay for this agent**.

On Mainnet the sponsor service of Concordium pays for both transactions. On Testnet the owner account pays about 73 test CCD in total. The name and both addresses are public and stay in the registry. For the next agent select **Agent ID** and **Create another Agent ID**. You can also select **Skip for now** and do this later.

## Connect your agent

1. Select **On this computer** and then **Copy instructions**.
2. Paste them into the AI agent on this computer. It does the rest. It may ask before it runs a command.
3. Open the wallet again and select **Approve connection**.

The agent must be able to run commands on your computer. In Claude Desktop use the Code tab. For a chat in a browser tab or on a phone, use the next section.

Ask the agent for a payment, for example "Pay 1 CCD to MY_OTHER_ADDRESS". The request appears in the wallet and you select **Pay** or **Decline**.

## Connect an agent on the web or a phone

Agents such as Claude or ChatGPT on the web cannot reach your computer. A relay passes their requests on to the wallet. It works on Testnet and Mainnet. Start on Testnet.

1. In the settings of your agent app, add a custom connector with the address `https://relay.agent-os-protocol.com/mcp`.
2. Connect it. A page opens and shows a code.
3. In the wallet, select the robot icon and **In a browser tab or on a phone**. Type the code within five minutes. Never type a code that someone sent you.
4. Set the limits, enter the accounts the agent may pay and select **Approve connection**.

You approve each payment in the wallet, or you let the wallet pay automatically within your limits, to accounts that you name or to any account. Chrome must stay open. The relay sees each request, its amount and recipient, your account and your limits. It cannot change a limit. If someone took over the relay, they could change a request or invent one. So check the recipient before you pay. With automatic payments, it could take up to your limits. If you named accounts, the wallet pays only those. Agent OS Protocol runs it.

## Let it pay by itself

This is off until you choose it. Select **Change limits** before you approve the connection, or **Edit limits** later. Set **When the agent wants to pay** to **Pay automatically within the limits**, enter the allowed recipients or choose **Any account**, and confirm with your wallet passcode.

The wallet then pays every request that fits, also when its window is closed. The icon shows **AUTO**. Everything else is declined. After a pause or a restart of Chrome, open the wallet and select **Turn on automatic payments**. Nobody checks these payments before they are sent, so keep only what the agent may spend in its account.

## Update

Chrome does not update an unpacked extension. Replace the contents of the same folder and select the reload arrow on the extension card. A restart of Chrome is not enough. If your agent runs on this computer, copy and paste the instructions again. Your accounts stay.

## Stop and remove

**Pause agent** and **Revoke access** in the wallet take effect at once. To remove everything, move your funds out, select **Remove** on the extension card and ask your agent to remove the `concordium-agent-wallet` MCP server. Then restart the computer and delete `.concordium-agent-wallet` in your home folder and this folder. Removing the extension deletes the wallet from this browser, so keep the recovery phrase until the accounts are empty.

## What has been tested

On 31 December 2026 builds of this version made 24 real transactions on the public Concordium Testnet, in Chromium on Linux with Claude Code as the agent. They minted Agent ID 2399, linked it to a separate paying account and made 22 CCD payments, 12 of them automatic. The test computer could not open the port of the Testnet node, so the wallet reached the chain through a local adapter to Concordium's public services. The adapter could not do the trial run of a registry transaction and answered yes.

Three more Testnet payments went through a relay, two of them through `relay.agent-os-protocol.com`. Claude Code asked for the last one.

The relay connection was also checked on a simulated Mainnet.

Not tested yet: minting an Agent ID or a real payment on Mainnet, a direct connection from the Agent Wallet to a node, token payments on a public network, setup on Windows or macOS, Claude or ChatGPT in a browser tab, and other agents.
