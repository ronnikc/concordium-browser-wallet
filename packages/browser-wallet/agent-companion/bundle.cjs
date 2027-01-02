// One readable file without dependencies. Agents download it, so it is not minified.
const path = require('node:path');
const esbuild = require('esbuild');
exports.bundle = (outfile) =>
    esbuild.build({
        entryPoints: [path.join(__dirname, 'companion.cjs')],
        outfile,
        bundle: true,
        platform: 'node',
        target: ['node22'],
        legalComments: 'none',
    });
