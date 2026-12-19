import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let scopedCss;
let vdom;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w23-site-sweep-'));
	const scopedOut = path.join(tmpDir, 'ScopedCSS.mjs');
	const vdomOut = path.join(tmpDir, 'VirtualDOM.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/ScopedCSS.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scopedOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/VirtualDOM.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: vdomOut,
			logLevel: 'silent',
		}),
	]);
	scopedCss = await import(pathToFileURL(scopedOut).href);
	vdom = await import(pathToFileURL(vdomOut).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w23 site sweep regressions and hot-path helpers', () => {
	test('scopeCSS LRU cache hits cleanly and separates options', () => {
		scopedCss.clearScopedCSSCache();
		const css = '.card { color: red; background-color: #fff; }';
		const optsA = { instanceId: 'w23-a', scopeRemUnits: true };
		const optsB = { instanceId: 'w23-b', scopeRemUnits: true };

		const first = scopedCss.scopeCSS(css, optsA);
		let stats = scopedCss.getScopedCSSCacheStats();
		assert.equal(stats.misses, 1);
		assert.equal(stats.hits, 0);
		assert.equal(stats.entries, 1);

		const second = scopedCss.scopeCSS(css, optsA);
		stats = scopedCss.getScopedCSSCacheStats();
		assert.equal(stats.misses, 1);
		assert.equal(stats.hits, 1);
		assert.equal(second.css, first.css);

		const third = scopedCss.scopeCSS(css, optsB);
		stats = scopedCss.getScopedCSSCacheStats();
		assert.equal(stats.misses, 2);
		assert.equal(stats.entries, 2);
		assert.equal(typeof third.css, 'string');
	});

	test('VirtualElement style camelToKebab memoization preserves all edge cases', () => {
		const doc = new vdom.VirtualDocument();
		const el = doc.createElement('div');

		el.style.backgroundColor = 'rgb(1, 2, 3)';
		assert.equal(el.style.getPropertyValue('background-color'), 'rgb(1, 2, 3)');
		assert.equal(el.style.backgroundColor, 'rgb(1, 2, 3)');

		el.style.cssFloat = 'left';
		assert.equal(el.style.getPropertyValue('float'), 'left');

		el.style.webkitTransform = 'scale(1)';
		assert.equal(el.style.getPropertyValue('-webkit-transform'), 'scale(1)');

		el.style.color = 'white';
		assert.equal(el.style.color, 'white');
		// Repeat reads hit cache
		for (let i = 0; i < 50; i++) {
			assert.equal(el.style.backgroundColor, 'rgb(1, 2, 3)');
			assert.equal(el.style.color, 'white');
		}
	});

	test('VirtualElement dataset kebabToCamel/camelToKebab round-trip', () => {
		const doc = new vdom.VirtualDocument();
		const el = doc.createElement('div');
		el.dataset.testItemId = '42';
		el.dataset.plain = 'ok';
		assert.equal(el.getAttribute('data-test-item-id'), '42');
		assert.equal(el.getAttribute('data-plain'), 'ok');
		assert.equal(el.dataset.testItemId, '42');
		assert.equal(el.dataset.plain, 'ok');
		assert.deepEqual(Object.keys(el.dataset).sort(), ['plain', 'testItemId']);
	});

	test('isKnownCssStyleProperty handles standard, webkit, and non-standard prefixes', () => {
		assert.equal(vdom.isKnownCssStyleProperty('display'), true);
		assert.equal(vdom.isKnownCssStyleProperty('backgroundColor'), true);
		assert.equal(vdom.isKnownCssStyleProperty('cssFloat'), true);
		assert.equal(vdom.isKnownCssStyleProperty('webkitTransform'), true);
		assert.equal(vdom.isKnownCssStyleProperty('--custom-prop'), false);
		assert.equal(vdom.isKnownCssStyleProperty('MozBoxSizing'), false);
		assert.equal(vdom.isKnownCssStyleProperty('msFlex'), false);
	});

	test('custom element tag (archive.org app-root) is preserved in VirtualDocument', () => {
		const doc = new vdom.VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		doc.appendChild(html);
		html.appendChild(body);
		const root = doc.createElement('app-root');
		root.setAttribute('data-app', 'ia');
		body.appendChild(root);
		assert.equal(root.tagName.toLowerCase(), 'app-root');
		assert.equal(doc.querySelector('app-root'), root);
		assert.equal(root.getAttribute('data-app'), 'ia');
	});
});
