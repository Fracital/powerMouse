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

async function loadAttrs() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-direct-attrs-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export { resolveMaybe } from ${JSON.stringify(join(rootDir, 'src/direct/attrs.ts'))};\n`,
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

test('resolveMaybe matches new URL for percent-encoded dot-segments, quotes, and query strings', async () => {
	const { resolveMaybe } = await loadAttrs();
	const base = 'https://cdn.example.com/dir/page.html';
	const cases = [
		'https://cdn.example.com/a/%2e%2e/b',
		'https://cdn.example.com/a/b?x=1&y=2',
		'https://cdn.example.com/a/b?next=/../c',
		"https://cdn.example.com/a/b?q='hi'",
		'/a/%2e%2e/b',
		'/a/.?x=1',
		'/a/..?x=1',
		'/a/b?x=1&y=/../z',
		"/a/b?q='hi'",
		'/assets/app.js?v=123',
		'/a/b/c?k=v&m=n',
	];

	for (const raw of cases) {
		assert.equal(
			resolveMaybe(raw, base),
			new URL(raw, base).href,
			`mismatch for ${raw}`,
		);
	}
});
