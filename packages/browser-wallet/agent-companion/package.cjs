#!/usr/bin/env node
// Assemble the standalone test build from a production build of the wallet:
//   yarn build:prod && node agent-companion/package.cjs <output directory>
// It gets its own name and icon so nobody mistakes it for the released wallet.
// The output also holds the companion under its published name. Host it next to the download page.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Raise this for every published build, so that a tester can see which one Chrome runs.
const build = 13;
const out = process.argv[2] && path.resolve(process.argv[2]);
if (!out || fs.existsSync(out)) {
    console.error('Usage: node package.cjs <new output directory>');
    process.exit(1);
}
const dist = path.join(__dirname, '..', 'dist');
const extension = path.join(out, 'extension');
fs.cpSync(dist, extension, { recursive: true });

const file = path.join(extension, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
if (/simulation|development/i.test(manifest.name)) throw new Error('Use a production build');
manifest.name = 'Concordium Agent Wallet (test build)';
manifest.short_name = 'Agent Wallet';
manifest.version = `${manifest.version}.${build}`;
manifest.description =
    'Independent test build of the Concordium Browser Wallet with agent payments. Not a Concordium release.';
// A fixed key gives every copy the same extension ID, wherever the folder is. Only the public half exists.
manifest.key = fs.readFileSync(path.join(__dirname, 'brand', 'extension-key.txt'), 'utf8').trim();
const digest = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
const id = Array.from(digest.slice(0, 32), (c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
// Talking to the local companion is what this build is for, so it does not ask for that later.
manifest.permissions.push(...manifest.optional_permissions);
delete manifest.optional_permissions;
for (const size of Object.keys(manifest.icons)) {
    fs.copyFileSync(path.join(__dirname, 'brand', `${size}.png`), path.join(extension, manifest.icons[size]));
}
fs.writeFileSync(file, JSON.stringify(manifest, null, 2));

fs.copyFileSync(path.join(__dirname, 'INSTALL.md'), path.join(out, 'README.md'));
fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'LICENSE'), path.join(out, 'LICENSE'));
const companion = fs.readFileSync(path.join(extension, 'agent-companion.cjs'));
const sha256 = crypto.createHash('sha256').update(companion).digest('hex');
const published = `agent-companion-${sha256.slice(0, 12)}.cjs`;
fs.writeFileSync(path.join(path.dirname(out), published), companion);
console.log(JSON.stringify({ out, id, version: manifest.version, published, sha256 }, null, 2));
