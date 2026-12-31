import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadOfflineBrowser() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { createVirtualPage } from './src/vdom/OfflineBrowser.ts';
				export { VirtualEvent } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/OfflineBrowser.ts behavioral', () => {
	test('createVirtualPage validates input and handles fetch errors', async () => {
		const { createVirtualPage } = await loadOfflineBrowser();

		await assert.rejects(
			() => createVirtualPage('https://app.example/'),
			/requires either options\.html or a fetch transport/,
		);
		await assert.rejects(
			() =>
				createVirtualPage('https://app.example/404', {
					fetch: async () => ({
						ok: false,
						status: 404,
						text: async () => 'missing',
					}),
				}),
			/HTTP 404/,
		);
	});

	test('createVirtualPage parses HTML, loads linked CSS, computes styles, dispatches events, and disposes', async () => {
		const { createVirtualPage, VirtualEvent } = await loadOfflineBrowser();

		const page = await createVirtualPage('https://app.example/home', {
			instanceId: 'ob-1',
			fetch: async (url) => {
				if (url === 'https://app.example/home') {
					return {
						ok: true,
						status: 200,
						text: async () => `
							<!doctype html>
							<html>
								<head>
									<link rel="stylesheet" href="/site.css">
									<style>/* leading */ .lead { font-weight: 700; }</style>
								</head>
								<body>
									<div id="app" class="lead">Hello</div>
								</body>
							</html>
						`,
					};
				}
				if (url === 'https://app.example/site.css') {
					return {
						ok: true,
						status: 200,
						text: async () => '#app { color: rgb(1, 2, 3); }',
					};
				}
				return { ok: false, status: 404, text: async () => '' };
			},
		});

		assert.equal(page.origin, 'https://app.example');
		assert.equal(page.isDisposed, false);
		const app = page.getElementById('app');
		assert.equal(app, page.querySelector('#app'));
		assert.equal(page.querySelectorAll('.lead').length, 1);
		assert.equal(page.getElementsByClassName('lead').length, 1);
		assert.equal(page.getElementsByTagName('div').length, 1);

		const style = page.getComputedStyle(app);
		assert.equal(style.getPropertyValue('color'), 'rgb(1, 2, 3)');
		assert.equal(style.getPropertyValue('font-weight'), '700');

		page.addStyleSheet('#app { padding: 6px; }');
		assert.equal(page.getComputedStyle(app).getPropertyValue('padding'), '6px');

		let fired = false;
		app.addEventListener('ping', () => {
			fired = true;
		});
		assert.equal(page.dispatchEvent(app, new VirtualEvent('ping')), true);
		assert.equal(fired, true);
		assert.equal(page.serialize().includes('Hello'), true);

		page.dispose();
		assert.equal(page.isDisposed, true);
	});
});
