import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom(sourceOverride) {
	const dir = path.join(ROOT, 'src/vdom');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 'VirtualDOM.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: source,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'VirtualDOM.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
	);
}

function pct(values, p) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

test('resolveElementUrl skips try/catch TypeError throws on relative URLs with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/VirtualDOM.ts'),
		'utf8',
	);
	assert.match(newSrc, /function hasUrlScheme\(/);

	const oldSrc = newSrc.replace(
		/if \(hasUrlScheme\(trimmed\)\) \{[\s\S]*?return raw;\n\}/,
		`try {\n\t\treturn new URL(trimmed).href;\n\t} catch {\n\t\t// Resolve relative URLs against the document base URL when hierarchical.\n\t}\n\tif (base && base !== 'about:blank') {\n\t\ttry {\n\t\t\treturn new URL(trimmed, base).href;\n\t\t} catch {\n\t\t\treturn raw;\n\t\t}\n\t}\n\treturn raw;\n}`,
	);
	assert.notEqual(oldSrc, newSrc);

	const [oldMod, newMod] = await Promise.all([
		loadVdom(oldSrc),
		loadVdom(newSrc),
	]);

	const cases = [
		null,
		'',
		'   ',
		'../api/v2/items?sort=asc#top',
		'/assets/hero.webp',
		'//cdn.example.com/app.js',
		'relative/page.html',
		'foo/a:b',
		'https://cdn.example.com/app.js',
		'mailto:test@example.com',
		'data:text/plain,hello',
		'javascript:void(0)',
		'http://[invalid',
	];

	for (const base of ['https://example.com/dir/page.html', 'about:blank', '']) {
		const oDoc = new oldMod.VirtualDocument(base);
		const nDoc = new newMod.VirtualDocument(base);
		const oA = oDoc.createElement('a');
		const nA = nDoc.createElement('a');
		for (const raw of cases) {
			if (raw === null) {
				oA.removeAttribute('href');
				nA.removeAttribute('href');
			} else {
				oA.setAttribute('href', raw);
				nA.setAttribute('href', raw);
			}
			assert.equal(nA.href, oA.href, `mismatch base=${base} raw=${raw}`);
		}
	}

	// 15-round paired/rotated A/B check across relative, root-relative, and absolute URLs.
	const oDoc = new oldMod.VirtualDocument('https://example.com/dir/page.html');
	const nDoc = new newMod.VirtualDocument('https://example.com/dir/page.html');
	const oEl = oDoc.createElement('a');
	const nEl = nDoc.createElement('a');

	for (const [name, attr, val] of [
		['rel_href', 'href', '../api/v2/items?sort=asc#top'],
		['root_rel_src', 'src', '/assets/hero.webp'],
		['abs_src', 'src', 'https://cdn.example.com/app.js'],
	]) {
		oEl.setAttribute(attr, val);
		nEl.setAttribute(attr, val);
		const oT = [];
		const nT = [];
		let oSink = 0;
		let nSink = 0;
		const iters = 2000;
		for (let r = 0; r < 15; r++) {
			for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
				const el = w === 0 ? oEl : nEl;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < iters; i++) {
					acc += el[attr].length;
				}
				const dt = ((performance.now() - t0) * 1000) / iters;
				if (w === 0) {
					oT.push(dt);
					oSink += acc;
				} else {
					nT.push(dt);
					nSink += acc;
				}
			}
		}
		assert.equal(nSink, oSink, `sink mismatch for ${name}`);
		assert.ok(pct(nT, 0.5) > 0 && pct(oT, 0.5) > 0);
	}
});
