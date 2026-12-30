import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}route-mark-fn-rtc-entry.mjs`;
const bundle = `${outDir}route-mark-fn-rtc.mjs`;

writeFileSync(
	entry,
	`export { parseDataURI, createDataURI } from ${JSON.stringify(`${root}src/routeURL.ts`)};
export { splitCacheMark, CACHE_MARK, MARKED_KINDS } from ${JSON.stringify(`${root}src/memoryMark.ts`)};
export { sourceKey, functionMark, keepSource, keptText, originalSource } from ${JSON.stringify(`${root}src/functionSource.ts`)};
export { encodeText, decodeText, encodeChannelSend, decodeChannelData, decodeTransmit, decodeMediaData, FLAG_DESCRIBED } from ${JSON.stringify(`${root}src/rtc/records.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	parseDataURI,
	createDataURI,
	splitCacheMark,
	MARKED_KINDS,
	sourceKey,
	functionMark,
	keepSource,
	keptText,
	originalSource,
	encodeText,
	decodeText,
	encodeChannelSend,
	decodeChannelData,
	decodeTransmit,
	decodeMediaData,
	FLAG_DESCRIBED,
} = await import(pathToFileURL(bundle).href);

test('routeURL parseDataURI and createDataURI round-trip and reject malformed inputs', () => {
	const uri = createDataURI({
		mime: 'text/plain',
		attributes: ['charset=utf-8'],
		data: 'hello, world!',
	});
	const parsed = parseDataURI(uri.slice('data:'.length));
	assert.ok(parsed);
	assert.equal(parsed.data, 'hello, world!');
	assert.equal(parsed.mime, 'text/plain');

	const b64Uri = createDataURI({
		mime: 'text/plain',
		attributes: ['base64'],
		data: 'hello!',
	});
	const parsedB64 = parseDataURI(b64Uri.slice('data:'.length));
	assert.ok(parsedB64);
	assert.equal(parsedB64.data, 'hello!');

	const empty = parseDataURI(',');
	assert.equal(empty.data, '');

	assert.deepEqual(parseDataURI('text/plain;charset=utf-8'), {
		mime: 'text/plain',
		attributes: ['charset=utf-8'],
		data: '',
	});
});

test('memoryMark splitCacheMark extracts cache marks cleanly', () => {
	assert.equal(MARKED_KINDS.has('binary'), true);
	assert.deepEqual(splitCacheMark('binary'), ['binary', '']);
	assert.deepEqual(splitCacheMark('binary;m=abc123'), ['binary', 'abc123']);
	assert.deepEqual(splitCacheMark('binary;sri=sha256-xyz;m=abc123'), [
		'binary;sri=sha256-xyz',
		'abc123',
	]);
});

test('functionSource round-trips marked source text and handles missing keys', () => {
	const source = 'function add(a, b) { return a + b; }';
	const key = sourceKey(source);
	keepSource(key, source);
	assert.deepEqual(keptText(key), [source, undefined]);

	const marked = `function ${functionMark(key, 0, source.length)}add(a, b) { return a + b; }`;
	assert.equal(originalSource(marked), source);

	const missing = `function ${functionMark('no_such_key', 0, 5)}x() {}`;
	assert.equal(originalSource(missing), null);
});

test('rtc records round-trip text/channel data and guard proto and truncated DataView reads', () => {
	const fields = Object.create({ inherited: 'skip-me' });
	fields.mid = '0';
	Object.defineProperty(fields, '__proto__', {
		value: 'safe',
		enumerable: true,
		configurable: true,
	});
	const decoded = decodeText(encodeText(fields));
	assert.equal(Object.getPrototypeOf(decoded), null);
	assert.equal(decoded.mid, '0');
	assert.equal(decoded.__proto__, 'safe');
	assert.equal(decoded.inherited, undefined);

	const payload = new Uint8Array([1, 2, 3, 4]);
	const ch = decodeChannelData(encodeChannelSend(7, true, payload));
	assert.equal(ch.channel, 7);
	assert.equal(ch.binary, true);
	assert.deepEqual(Array.from(ch.payload), [1, 2, 3, 4]);

	assert.throws(() => decodeChannelData(new Uint8Array(2)), RangeError);
	assert.throws(() => decodeTransmit(new Uint8Array(4)), RangeError);
	assert.throws(
		() => decodeTransmit(new Uint8Array([1, 0, 10, 0, 0])),
		RangeError,
	);
	assert.throws(
		() => decodeTransmit(new Uint8Array([1, 0, 1, 97, 0, 5])),
		RangeError,
	);

	assert.throws(() => decodeMediaData(new Uint8Array(24)), RangeError);
	const badRid = new Uint8Array(25);
	badRid[20] = 5;
	assert.throws(() => decodeMediaData(badRid), RangeError);

	const badSvcHeader = new Uint8Array(25);
	badSvcHeader[3] = FLAG_DESCRIBED;
	assert.throws(() => decodeMediaData(badSvcHeader), RangeError);

	const badSvcDeps = new Uint8Array(32);
	badSvcDeps[3] = FLAG_DESCRIBED;
	badSvcDeps[31] = 2; // 2 deps = 8 more bytes required
	assert.throws(() => decodeMediaData(badSvcDeps), RangeError);
});
