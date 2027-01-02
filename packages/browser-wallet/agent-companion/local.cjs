#!/usr/bin/env node
// Offline review companion. Simulated payments only. See live.cjs for real payments.
const path = require('node:path');
const { runtime } = require('./runtime.cjs');
const { service } = require('./service.cjs');
const tools = [
    {
        name: 'propose_payment',
        description:
            'Propose an offline x402 test purchase. Amount in atomic units. CCD has 6 decimals, DEMO has 2. Reuse the order ID on retry.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                order: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
                origin: { type: 'string', maxLength: 255 },
                asset: { type: 'string', enum: ['CCD', 'DEMO'] },
                amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
            },
            required: ['order', 'origin', 'asset', 'amount'],
        },
    },
    ...['payment_status', 'cancel_proposal'].map((method) => ({
        name: method,
        description:
            method === 'payment_status' ? 'Read your simulated order status.' : 'Cancel your unsigned proposal.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { id: { type: 'string', maxLength: 40 } },
            required: ['id'],
        },
    })),
];
const { start, run } = runtime({
    directory: '.concordium-agent-review',
    pipeName: 'concordium-review',
    name: 'com.concordium.agent_review',
    description: 'Concordium local agent review',
    server: { name: 'concordium-wallet-review', version: '0.1.0' },
    instructions: 'Only simulated purchases. No private keys, passcodes, identity proofs or raw transactions.',
    banner: 'Offline review only.',
    host: process.platform === 'win32' ? path.join(__dirname, 'native.exe') : __filename,
    tools,
    service,
});
module.exports = { start };
if (require.main === module) run();
