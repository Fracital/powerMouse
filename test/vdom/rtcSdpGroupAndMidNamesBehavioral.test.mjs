import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-sdp-group-mid-entry.mjs`;
const bundle = `${outDir}rtc-sdp-group-mid.mjs`;

writeFileSync(
	entry,
	`export { withGroup, MidNames } from ${JSON.stringify(`${root}src/rtc/sdp.ts`)};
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

const { withGroup, MidNames } = await import(pathToFileURL(bundle).href);

test('withGroup inserts empty BUNDLE group only when all m-sections are rejected and ungrouped', () => {
	assert.equal(withGroup(''), '');
	assert.equal(withGroup('v=0\r\ns=-\r\n'), 'v=0\r\ns=-\r\n');

	const rejected = 'v=0\r\ns=-\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\n';
	const grouped = withGroup(rejected);
	assert.equal(
		grouped,
		'v=0\r\ns=-\r\na=group:BUNDLE\r\nm=audio 0 UDP/TLS/RTP/SAVPF 111\r\n',
	);

	// Already grouped: unchanged.
	assert.equal(withGroup(grouped), grouped);

	// Active section (port != 0): unchanged.
	const active = 'v=0\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
	assert.equal(withGroup(active), active);
});

test('MidNames skips seen numeric mids and ignores non-numeric or oversized mids', () => {
	const mids = new MidNames();
	assert.deepEqual(mids.next(0), []);
	assert.deepEqual(mids.next(3), ['0', '1', '2']);

	mids.saw(
		[
			'v=0',
			'a=mid:0',
			'a=mid:2',
			'a=mid:data',
			'a=mid:1234567890',
			'a=mid: 4 ',
		].join('\r\n'),
	);
	assert.deepEqual(mids.next(4), ['1', '3', '5', '6']);
});
