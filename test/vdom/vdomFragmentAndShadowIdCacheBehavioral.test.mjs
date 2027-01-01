import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/VirtualDOM.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#frag-sr-id-cache-w786`
);

test('VirtualDocumentFragment and VirtualShadowRoot cache getElementById and invalidate on mutations', () => {
	const doc = new VirtualDocument();
	const frag = doc.createDocumentFragment();
	const first = doc.createElement('div');
	first.id = 'dup';
	const nested = doc.createElement('span');
	nested.id = 'target';
	const second = doc.createElement('p');
	second.id = 'dup';
	first.appendChild(nested);
	frag.appendChild(first);
	frag.appendChild(second);

	assert.equal(frag.getElementById(''), null);
	assert.equal(frag.getElementById('missing'), null);
	assert.equal(frag.getElementById('dup'), first);
	assert.equal(frag.getElementById('target'), nested);

	nested.id = 'renamed';
	assert.equal(frag.getElementById('target'), null);
	assert.equal(frag.getElementById('renamed'), nested);

	first.removeAttribute('id');
	assert.equal(frag.getElementById('dup'), second);

	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open' });
	const s1 = doc.createElement('section');
	s1.id = 'sr-a';
	const s2 = doc.createElement('b');
	s2.id = 'sr-b';
	s1.appendChild(s2);
	sr.appendChild(s1);

	assert.equal(sr.getElementById('sr-a'), s1);
	assert.equal(sr.getElementById('sr-b'), s2);
	assert.equal(sr.getElementById('nope'), null);

	s1.removeChild(s2);
	assert.equal(sr.getElementById('sr-b'), null);
	assert.equal(sr.getElementById('sr-a'), s1);
});
