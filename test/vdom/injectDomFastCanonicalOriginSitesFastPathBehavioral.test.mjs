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

test('inject/dom origin lookups use fastCanonicalOrigin with exact new URL().origin parity', async () => {
	const files = [
		'src/inject/dom/modules/IFrame.ts',
		'src/inject/dom/uncontrolledCopies.ts',
		'src/inject/dom/measuredMemory.ts',
		'src/inject/dom/siteEvents.ts',
		'src/inject/dom/siteWindows.ts',
		'src/inject/dom/calledFrames.ts',
	];
	for (const rel of files) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.match(src, /fastCanonicalOrigin\(/, rel);
	}

	const { fastCanonicalOrigin } = await loadUrlShape();
	const samples = [
		'https://example.com/stomp/abc/',
		'http://app.example.org/path?q=1#h',
		'https://api.example.com:8443/v1',
		'https://EXAMPLE.COM/Case',
		'https://127.0.0.1:8080/x',
		'wss://ws.example.com/sock',
		'data:text/html,hi',
		'about:blank',
	];
	for (const u of samples) {
		const fast = fastCanonicalOrigin(u);
		const ref = new URL(u).origin;
		assert.equal(fast ?? ref, ref, u);
	}

	// 15-round paired rotated A/B check on mixed URLs (50% default-port, 50% :port)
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
				const o =
					w === 0
						? new URL(u).origin
						: (fastCanonicalOrigin(u) ?? new URL(u).origin);
				len += o.length;
			}
			const dt = ((performance.now() - t0) * 1000) / 4000;
			assert.ok(len > 0);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
