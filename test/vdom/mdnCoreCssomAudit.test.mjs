import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const domCorePath = `${outDir}mdn-core-audit-dom.mjs`;
const cssomPath = `${outDir}mdn-core-audit-cssom.mjs`;

await Promise.all([
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnDomCore.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: domCorePath,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnCssomObservers.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: cssomPath,
		logLevel: 'silent',
	}),
]);

const { VirtualAbortController, VirtualAbortSignal } = await import(
	pathToFileURL(domCorePath).href
);
const { VirtualCSSStyleSheet, VirtualMediaQueryList } = await import(
	pathToFileURL(cssomPath).href
);

describe('mdnDomCore & mdnCssomObservers audit fixes', () => {
	test('VirtualCSSMediaRule mutations invalidate parentStyleSheet._rawCssText', () => {
		const sheet = new VirtualCSSStyleSheet();
		sheet.replaceSync('@media (min-width: 1px) { .a { color: red; } }');
		assert.equal(typeof sheet._rawCssText, 'string');

		const mediaRule = sheet.cssRules[0];
		mediaRule.insertRule('.b { color: blue; }', 1);
		assert.equal(sheet._rawCssText, null);

		sheet._rawCssText = 'stale';
		mediaRule.deleteRule(0);
		assert.equal(sheet._rawCssText, null);

		sheet._rawCssText = 'stale';
		mediaRule.conditionText = '(min-width: 500px)';
		assert.equal(sheet._rawCssText, null);
		assert.equal(mediaRule.conditionText, '(min-width: 500px)');
	});

	test('VirtualMediaQueryList.evaluate still dispatches change listeners when onchange throws', () => {
		const mql = new VirtualMediaQueryList('(min-width: 600px)', {
			width: 400,
			height: 800,
		});
		const seen = [];
		const boom = new Error('onchange boom');
		mql.onchange = () => {
			throw boom;
		};
		mql.addEventListener('change', (ev) => seen.push(ev.matches));

		assert.throws(
			() => mql.evaluate({ width: 800, height: 800 }),
			(err) => err === boom,
		);
		assert.deepEqual(seen, [true]);
	});

	test('VirtualAbortSignal._abort still dispatches abort listeners and AbortSignal.any when onabort throws', () => {
		const c1 = new VirtualAbortController();
		const c2 = new VirtualAbortController();
		const anySig = VirtualAbortSignal.any([c1.signal, c2.signal]);
		const seen = [];
		const boom = new Error('onabort boom');

		c1.signal.onabort = () => {
			throw boom;
		};
		c1.signal.addEventListener('abort', () => seen.push('listener'));

		assert.throws(
			() => c1.abort('stop'),
			(err) => err === boom,
		);
		assert.deepEqual(seen, ['listener']);
		assert.equal(anySig.aborted, true);
		assert.equal(anySig.reason, 'stop');
	});
});
