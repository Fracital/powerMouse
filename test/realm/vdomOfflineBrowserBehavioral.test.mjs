import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadOfflineBrowser() {
	const res = await esbuild.build({
		entryPoints: ['src/vdom/OfflineBrowser.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('createVirtualPage parses HTML/style, computes styles, adds stylesheets, serializes, and guards dispose', async () => {
	const { createVirtualPage } = await loadOfflineBrowser();

	const page = await createVirtualPage('https://example.com/app', {
		html:
			'<!doctype html><html><head>' +
			'<title>Offline Test</title>' +
			'<style>.card { color: rgb(1, 2, 3); padding: 8px; } #hero { display: flex; }</style>' +
			'</head><body>' +
			'<div id="hero" class="card"><span id="msg">hello</span></div>' +
			'</body></html>',
	});

	assert.equal(page.origin, 'https://example.com');
	assert.equal(page.document.title, 'Offline Test');
	const hero = page.getElementById('hero');
	const msg = page.querySelector('#msg');
	assert.ok(hero !== null);
	assert.ok(msg !== null);
	assert.equal(msg.textContent, 'hello');

	const computed = page.getComputedStyle(hero);
	assert.equal(computed.getPropertyValue('display'), 'flex');
	assert.equal(computed.getPropertyValue('padding'), '8px');
	assert.equal(computed.getPropertyValue('color'), 'rgb(1, 2, 3)');

	page.addStyleSheet('#msg { font-weight: bold; }');
	assert.equal(
		page.getComputedStyle(msg).getPropertyValue('font-weight'),
		'bold',
	);

	assert.match(page.serialize(), /id="hero"/);
	assert.equal(page.isDisposed, false);
	page.dispose();
	assert.equal(page.isDisposed, true);
	assert.throws(() => page.querySelector('#hero'), /disposed/i);
});
