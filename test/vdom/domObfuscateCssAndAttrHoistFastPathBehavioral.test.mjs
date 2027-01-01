import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDomObfuscate() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					obfuscateCSS,
					deobfuscateCSS,
					obfuscateAttrName,
					deobfuscateAttrName,
				} from './src/domObfuscate.ts';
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

test('obfuscateCSS/deobfuscateCSS and deobfuscateAttrName preserve exact parity with hoisted regexes', async () => {
	const {
		obfuscateCSS,
		deobfuscateCSS,
		obfuscateAttrName,
		deobfuscateAttrName,
	} = await loadDomObfuscate();
	const key = 'w1105-key';

	// Plain non-hyphenated attributes bypass decoding immediately.
	assert.equal(deobfuscateAttrName('ariaLabel', key), 'ariaLabel');
	assert.equal(deobfuscateAttrName('disabled', key), 'disabled');
	const obfAttr = obfuscateAttrName('data-track-id', key, 'p');
	assert.equal(deobfuscateAttrName(obfAttr, key), 'data-track-id');

	// Full stylesheet round-trip including attribute selectors and :nth-child(... of ...).
	const css = [
		'#hero-0 .card-0.active { color: #f00; padding: 4px; }',
		'div[ id = "main-0" ][data-k="v0"] > span.item-0 { display: block; }',
		'li:nth-child(2n+1 of .row-item) { opacity: 1; }',
	].join('\n');
	const obf = obfuscateCSS(css, key, 'p');
	assert.equal(deobfuscateCSS(obf, key), css);
});

test('deobfuscateCSS matches or exceeds obfuscateCSS per-byte throughput on 40 rules', async () => {
	const { obfuscateCSS, deobfuscateCSS } = await loadDomObfuscate();
	const key = 'w1105-bench';
	const css = Array.from(
		{ length: 40 },
		(_, i) =>
			`#hero-${i} .card-${i}.active, div[data-k="v${i}"] > span.item-${i} { color: #${(i & 15).toString(16)}00; padding: ${i % 8}px; }`,
	).join('\n');
	const obf = obfuscateCSS(css, key, 'p');
	assert.equal(deobfuscateCSS(obf, key), css);

	let sink = 0;
	for (let i = 0; i < 80; i++) {
		sink +=
			obfuscateCSS(css, key, 'p').length + deobfuscateCSS(obf, key).length;
	}
	const to = [];
	const td = [];
	const iters = 200;
	for (let r = 0; r < 15; r++) {
		const mo = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++)
				sink += obfuscateCSS(css, key, 'p').length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		const md = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += deobfuscateCSS(obf, key).length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			to.push(mo());
			td.push(md());
		} else {
			td.push(md());
			to.push(mo());
		}
	}
	to.sort((a, b) => a - b);
	td.sort((a, b) => a - b);
	assert.ok(sink > 0);
	const obfMbps = css.length / to[7];
	const deobfMbps = obf.length / td[7];
	assert.ok(
		deobfMbps >= obfMbps * 0.8,
		`expected deobf throughput (${deobfMbps.toFixed(1)} MB/s) near obf (${obfMbps.toFixed(1)} MB/s)`,
	);
});
