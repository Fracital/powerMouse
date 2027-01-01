import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOfflineBrowser() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { createVirtualPage } from './src/vdom/OfflineBrowser';
				export { VirtualEvent } from './src/vdom/VirtualDOM';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('createVirtualPage validates transport/html requirements and HTTP errors', async () => {
	const { createVirtualPage } = await loadOfflineBrowser();

	await assert.rejects(
		() => createVirtualPage('https://offline.test/', null),
		/requires either options\.html or a fetch transport/,
	);

	await assert.rejects(
		() =>
			createVirtualPage('https://offline.test/missing', {
				fetch: async () => ({
					ok: false,
					status: 404,
					text: async () => 'not found',
				}),
			}),
		/Failed to fetch https:\/\/offline\.test\/missing: HTTP 404/,
	);
});

test('createVirtualPage loads cyclic @import sheets once in cascade order and supports page lifecycle', async () => {
	const { createVirtualPage, VirtualEvent } = await loadOfflineBrowser();
	const fetched = [];
	const sheets = new Map([
		[
			'https://offline.test/main.css',
			'@import url("base.css"); .box { color: blue; }',
		],
		[
			'https://offline.test/base.css',
			'@import url("main.css"); .box { color: red; padding: 4px; }',
		],
	]);

	const page = await createVirtualPage('https://offline.test/', {
		html: '<!doctype html><html><head><link rel="stylesheet" href="/main.css"></head><body><div id="b" class="box">hi</div></body></html>',
		fetch: async (url) => {
			fetched.push(url);
			const body = sheets.get(url);
			return body
				? { ok: true, status: 200, text: async () => body }
				: { ok: false, status: 404, text: async () => '' };
		},
	});

	assert.equal(page.origin, 'https://offline.test');
	assert.equal(page.isDisposed, false);
	assert.deepEqual(fetched, [
		'https://offline.test/main.css',
		'https://offline.test/base.css',
	]);

	const box = page.getElementById('b');
	assert.ok(box);
	assert.equal(page.querySelector('.box'), box);
	assert.equal(page.querySelectorAll('.box').length, 1);
	assert.equal(page.getElementsByClassName('box').length, 1);
	assert.equal(page.getElementsByTagName('div').length, 1);

	const computed = page.getComputedStyle(box);
	assert.equal(computed.getPropertyValue('color'), 'blue');
	assert.equal(computed.getPropertyValue('padding'), '4px');
	assert.ok(page.getMatchedRules(box).length >= 2);

	let clicked = false;
	box.addEventListener('click', () => {
		clicked = true;
	});
	page.dispatchEvent(box, new VirtualEvent('click'));
	assert.equal(clicked, true);

	page.addStyleSheet('.box { display: flex; }');
	assert.equal(page.getComputedStyle(box).getPropertyValue('display'), 'flex');
	assert.match(page.serialize(), /id="b"/);

	page.dispose();
	assert.equal(page.isDisposed, true);
});
