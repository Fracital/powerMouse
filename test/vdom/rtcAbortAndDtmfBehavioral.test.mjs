import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-abort-dtmf-entry.mjs`;
const bundle = `${outDir}rtc-abort-dtmf.mjs`;

writeFileSync(
	entry,
	`export { peerAbort } from ${JSON.stringify(`${root}src/rtc/abort.ts`)};
export { TONES, eventPayload, ToneSender } from ${JSON.stringify(`${root}src/rtc/dtmf.ts`)};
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

const { peerAbort, TONES, eventPayload, ToneSender } = await import(
	pathToFileURL(bundle).href
);

test('peerAbort formats cause 12, cause 13, unknown causes, empty hex, and odd-length hex', () => {
	assert.deepEqual(peerAbort(12, Buffer.from('Close called').toString('hex')), {
		cause: 12,
		message: 'User-Initiated Abort, reason=Close called',
	});
	assert.deepEqual(peerAbort(13, Buffer.from('bad').toString('hex')), {
		cause: 12,
		message: 'Protocol Violation, additional_information=bad',
	});
	assert.deepEqual(peerAbort(99, '4142'), { cause: 12, message: '' });
	assert.deepEqual(peerAbort(12, ''), {
		cause: 12,
		message: 'User-Initiated Abort, reason=',
	});
	// Odd-length hex ignores trailing nibble cleanly.
	assert.deepEqual(peerAbort(12, '41f'), {
		cause: 12,
		message: 'User-Initiated Abort, reason=A',
	});
});

test('eventPayload picks lowest-clock telephone-event and ToneSender drives packet lifecycle', () => {
	assert.equal(TONES, '0123456789*#ABCD');
	assert.equal(eventPayload([{ name: 'opus', clock: 48000 }]), null);
	assert.deepEqual(
		eventPayload([
			{ name: 'opus', clock: 48000 },
			{ name: 'TELEPHONE-EVENT', clock: 48000 },
			{ name: 'telephone-event', clock: 8000 },
		]),
		{ name: 'telephone-event', clock: 8000 },
	);

	const sender = new ToneSender();
	assert.equal(sender.frame(0, 8000, 1000), null);

	sender.add(5, 40);
	assert.deepEqual(sender.frame(0, 8000, 1000), []);
	const mid = sender.frame(160, 8000, 1020);
	assert.ok(mid && mid.length === 1);
	assert.equal(mid[0].payload[0], 5);
	assert.equal(mid[0].payload[1] & 0x80, 0);
	assert.equal(mid[0].marker, true);

	const end = sender.frame(400, 8000, 1050);
	assert.ok(end && end.length === 3);
	assert.equal(end[0].payload[0], 5);
	assert.equal(end[0].payload[1] & 0x80, 0x80);

	// After ending, subsequent frames return null.
	assert.equal(sender.frame(800, 8000, 1100), null);

	sender.add(1, 100);
	sender.clear();
	assert.equal(sender.frame(1600, 8000, 2000), null);
});
