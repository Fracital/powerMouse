import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadOrigin() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-ext-origin-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export * from ${JSON.stringify(join(rootDir, 'src/extensions/origin.ts'))};\n`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('extensionOfURL accepts explicit default port :443 and rejects non-default ports', async () => {
	const { extensionOfURL, displayExtensionURL } = await loadOrigin();
	const id = 'a'.repeat(32);

	assert.equal(extensionOfURL(`https://${id}.invalid/`), id);
	assert.equal(extensionOfURL(`https://${id}.invalid:443/`), id);
	assert.equal(extensionOfURL(`https://${id}.invalid:8443/`), null);
	assert.equal(
		displayExtensionURL(`https://${id}.invalid:443/`),
		`chrome-extension://${id}/`,
	);
});

test('displayExtensionURL and chromeExtensionURL percent-encode braces identically to URL', async () => {
	const { displayExtensionURL, chromeExtensionURL } = await loadOrigin();
	const id = 'b'.repeat(32);

	for (const tail of ['a{b', 'a}b', 'a{b}c']) {
		const emu = `https://${id}.invalid/${tail}`;
		const expectedPath = new URL(emu).pathname;
		assert.equal(
			displayExtensionURL(emu),
			`chrome-extension://${id}${expectedPath}`,
			`displayExtensionURL mismatch for ${tail}`,
		);
		assert.equal(
			chromeExtensionURL(id, tail),
			`chrome-extension://${id}${expectedPath}`,
			`chromeExtensionURL mismatch for ${tail}`,
		);
	}

	// Exhaustive printable ASCII path-char parity check (33..126)
	for (let c = 33; c <= 126; c++) {
		const ch = String.fromCharCode(c);
		const emu = `https://${id}.invalid/a${ch}b`;
		const parsed = new URL(emu);
		const expected = `chrome-extension://${id}${parsed.pathname}${parsed.search}${parsed.hash}`;
		assert.equal(
			displayExtensionURL(emu),
			expected,
			`ASCII mismatch for charCode ${c} (${ch})`,
		);
	}
});
