import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualDOMException maps legacy codes, ignores inherited keys, and inherits from Error', async () => {
	const { VirtualDOMException } = await loadWebPlatform();

	const def = new VirtualDOMException();
	assert.ok(def instanceof Error);
	assert.ok(def instanceof VirtualDOMException);
	assert.equal(def.message, '');
	assert.equal(def.name, 'Error');
	assert.equal(def.code, 0);

	const mapped = [
		['IndexSizeError', 1],
		['NotFoundError', 8],
		['InvalidStateError', 11],
		['SyntaxError', 12],
		['SecurityError', 18],
		['AbortError', 20],
		['QuotaExceededError', 22],
		['TimeoutError', 23],
		['DataCloneError', 25],
	];
	for (const [name, code] of mapped) {
		const err = new VirtualDOMException(`msg-${name}`, name);
		assert.equal(err.name, name);
		assert.equal(err.message, `msg-${name}`);
		assert.equal(err.code, code);
	}

	assert.equal(new VirtualDOMException('x', 'CustomError').code, 0);
	assert.equal(new VirtualDOMException('x', 'toString').code, 0);
	assert.equal(new VirtualDOMException('x', 'constructor').code, 0);
});

test('VirtualBlob covers native endings, MIME filtering, slice edge bounds, copy isolation, and stream()', async () => {
	const { VirtualBlob } = await loadWebPlatform();

	assert.throws(
		() => new VirtualBlob(['x'], { endings: 'invalid' }),
		TypeError,
	);

	const native = new VirtualBlob(['a\r\nb\rc'], {
		type: 'TEXT/PLAIN',
		endings: 'native',
	});
	assert.equal(native.type, 'text/plain');
	assert.equal(await native.text(), 'a\nb\nc');

	const badMime1 = new VirtualBlob(['x'], { type: 'text/\nplain' });
	const badMime2 = new VirtualBlob(['x'], { type: 'text/pl\u00e4in' });
	assert.equal(badMime1.type, '');
	assert.equal(badMime2.type, '');

	const base = new VirtualBlob(['abcdef'], { type: 'text/plain' });
	assert.equal(await base.slice(-3, -1).text(), 'de');
	assert.equal(await base.slice(4, 2).text(), '');
	assert.equal(await base.slice(NaN, Infinity).text(), 'abcdef');
	assert.equal(base.slice(0, 2, 'TEXT/CSV').type, 'text/csv');

	const bufCopy = new Uint8Array(await base.arrayBuffer());
	bufCopy[0] = 0x58;
	const bytesCopy = await base.bytes();
	bytesCopy[1] = 0x59;
	assert.equal(await base.text(), 'abcdef');

	const emptyReader = new VirtualBlob([]).stream().getReader();
	assert.equal((await emptyReader.read()).done, true);

	const reader = base.stream().getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.equal(new TextDecoder().decode(first.value), 'abcdef');
	assert.equal((await reader.read()).done, true);
});

test('VirtualFile handles lastModified coercion and webkitRelativePath defaults', async () => {
	const { VirtualFile } = await loadWebPlatform();

	const f1 = new VirtualFile(['x'], 'a.txt', {
		lastModified: 1700000000.9,
		webkitRelativePath: 'dir/a.txt',
	});
	assert.equal(f1.lastModified, 1700000000);
	assert.equal(f1.webkitRelativePath, 'dir/a.txt');

	const f2 = new VirtualFile(['x'], 'b.txt', { lastModified: NaN });
	const f3 = new VirtualFile(['x'], 'c.txt', { lastModified: Infinity });
	assert.equal(f2.lastModified, 0);
	assert.equal(f3.lastModified, 0);
	assert.equal(f2.webkitRelativePath, '');

	const before = Date.now();
	const f4 = new VirtualFile(['x'], 'd.txt');
	const after = Date.now();
	assert.ok(f4.lastModified >= before && f4.lastModified <= after);
});
