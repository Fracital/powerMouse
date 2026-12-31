import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod(entry, name) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w610-beh-'));
	const out = path.join(dir, `${name}.mjs`);
	await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('metaHints ignores Accept-CH/Delegate-CH in comments, attributes, and script/style tags', async () => {
	const { mod, cleanup } = await loadMod('src/server/clientHints.ts', 'hints');
	try {
		const html = [
			'<!-- <meta http-equiv="Accept-CH" content="Sec-CH-UA-Model"> -->',
			"<img alt=\"<meta http-equiv='Accept-CH' content='Sec-CH-UA-Platform'>\">",
			'<script>var s = "<meta http-equiv=\\"Accept-CH\\" content=\\"Sec-CH-UA-Arch\\">";</script>',
			'<style>/* <meta http-equiv="Accept-CH" content="Sec-CH-UA-Bitness"> */</style>',
			'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Full-Version">',
		].join('\n');
		const res = mod.metaHints(html);
		assert.deepEqual(res.accept, ['sec-ch-ua-full-version']);
		assert.equal(res.delegate.size, 0);

		// unclosed comment ignores trailing meta tag
		const unclosed = mod.metaHints(
			'<!-- <meta http-equiv="Accept-CH" content="Sec-CH-UA-Model">',
		);
		assert.deepEqual(unclosed.accept, []);
	} finally {
		await cleanup();
	}
});

test('metaPolicies ignores CSP meta tags in comments, attributes, and script/style tags', async () => {
	const { mod, cleanup } = await loadMod(
		'src/server/contentPolicies.ts',
		'policies',
	);
	try {
		const html = [
			'<html><head>',
			'<!-- <meta http-equiv="Content-Security-Policy" content="default-src \'none\'"> -->',
			'<meta name="desc" content="<meta http-equiv=\'Content-Security-Policy\' content=\'script-src none\'>">',
			'<script>const x = "<meta http-equiv=\\"Content-Security-Policy\\" content=\\"img-src none\\">";</script>',
			'<style>/* <meta http-equiv="Content-Security-Policy" content="font-src none"> */</style>',
			'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">',
			'</head><body></body></html>',
		].join('\n');
		const policies = mod.metaPolicies(html);
		assert.equal(policies.length, 1);
		assert.ok(policies[0].directives.has('default-src'));
	} finally {
		await cleanup();
	}
});
