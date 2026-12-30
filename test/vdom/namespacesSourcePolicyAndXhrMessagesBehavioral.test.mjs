import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('namespaces exports standard HTML and SVG URIs', async () => {
	const { HTML_NAMESPACE, SVG_NAMESPACE } = await load(
		'src/inject/dom/namespaces.ts',
	);
	assert.equal(HTML_NAMESPACE, 'http://www.w3.org/1999/xhtml');
	assert.equal(SVG_NAMESPACE, 'http://www.w3.org/2000/svg');
});

test('sourcePolicy resolves rel=noreferrer on links/forms and referrerpolicy on links only', async () => {
	const { sourcePolicy } = await load('src/inject/dom/sourcePolicy.ts');
	const el = (nodeName, attrs, form) => ({
		nodeName,
		form,
		getAttribute: (k) => attrs[k] ?? null,
	});

	assert.equal(sourcePolicy(null), '');
	assert.equal(
		sourcePolicy(el('A', { rel: 'noopener noreferrer' })),
		'no-referrer',
	);
	assert.equal(
		sourcePolicy(el('AREA', { referrerpolicy: 'SAME-ORIGIN' })),
		'same-origin',
	);
	assert.equal(sourcePolicy(el('A', { referrerpolicy: 'bogus-policy' })), '');
	assert.equal(
		sourcePolicy(el('BUTTON', {}, el('FORM', { rel: 'noreferrer' }))),
		'no-referrer',
	);
	assert.equal(sourcePolicy(el('FORM', { referrerpolicy: 'unsafe-url' })), '');
});

test('xhrMessage formats XMLHttpRequest error messages with optional detail', async () => {
	const { xhrMessage } = await load('src/inject/dom/xhrMessages.ts');
	assert.ok(xhrMessage('timeout').includes("set the 'timeout' property"));
	assert.ok(xhrMessage('withCredentials').includes('UNSENT or OPENED'));
	assert.ok(xhrMessage('responseText', 'json').includes("(was 'json')"));
	assert.ok(xhrMessage('responseXML', 'blob').includes("(was 'blob')"));
	assert.ok(xhrMessage('responseTypeValue', 'xyz').includes("'xyz'"));
	assert.ok(xhrMessage('overrideMimeType').includes('overrideMimeType'));
	assert.equal(
		xhrMessage('url'),
		"Failed to execute 'open' on 'XMLHttpRequest': Invalid URL",
	);
});
