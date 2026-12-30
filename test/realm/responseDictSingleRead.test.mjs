import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRealmModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualResponse constructor and VirtualResponse.json read init getters once', async () => {
	const mod = await loadRealmModule('src/realm/mdnWebPlatform.ts');
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const errRes = new mod.VirtualResponse(
		null,
		Object.defineProperties({}, { type: track('errType', 'error') }),
	);
	assert.equal(errRes.type, 'error');
	assert.equal(errRes.status, 0);

	const jsonRes = mod.VirtualResponse.json(
		{ ok: true },
		Object.defineProperties(
			{},
			{
				status: track('jsonStatus', 201),
				headers: track('jsonHeaders', { 'x-from': 'test' }),
				type: track('jsonType', 'basic'),
			},
		),
	);
	assert.equal(jsonRes.status, 201);
	assert.equal(jsonRes.type, 'basic');
	assert.equal(jsonRes.headers.get('content-type'), 'application/json');
	assert.equal(jsonRes.headers.get('x-from'), 'test');

	assert.throws(() => new mod.VirtualResponse('x', { status: 204 }), TypeError);
	assert.throws(
		() => new mod.VirtualResponse(null, { status: 99 }),
		RangeError,
	);

	for (const [key, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${key}`);
	}
});
