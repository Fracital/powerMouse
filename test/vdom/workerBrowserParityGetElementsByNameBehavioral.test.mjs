import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualElement, VirtualNode } from './src/vdom/VirtualDOM.ts';
				export { installWorkerBrowserParityApis } from './src/vdom/WorkerBrowserParityApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('document.getElementsByName safely escapes backslashes, quotes, newlines, and brackets', async () => {
	const {
		VirtualDocument,
		VirtualElement,
		VirtualNode,
		installWorkerBrowserParityApis,
	} = await loadModule();
	installWorkerBrowserParityApis({
		target: {},
		nodeProto: VirtualNode.prototype,
		elementProto: VirtualElement.prototype,
		documentProto: VirtualDocument.prototype,
		currentUrl: () => 'https://example.test/',
	});
	const doc = new VirtualDocument();
	const html = doc.documentElement ?? doc.createElement('html');
	if (!doc.documentElement) doc.appendChild(html);
	const body = doc.body ?? doc.createElement('body');
	if (!doc.body) html.appendChild(body);

	const names = ['email', 'a\\', 'a\\"', 'a\nb', 'a\rb', 'a\fb', 'a]b', ''];
	const byName = new Map();
	for (const n of names) {
		const el = doc.createElement('input');
		el.setAttribute('name', n);
		body.appendChild(el);
		byName.set(n, el);
	}

	for (const n of names) {
		const list = doc.getElementsByName(n);
		assert.equal(list.length, 1, `expected 1 match for ${JSON.stringify(n)}`);
		assert.equal(
			list[0],
			byName.get(n),
			`wrong element for ${JSON.stringify(n)}`,
		);
	}

	assert.equal(doc.getElementsByName('missing').length, 0);
});
