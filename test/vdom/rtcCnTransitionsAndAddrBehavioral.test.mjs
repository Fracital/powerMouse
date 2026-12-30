import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-cn-addr-entry.mjs`;
const bundle = `${outDir}rtc-cn-addr.mjs`;

writeFileSync(
	entry,
	`export { ComfortNoise, parseNoise } from ${JSON.stringify(`${root}src/rtc/cn.ts`)};
export { joinAddress, splitAddress } from ${JSON.stringify(`${root}src/rtc/stun.ts`)};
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

const { ComfortNoise, parseNoise, joinAddress, splitAddress } = await import(
	pathToFileURL(bundle).href
);

test('ComfortNoise produces finite bounded output across level transitions and extreme dBov values', () => {
	const cn = new ComfortNoise(16000);
	// Inactive returns silence.
	const quiet = cn.make(160);
	assert.equal(quiet.length, 160);
	for (let i = 0; i < quiet.length; i++) assert.equal(quiet[i], 0);

	// Loudest description (0 -dBov) with reflection coefficients.
	cn.update(parseNoise(new Uint8Array([0, 127, 200, 50])));
	const loud = cn.make(320);
	assert.equal(loud.length, 320);
	for (let i = 0; i < loud.length; i++) {
		assert.equal(Number.isFinite(loud[i]), true);
	}

	// Quietest description (127 -dBov) transitions smoothly without NaN/Infinity.
	cn.update(parseNoise(new Uint8Array([127])));
	const soft = cn.make(320);
	assert.equal(soft.length, 320);
	for (let i = 0; i < soft.length; i++) {
		assert.equal(Number.isFinite(soft[i]), true);
	}

	cn.stop();
	assert.equal(cn.active, false);
});

test('stun joinAddress and splitAddress handle IPv4 and IPv6 consistently', () => {
	assert.equal(joinAddress('192.0.2.1', 3478), '192.0.2.1:3478');
	assert.deepEqual(splitAddress('192.0.2.1:3478'), {
		host: '192.0.2.1',
		port: 3478,
	});

	assert.equal(joinAddress('2001:db8::1', 5349), '[2001:db8::1]:5349');
	assert.deepEqual(splitAddress('[2001:db8::1]:5349'), {
		host: '2001:db8::1',
		port: 5349,
	});
});
