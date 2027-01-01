import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadBytecode() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compileToBytecode,
					serializeEstg,
					deserializeEstg,
					sha256Bytes,
					BytecodeEngine,
				} from './src/realm/BytecodeEngine.ts';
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

test('serializeEstg/deserializeEstg roundtrips and rejects corrupted headers/payloads/source', async () => {
	const { compileToBytecode, serializeEstg, deserializeEstg, BytecodeEngine } =
		await loadBytecode();

	const src = 'let s = 0; for (let i = 1; i <= 10; i++) s += i; return s;';
	const mod = compileToBytecode(src, { sourceName: 'sum.js' });
	assert.ok(mod, 'expected source to compile to bytecode');

	const bytes = serializeEstg(mod);
	assert.ok(bytes instanceof Uint8Array && bytes.length > 56);

	const decoded = deserializeEstg(bytes, src);
	assert.ok(decoded);
	const engine = new BytecodeEngine(decoded, { executionMode: 'bytecode' });
	assert.equal(engine.execute({}), 55);

	// Bad magic.
	const badMagic = bytes.slice();
	badMagic[0] ^= 0xff;
	assert.equal(deserializeEstg(badMagic, src), null);

	// Bad version.
	const badVer = bytes.slice();
	badVer[4] = 99;
	assert.equal(deserializeEstg(badVer, src), null);

	// Truncated buffer.
	assert.equal(deserializeEstg(bytes.slice(0, 12), src), null);

	// Flipped payload byte.
	const flipped = bytes.slice();
	flipped[flipped.length - 1] ^= 0x01;
	assert.equal(deserializeEstg(flipped, src), null);

	// Mismatched expectedSource.
	assert.equal(deserializeEstg(bytes, `${src} /* changed */`), null);
});

test('BytecodeEngine tiered mode promotes hot code to jit and enforces maxInstructions', async () => {
	const { compileToBytecode, BytecodeEngine } = await loadBytecode();
	const src = 'let s = 0; for (let i = 1; i <= 50; i++) s += i; return s;';
	const mod = compileToBytecode(src, { sourceName: 'loop.js' });
	assert.ok(mod);

	const engine = new BytecodeEngine(mod, {
		executionMode: 'tiered',
		hotThreshold: 2,
	});
	for (let i = 0; i < 6; i++) {
		assert.equal(engine.execute({}), 1275);
	}
	assert.equal(engine.stats().tier, 'jit');

	// Infinite loop hits maxInstructions budget.
	const infMod = compileToBytecode('let i = 0; while (true) { i++; }', {
		sourceName: 'inf.js',
	});
	assert.ok(infMod);
	const infEngine = new BytecodeEngine(infMod, {
		executionMode: 'bytecode',
		maxInstructions: 500,
	});
	assert.throws(() => infEngine.execute({}), RangeError);
});

test('sha256Bytes matches node:crypto across padding boundaries and UTF-8 emoji', async () => {
	const { sha256Bytes } = await loadBytecode();
	const inputs = [
		'',
		'a',
		'a'.repeat(55),
		'a'.repeat(56),
		'a'.repeat(64),
		'a'.repeat(119),
		'a'.repeat(128),
		'a'.repeat(1000),
		'hello 🌍🚀✨',
		new Uint8Array([0, 1, 127, 128, 254, 255]),
	];
	for (const input of inputs) {
		const actual = Buffer.from(sha256Bytes(input)).toString('hex');
		const expected = createHash('sha256').update(input).digest('hex');
		assert.equal(actual, expected);
	}
});
