import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}stun-pagestream-entry.mjs`;
const bundle = `${outDir}stun-pagestream.mjs`;

writeFileSync(
	entry,
	`export {
	BINDING_SUCCESS,
	ATTR_XOR_MAPPED_ADDRESS,
	bindingRequest,
	stunMessage,
	parseStun,
	isAnswerTo,
	encodeAddress,
	decodeAddress,
	joinAddress,
	splitAddress,
} from ${JSON.stringify(`${root}src/rtc/stun.ts`)};
export { readMarkup } from ${JSON.stringify(`${root}src/inject/dom/pageStream.ts`)};
`,
);

// pageStream.ts snapshots DOM prototype methods at module load time.
const noop = () => {};
const getNoop = { get: () => null };
globalThis.Node ??= {
	prototype: Object.defineProperties(
		{ cloneNode: noop, appendChild: noop, removeChild: noop },
		{
			firstChild: getNoop,
			lastChild: getNoop,
			nextSibling: getNoop,
			parentNode: getNoop,
			nodeType: getNoop,
			nodeName: getNoop,
			nodeValue: getNoop,
		},
	),
};
globalThis.DocumentType ??= {
	prototype: Object.defineProperties({}, { name: getNoop }),
};
globalThis.HTMLCollection ??= {
	prototype: Object.defineProperties({}, { length: { get: () => 0 } }),
};
globalThis.Element ??= {
	prototype: Object.defineProperties(
		{
			getAttributeNames: () => [],
			removeAttribute: noop,
			replaceChildren: noop,
			getElementsByTagName: () => [],
			getAttribute: () => null,
			setAttribute: noop,
		},
		{
			namespaceURI: getNoop,
			localName: getNoop,
			outerHTML: getNoop,
			childElementCount: { get: () => 0 },
		},
	),
};
globalThis.CharacterData ??= {
	prototype: Object.defineProperties(
		{ deleteData: noop, appendData: noop },
		{ data: getNoop, length: getNoop },
	),
};
globalThis.Document ??= {
	prototype: Object.defineProperties(
		{
			createElement: noop,
			createTextNode: noop,
			open: noop,
			write: noop,
			close: noop,
		},
		{
			documentElement: getNoop,
			head: getNoop,
			body: getNoop,
			doctype: getNoop,
			readyState: { get: () => 'complete' },
		},
	),
};
globalThis.document ??= { readyState: 'complete' };
let mockFetchResponse;
globalThis.fetch = async () => mockFetchResponse;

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
	BINDING_SUCCESS,
	ATTR_XOR_MAPPED_ADDRESS,
	bindingRequest,
	stunMessage,
	parseStun,
	isAnswerTo,
	encodeAddress,
	decodeAddress,
	joinAddress,
	splitAddress,
	readMarkup,
} = await import(pathToFileURL(bundle).href);

test('stun round-trips Binding requests/responses and IPv4/IPv6 XOR addresses', () => {
	const { bytes: req, id } = bindingRequest();
	const parsedReq = parseStun(req);
	assert.ok(parsedReq);
	assert.equal(isAnswerTo(req, id), false);
	const ind = stunMessage(0x0011, id);
	assert.equal(isAnswerTo(ind, id), false);
	const otherId = new Uint8Array(12);
	otherId[0] = id[0] ^ 0xff;
	assert.equal(isAnswerTo(req, otherId), false);
	assert.equal(isAnswerTo(new Uint8Array(10), id), false);

	const v4 = encodeAddress('203.0.113.7', 3478, id);
	assert.ok(v4);
	const resp = stunMessage(BINDING_SUCCESS, id, [
		[ATTR_XOR_MAPPED_ADDRESS, v4],
	]);
	assert.equal(isAnswerTo(resp, id), true);
	assert.equal(isAnswerTo(resp, otherId), false);
	const parsedResp = parseStun(resp);
	assert.ok(parsedResp);
	assert.deepEqual(decodeAddress(v4, id, true), {
		address: '203.0.113.7',
		port: 3478,
	});

	assert.equal(joinAddress('2001:db8::1', 5349), '[2001:db8::1]:5349');
	assert.deepEqual(splitAddress('[2001:db8::1]:5349'), {
		host: '2001:db8::1',
		port: 5349,
	});
});

test('stun parseStun safely handles truncated, wrong-magic, and oversized-attribute packets', () => {
	assert.equal(parseStun(new Uint8Array(0)), null);
	assert.equal(parseStun(new Uint8Array(19)), null);

	const badLeadingBits = new Uint8Array(20);
	badLeadingBits[0] = 0x40;
	assert.equal(parseStun(badLeadingBits), null);

	const wrongMagic = new Uint8Array(20);
	assert.equal(parseStun(wrongMagic), null);

	const { bytes, id } = bindingRequest();
	const badAttr = new Uint8Array(28);
	badAttr.set(bytes.subarray(0, 20));
	badAttr[2] = 0;
	badAttr[3] = 8; // body length 8
	badAttr[20] = 0;
	badAttr[21] = 0x06; // USERNAME
	badAttr[22] = 0;
	badAttr[23] = 200; // claims 200 bytes when only 4 remain
	const parsed = parseStun(badAttr);
	assert.ok(parsed);
	assert.deepEqual(parsed.attributes, []);
	assert.equal(isAnswerTo(badAttr, id), false);
	badAttr[0] = 0x01;
	assert.equal(isAnswerTo(badAttr, id), true);
});

test('readMarkup decodes split UTF-8 chunks and handles invalid record lengths', async () => {
	const enc = new TextEncoder();
	const rec1 = JSON.stringify(['<p>caf\u00e9 \u4e2d</p>', null, null]);
	const rec2 = JSON.stringify(['<p>done</p>', null, [10, 10]]);
	const wire = enc.encode(`${rec1.length}\n${rec1}${rec2.length}\n${rec2}`);
	// Split into 3-byte chunks so multi-byte UTF-8 sequences cross chunk boundaries.
	const chunks = [];
	for (let i = 0; i < wire.length; i += 3) {
		chunks.push(wire.subarray(i, i + 3));
	}
	const stream = new ReadableStream({
		start(controller) {
			for (const c of chunks) controller.enqueue(c);
			controller.close();
		},
	});
	const received = [];
	mockFetchResponse = new Response(stream, { status: 200 });
	await readMarkup(
		'https://example.test/stream',
		Promise.resolve(),
		(markup, _table, sizes, end) => received.push({ markup, sizes, end }),
	);
	assert.deepEqual(received, [
		{ markup: '<p>caf\u00e9 \u4e2d</p>', sizes: null, end: false },
		{ markup: '<p>done</p>', sizes: [10, 10], end: true },
	]);

	for (const badHeader of ['-5\n{}', 'abc\n{}']) {
		const badStream = new ReadableStream({
			start(controller) {
				controller.enqueue(enc.encode(badHeader));
				controller.close();
			},
		});
		const badReceived = [];
		mockFetchResponse = new Response(badStream, { status: 200 });
		await readMarkup(
			'https://example.test/bad',
			Promise.resolve(),
			(markup, _table, _sizes, end) => badReceived.push({ markup, end }),
		);
		assert.deepEqual(badReceived, [{ markup: '', end: true }]);
	}
});
