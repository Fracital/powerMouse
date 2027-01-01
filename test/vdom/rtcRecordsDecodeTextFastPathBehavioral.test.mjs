import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/records.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('encodeText and decodeText round-trip ASCII, UTF-8, equals signs, and empty entries', async () => {
	const { encodeText, decodeText, SEP } = await loadModule();

	assert.deepEqual(decodeText(new Uint8Array(0)), Object.create(null));

	const record = {
		kind: 'candidate',
		addr: '203.0.113.42',
		port: 54321,
		expr: 'a=b=c',
		empty: '',
		label: 'caf\u00e9',
	};
	const encoded = encodeText(record);
	const decoded = decodeText(encoded);
	assert.equal(decoded.kind, 'candidate');
	assert.equal(decoded.addr, '203.0.113.42');
	assert.equal(decoded.port, '54321');
	assert.equal(decoded.expr, 'a=b=c');
	assert.equal(decoded.empty, '');
	assert.equal(decoded.label, 'caf\u00e9');

	const raw = new TextEncoder().encode(`noeq${SEP}k=v${SEP}${SEP}last=1`);
	const parsed = decodeText(raw);
	assert.equal(parsed.noeq, undefined);
	assert.equal(parsed.k, 'v');
	assert.equal(parsed.last, '1');
});
