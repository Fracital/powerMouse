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

test('collectText preserves textContent semantics across empty, nested, comment, and fragment nodes', () => {
	const { parseHTMLDocument } = loadVirtualDOM();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body><div id="empty"></div><div id="one">solo</div><div id="nest"><span>deep</span></div><div id="mix">a<!--skip--><span>b<b>c</b></span>d<p></p>e</div></body></html>',
		'https://example.test/',
	);

	assert.equal(doc.getElementById('empty').textContent, '');
	assert.equal(doc.getElementById('one').textContent, 'solo');
	assert.equal(doc.getElementById('nest').textContent, 'deep');
	assert.equal(doc.getElementById('mix').textContent, 'abcde');

	const frag = doc.createDocumentFragment();
	frag.appendChild(doc.createTextNode(''));
	frag.appendChild(doc.createComment('ignored'));
	assert.equal(frag.textContent, '');
	const p = doc.createElement('p');
	p.appendChild(doc.createTextNode('hi '));
	const em = doc.createElement('em');
	em.appendChild(doc.createTextNode('there'));
	p.appendChild(em);
	frag.appendChild(p);
	frag.appendChild(doc.createTextNode('!'));
	assert.equal(frag.textContent, 'hi there!');
});
