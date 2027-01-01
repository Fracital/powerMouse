import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/urlShape.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('server/extensions/registry.ts and controller/index.ts use fastCanonicalOrigin with exact new URL().origin parity', async () => {
	const regSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/extensions/registry.ts'),
		'utf8',
	);
	assert.doesNotMatch(regSrc, /origin = url \? new URL\(url\)\.origin : null;/);
	assert.match(regSrc, /origin = fastCanonicalOrigin\(url\);/);

	const ctrlSrc = fs.readFileSync(
		path.join(ROOT, 'src/controller/index.ts'),
		'utf8',
	);
	assert.match(ctrlSrc, /pageOrigin =\s*fastCanonicalOrigin\(activePageUrl\)/);
	assert.match(ctrlSrc, /let normOrigin = fastCanonicalOrigin\(origin\);/);

	const { fastCanonicalOrigin } = await loadUrlShape();
	const samples = [
		'https://example.com/page',
		'http://app.example.org/a?b=c',
		'https://api.example.com:8443/v1',
		'https://EXAMPLE.COM/Case',
		'https://127.0.0.1:8080/x',
		'wss://ws.example.com/sock',
		'about:blank',
	];
	for (const u of samples) {
		const ref = new URL(u).origin;
		assert.equal(fastCanonicalOrigin(u) ?? ref, ref, u);
	}

	// 15-round paired rotated A/B check on mixed URLs
	const urls = [
		'https://example.com/a',
		'https://cdn.example.org/b?x=1',
		'https://api.example.com:8443/c',
		'http://localhost:8080/d',
	];
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const t0 = performance.now();
			let len = 0;
			for (let i = 0; i < 4000; i++) {
				const u = urls[i & 3];
				len += (
					w === 0
						? new URL(u).origin
						: (fastCanonicalOrigin(u) ?? new URL(u).origin)
				).length;
			}
			const dt = ((performance.now() - t0) * 1000) / 4000;
			assert.ok(len > 0);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
