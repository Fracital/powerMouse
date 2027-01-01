import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadClientHints() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1021-beh-'));
	const out = path.join(dir, 'clientHints.mjs');
	await build({
		entryPoints: ['src/server/clientHints.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('clientHints metaHints guards meta loop with HINT_META_RE', () => {
	const src = readFileSync('src/server/clientHints.ts', 'utf8');
	assert.ok(src.includes('if (!HINT_META_RE.test(tag)) continue;'));
});

test('metaHints parses accept-ch and delegate-ch in head while ignoring body meta tags', async () => {
	const { dir, mod } = await loadClientHints();
	try {
		const html = [
			'<!doctype html><html><head>',
			...Array.from(
				{ length: 20 },
				(_, i) => `<meta name="og:p${i}" content="v${i}">`,
			),
			'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Model, DPR">',
			'<meta http-equiv="Delegate-CH" content="sec-ch-ua-full-version https://cdn.example">',
			'</head><body>',
			'<meta http-equiv="Accept-CH" content="Width">',
			'</body></html>',
		].join('');
		const res = mod.metaHints(html);
		assert.deepEqual(res.accept, ['sec-ch-ua-model', 'dpr']);
		assert.deepEqual(res.delegate.get('sec-ch-ua-full-version'), [
			'https://cdn.example',
		]);
		assert.equal(res.accept.includes('width'), false);

		const missHtml =
			'<html><head><meta name="description" content="plain"></head><body></body></html>';
		const miss = mod.metaHints(missHtml);
		assert.deepEqual(miss.accept, []);
		assert.equal(miss.delegate.size, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
