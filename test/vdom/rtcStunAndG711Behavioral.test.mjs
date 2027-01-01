import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let stunMod;
let g711Mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-stun-g711-'));
	const stunOut = join(tmpDir, 'stun.mjs');
	const g711Out = join(tmpDir, 'g711.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/rtc/stun.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: stunOut,
		}),
		esbuild.build({
			entryPoints: ['src/rtc/g711.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: g711Out,
		}),
	]);
	stunMod = await import(pathToFileURL(stunOut).href);
	g711Mod = await import(pathToFileURL(g711Out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('stun.ts encodes/decodes IPv4/IPv6 addresses, validates transaction ids, and rejects malformed inputs', () => {
	const { bytes, id } = stunMod.bindingRequest();
	assert.equal(bytes.length, 20);
	assert.equal(stunMod.isAnswerTo(bytes, id), false);
	const okResp = stunMod.stunMessage(stunMod.BINDING_SUCCESS, id);
	const errResp = stunMod.stunMessage(stunMod.BINDING_ERROR, id);
	assert.equal(stunMod.isAnswerTo(okResp, id), true);
	assert.equal(stunMod.isAnswerTo(errResp, id), true);
	const otherId = new Uint8Array(12).fill(0xaa);
	assert.equal(stunMod.isAnswerTo(okResp, otherId), false);
	assert.equal(stunMod.isAnswerTo(okResp.subarray(0, 10), id), false);

	const v4Enc = stunMod.encodeAddress('203.0.113.5', 49152, id);
	assert.deepEqual(stunMod.decodeAddress(v4Enc, id), {
		address: '203.0.113.5',
		port: 49152,
	});
	const v6Enc = stunMod.encodeAddress('2001:db8::1', 5000, id);
	assert.deepEqual(stunMod.decodeAddress(v6Enc, id), {
		address: '2001:db8:0:0:0:0:0:1',
		port: 5000,
	});
	assert.equal(stunMod.decodeAddress(new Uint8Array(4), id), null);

	const resp = stunMod.stunMessage(stunMod.BINDING_SUCCESS, id, [
		[stunMod.ATTR_XOR_MAPPED_ADDRESS, v4Enc],
	]);
	const parsed = stunMod.parseStun(resp);
	assert.ok(parsed);
	assert.equal(parsed.type, stunMod.BINDING_SUCCESS);
	assert.deepEqual(stunMod.reflexiveOf(resp), {
		address: '203.0.113.5',
		port: 49152,
	});
});

it('g711.ts round-trips PCMU/PCMA packets and downsamples 48kHz to 8kHz', () => {
	const samples = new Float32Array(48);
	for (let i = 0; i < samples.length; i++) {
		samples[i] = Math.sin((i / samples.length) * Math.PI * 2) * 0.5;
	}

	for (const law of ['PCMU', 'PCMA']) {
		const encoded = g711Mod.g711Encode(law, samples);
		assert.equal(encoded.length, samples.length);
		const decoded = g711Mod.g711Decode(law, encoded);
		assert.equal(decoded.length, samples.length);
		for (let i = 0; i < samples.length; i++) {
			assert.ok(
				Math.abs(decoded[i] - samples[i]) < 0.06,
				`${law} sample ${i}: ${decoded[i]} vs ${samples[i]}`,
			);
		}
	}

	const ds = new g711Mod.Downsampler(48000, 8000);
	const input = new Float32Array(48);
	for (let i = 0; i < 48; i++) input[i] = Math.floor(i / 6) * 0.1;
	const out = ds.push(input);
	assert.equal(out.length, 8);
	for (let i = 0; i < 8; i++) {
		assert.ok(Math.abs(out[i] - i * 0.1) < 1e-5);
	}
});
