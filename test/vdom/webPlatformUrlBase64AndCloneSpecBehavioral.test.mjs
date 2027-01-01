import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualURL,
					VirtualURLSearchParams,
					virtualBtoa,
					virtualAtob,
					virtualStructuredClone,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualURL matches WHATWG URL edge cases', async () => {
	const { VirtualURL } = await loadWebPlatform();

	assert.equal(new VirtualURL('http://0x7f.0.0.1/').hostname, '127.0.0.1');
	assert.equal(new VirtualURL('http://2130706433/').hostname, '127.0.0.1');
	assert.equal(
		new VirtualURL('http://[2001:0db8:0000:0000::1]/').hostname,
		'[2001:db8::1]',
	);
	assert.equal(new VirtualURL('https://example.com\\a\\b').pathname, '/a/b');
	assert.equal(
		new VirtualURL('  https://ex\tam\nple.com/p  ').href,
		'https://example.com/p',
	);
	assert.equal(new VirtualURL('https://example.com:0/').port, '0');
	assert.throws(() => new VirtualURL('https://example.com:65536/'), TypeError);
	assert.equal(new VirtualURL('https://u s:p@example.com/').username, 'u%20s');
});

test('VirtualURLSearchParams handles encoding, duplicates, empty keys, and UTF-8 emoji', async () => {
	const { VirtualURLSearchParams } = await loadWebPlatform();

	const sp = new VirtualURLSearchParams(
		'=&a=&=b&msg=hello+world%20%2B&bad=%ZZ',
	);
	assert.equal(sp.get(''), '');
	assert.deepEqual(sp.getAll(''), ['', 'b']);
	assert.equal(sp.get('a'), '');
	assert.equal(sp.get('msg'), 'hello world +');
	assert.equal(sp.get('bad'), '%ZZ');

	sp.append('k', '1');
	sp.append('k', '2');
	assert.deepEqual(sp.getAll('k'), ['1', '2']);
	sp.set('k', 'only');
	assert.deepEqual(sp.getAll('k'), ['only']);
	sp.delete('k');
	assert.equal(sp.has('k'), false);

	const emoji = new VirtualURLSearchParams({ e: 'hi 🌍' });
	assert.equal(new VirtualURLSearchParams(emoji.toString()).get('e'), 'hi 🌍');

	const seen = [];
	emoji.forEach((v, k) => seen.push([k, v]));
	assert.deepEqual(seen, [['e', 'hi 🌍']]);
});

test('virtualBtoa and virtualAtob match RFC 4648 and WHATWG coercion/whitespace rules', async () => {
	const { virtualBtoa, virtualAtob } = await loadWebPlatform();

	assert.equal(virtualBtoa('hello'), 'aGVsbG8=');
	assert.equal(virtualAtob('aGVsbG8='), 'hello');
	assert.equal(virtualBtoa(null), virtualBtoa('null'));
	assert.equal(virtualBtoa(undefined), virtualBtoa('undefined'));
	assert.equal(virtualBtoa(123), virtualBtoa('123'));

	// ASCII whitespace stripped in atob.
	assert.equal(virtualAtob(' \t\n\r\f aGVs bG8= '), 'hello');
	// NBSP rejected.
	assert.throws(
		() => virtualAtob('aGVs\u00a0bG8='),
		(err) => err.name === 'InvalidCharacterError',
	);
	// Excess padding rejected.
	assert.throws(
		() => virtualAtob('YQ==='),
		(err) => err.name === 'InvalidCharacterError',
	);
});

test('virtualStructuredClone handles DataView, Error, sparse arrays, circular Map, null-proto, and DataCloneError', async () => {
	const { virtualStructuredClone } = await loadWebPlatform();

	const buf = new ArrayBuffer(8);
	new Uint8Array(buf).set([0, 1, 2, 3, 4, 5, 6, 7]);
	const dv = new DataView(buf, 2, 4);
	const dvClone = virtualStructuredClone(dv);
	assert.equal(dvClone.byteLength, 4);
	assert.equal(dvClone.getUint8(0), 2);
	assert.equal(dvClone.getUint8(3), 5);

	const errClone = virtualStructuredClone(new TypeError('bad'));
	assert.ok(errClone instanceof Error);
	assert.equal(errClone.name, 'TypeError');
	assert.equal(errClone.message, 'bad');

	const sparse = [1, 2, 3];
	delete sparse[1];
	const sparseClone = virtualStructuredClone(sparse);
	assert.equal(sparseClone.length, 3);
	assert.equal(0 in sparseClone, true);
	assert.equal(1 in sparseClone, false);
	assert.equal(2 in sparseClone, true);

	const map = new Map();
	map.set('self', map);
	const mapClone = virtualStructuredClone(map);
	assert.equal(mapClone.get('self'), mapClone);
	assert.notEqual(mapClone, map);

	const nullObj = Object.create(null);
	nullObj.x = 42;
	const nullClone = virtualStructuredClone(nullObj);
	assert.equal(Object.getPrototypeOf(nullClone), null);
	assert.equal(nullClone.x, 42);

	assert.throws(
		() => virtualStructuredClone(() => {}),
		(err) => err.name === 'DataCloneError',
	);
	assert.throws(
		() => virtualStructuredClone(Symbol('s')),
		(err) => err.name === 'DataCloneError',
	);
});
