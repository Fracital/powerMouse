import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

function createDocWithBody(VirtualDocument) {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

test('focus, blur, and activeElement transitions follow HTML order (E129)', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = createDocWithBody(VirtualDocument);
	const i1 = doc.createElement('input');
	const i2 = doc.createElement('input');
	doc.body.appendChild(i1);
	doc.body.appendChild(i2);

	const log = [];
	i1.addEventListener('focus', () => log.push('i1-focus'));
	i1.addEventListener('blur', () => log.push('i1-blur'));
	i2.addEventListener('focus', () => log.push('i2-focus'));
	i2.addEventListener('blur', () => log.push('i2-blur'));

	assert.equal(doc.activeElement, doc.body);

	i1.focus();
	assert.equal(doc.activeElement, i1);
	assert.deepEqual(log, ['i1-focus']);

	// Focusing the already active element is a no-op.
	i1.focus();
	assert.deepEqual(log, ['i1-focus']);

	i2.focus();
	assert.equal(doc.activeElement, i2);
	assert.deepEqual(log, ['i1-focus', 'i1-blur', 'i2-focus']);

	// Blurring an unfocused element is a no-op.
	i1.blur();
	assert.deepEqual(log, ['i1-focus', 'i1-blur', 'i2-focus']);

	i2.blur();
	assert.equal(doc.activeElement, doc.body);
	assert.deepEqual(log, ['i1-focus', 'i1-blur', 'i2-focus', 'i2-blur']);
});

test('focusin and focusout bubble while focus and blur do not, and removal resets activeElement (E130)', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = createDocWithBody(VirtualDocument);
	const i1 = doc.createElement('input');
	const i2 = doc.createElement('input');
	doc.body.appendChild(i1);
	doc.body.appendChild(i2);

	const bodyLog = [];
	for (const type of ['focus', 'blur', 'focusin', 'focusout']) {
		doc.body.addEventListener(type, (e) => {
			bodyLog.push({
				type,
				target: e.target,
				relatedTarget: e.relatedTarget ?? null,
			});
		});
	}

	i1.focus();
	assert.deepEqual(bodyLog, [
		{ type: 'focusin', target: i1, relatedTarget: null },
	]);

	i2.focus();
	assert.deepEqual(bodyLog, [
		{ type: 'focusin', target: i1, relatedTarget: null },
		{ type: 'focusout', target: i1, relatedTarget: i2 },
		{ type: 'focusin', target: i2, relatedTarget: i1 },
	]);

	// Removing the focused element resets activeElement to body.
	doc.body.removeChild(i2);
	assert.equal(doc.activeElement, doc.body);
});
