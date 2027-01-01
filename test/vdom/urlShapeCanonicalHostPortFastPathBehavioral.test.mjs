import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadUrlShape() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					fastCanonicalHost,
					fastCanonicalOrigin,
					fastHttpStripHash,
				} from './src/urlShape.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('fastCanonicalHost handles valid ASCII ports and rejects edge cases to new URL()', async () => {
	const { fastCanonicalHost, fastCanonicalOrigin, fastHttpStripHash } =
		await loadUrlShape();

	const fastCases = [
		'https://example.com',
		'https://sub.example.com/path?q=1#h',
		'http://example.com:80',
		'https://example.com:443',
		'https://example.com:8443',
		'http://example.com:8080/path?a=1#frag',
		'https://api.example.com:65535',
		'http://example.com:0',
		'https://example.com:8443?q=1',
		'https://example.com:8443#hash',
	];
	for (const url of fastCases) {
		assert.equal(fastCanonicalHost(url), new URL(url).hostname, url);
	}

	const fallbackCases = [
		'https://example.com:',
		'https://example.com:/',
		'https://example.com:65536',
		'https://example.com:99999',
		'https://example.com:abc',
		'http://user:pass@example.com:8080/',
		'http://user.name:pass@example.com:8080/',
		'http://[::1]:8080/',
		'http://127.0.0.1:8080/',
		'https://EXAMPLE.COM:8080/',
		'ws://example.com:8080/',
		'https://xn--bcher-kva.ch:8080/',
	];
	for (const url of fallbackCases) {
		assert.equal(fastCanonicalHost(url), null, url);
	}

	// Preserve existing contracts on sibling helpers that expect no port.
	assert.equal(fastCanonicalOrigin('https://example.com:8443'), null);
	assert.equal(fastHttpStripHash('https://example.com:8443/a#b'), null);
});

test('fastCanonicalHost beats new URL().hostname on ported origins', async () => {
	const { fastCanonicalHost } = await loadUrlShape();
	const cases = [
		['with_port_8443', 'https://sub.example.com:8443'],
		['default_port_443', 'https://sub.example.com:443'],
	];

	for (const [label, input] of cases) {
		let sink = 0;
		for (let i = 0; i < 500; i++) {
			sink += fastCanonicalHost(input).length + new URL(input).hostname.length;
		}
		const tFast = [];
		const tUrl = [];
		const iters = 5000;
		for (let r = 0; r < 15; r++) {
			const measFast = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += fastCanonicalHost(input).length;
				return ((performance.now() - t0) * 1000) / iters;
			};
			const measUrl = () => {
				const t0 = performance.now();
				for (let i = 0; i < iters; i++) sink += new URL(input).hostname.length;
				return ((performance.now() - t0) * 1000) / iters;
			};
			if (r % 2 === 0) {
				tFast.push(measFast());
				tUrl.push(measUrl());
			} else {
				tUrl.push(measUrl());
				tFast.push(measFast());
			}
		}
		tFast.sort((a, b) => a - b);
		tUrl.sort((a, b) => a - b);
		assert.ok(sink > 0);
		assert.ok(
			tFast[7] < tUrl[7],
			`${label}: expected fast p50 (${tFast[7].toFixed(3)}us) < URL p50 (${tUrl[7].toFixed(3)}us)`,
		);
	}
});
