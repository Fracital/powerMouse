import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-records-text-sdp-entry.mjs`;
const bundle = `${outDir}rtc-records-text-sdp.mjs`;

writeFileSync(
	entry,
	`export { text, decodeText, encodeText } from ${JSON.stringify(`${root}src/rtc/records.ts`)};
export { candidateFields, candidateLine } from ${JSON.stringify(`${root}src/rtc/sdp.ts`)};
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

const { text, decodeText, encodeText, candidateFields, candidateLine } =
	await import(pathToFileURL(bundle).href);

test('rtc records text and decodeText handle Unicode, invalid UTF-8, and edge pairs', () => {
	assert.equal(text.decode(text.encode('')), '');
	assert.equal(
		text.decode(text.encode('caf\u00e9 \u4e2d \ud83d\ude80')),
		'caf\u00e9 \u4e2d \ud83d\ude80',
	);
	assert.equal(text.decode(new Uint8Array([0xff, 0xfe])), '\ufffd\ufffd');

	const empty = decodeText(new Uint8Array(0));
	assert.equal(Object.getPrototypeOf(empty), null);
	assert.deepEqual(Object.keys(empty), []);

	const parsed = decodeText(text.encode('noequals\x1fa=b=c\x1fempty='));
	assert.equal(parsed.a, 'b=c');
	assert.equal(parsed.empty, '');
	assert.equal('noequals' in parsed, false);

	const encoded = decodeText(encodeText({ k1: 'v1', k2: 42 }));
	assert.equal(encoded.k1, 'v1');
	assert.equal(encoded.k2, '42');
});

test('candidateFields and candidateLine round-trip IPv6 and reject malformed values', () => {
	assert.equal(candidateFields(''), null);
	assert.equal(candidateFields('1 1 udp'), null);
	assert.equal(candidateFields('1 1 udp 123 192.0.2.1 5000'), null);

	const v6 = candidateFields(
		'2 1 tcp 1518280447 2001:db8::1 9 typ host tcptype active',
	);
	assert.ok(v6);
	assert.equal(v6.foundation, '2');
	assert.equal(v6.component, '1');
	assert.equal(v6.protocol, 'tcp');
	assert.equal(v6.address, '2001:db8::1');
	assert.equal(v6.port, '9');
	assert.equal(v6.type, 'host');
	assert.equal(
		candidateLine(v6),
		'candidate:2 1 tcp 1518280447 2001:db8::1 9 typ host tcptype active',
	);
});
