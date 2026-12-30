import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-cng-framer-media-entry.mjs`;
const bundle = `${outDir}rtc-cng-framer-media.mjs`;

writeFileSync(
	entry,
	`export { CngFramer } from ${JSON.stringify(`${root}src/rtc/cng.ts`)};
export { encodeDatagram, decodeTransmit } from ${JSON.stringify(`${root}src/rtc/records.ts`)};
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

const { CngFramer, encodeDatagram, decodeTransmit } = await import(
	pathToFileURL(bundle).href
);

test('CngFramer validates config and block length, emits SID on silence, and resets cleanly', () => {
	assert.throws(() => new CngFramer(48000, 2), RangeError);
	assert.throws(() => new CngFramer(8000, 0), RangeError);
	assert.throws(() => new CngFramer(8000, 7), RangeError);
	assert.throws(
		() => new CngFramer(8000, 3, { sidIntervalMs: 20 }),
		RangeError,
	);

	const framer = new CngFramer(8000, 2);
	assert.throws(() => framer.push(new Int16Array(79), 0), RangeError);

	const silence = new Int16Array(80);
	assert.equal(framer.push(silence, 100), null);
	const pkt = framer.push(silence, 180);
	assert.ok(pkt);
	assert.equal(pkt.timestamp, 100);
	assert.equal(pkt.speech, null);
	assert.ok(pkt.sid instanceof Uint8Array);
	assert.equal(pkt.sid.length, 9);

	framer.reset();
	assert.equal(framer.push(silence, 260), null);
});

test('encodeDatagram and decodeTransmit round-trip UDP/TCP metadata and payload', () => {
	const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
	const udp = encodeDatagram(
		'udp',
		'192.0.2.1:5000',
		'198.51.100.2:6000',
		payload,
	);
	assert.deepEqual(decodeTransmit(udp), {
		proto: 'udp',
		source: '192.0.2.1:5000',
		destination: '198.51.100.2:6000',
		payload,
	});

	const tcp = encodeDatagram(
		'tcp',
		'[::1]:4000',
		'[2001:db8::1]:443',
		new Uint8Array(0),
	);
	assert.deepEqual(decodeTransmit(tcp), {
		proto: 'tcp',
		source: '[::1]:4000',
		destination: '[2001:db8::1]:443',
		payload: new Uint8Array(0),
	});
});
