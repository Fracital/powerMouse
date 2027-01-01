import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadVirtualDOM() {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, 'src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('element querySelectorAll bounded subtree walk matches doc-wide order on small and large subtrees', () => {
	const { parseHTMLDocument } = loadVirtualDOM();
	let cards = '';
	for (let i = 0; i < 80; i++) {
		cards += `<article class="card" data-i="${i}"><h2>Title ${i}</h2><a class="btn-primary" data-link="${i}" href="/x">Go</a></article>`;
	}
	const doc = parseHTMLDocument(
		`<!doctype html><html><body><div id="container">${cards}</div><div id="empty"></div><a class="btn-primary" id="self"><a class="btn-primary" data-link="nested">Nested</a></a></body></html>`,
		'https://example.test/',
	);

	// Warm tag/class caches so candidates.length > 16 (HTML5 auto-closes nested <a>, yielding 82).
	assert.equal(doc.querySelectorAll('a.btn-primary').length, 82);

	const art = doc.querySelector('article[data-i="42"]');
	const artLinks = art.querySelectorAll('a.btn-primary');
	assert.equal(artLinks.length, 1);
	assert.equal(artLinks[0].getAttribute('data-link'), '42');

	// Large container exceeds the 64-node budget and falls back cleanly in document order.
	const container = doc.getElementById('container');
	const allLinks = container.querySelectorAll('a.btn-primary');
	assert.equal(allLinks.length, 80);
	for (let i = 0; i < 80; i++) {
		assert.equal(allLinks[i].getAttribute('data-link'), String(i));
	}

	assert.equal(
		doc.getElementById('empty').querySelectorAll('a.btn-primary').length,
		0,
	);

	// Element itself is never included in its own querySelectorAll result.
	const self = doc.getElementById('self');
	const selfMatches = self.querySelectorAll('a.btn-primary');
	assert.equal(selfMatches.length, 1);
	assert.equal(selfMatches[0].getAttribute('data-link'), 'nested');
});
