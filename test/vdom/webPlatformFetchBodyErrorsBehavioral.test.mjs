import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualRequest,
					VirtualResponse,
				} from './src/realm/mdnWebPlatform.ts';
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

test('VirtualResponse rejects body re-reads across text/json/arrayBuffer/blob/clone and invalid statuses', async () => {
	const { VirtualResponse } = await loadWebPlatform();

	for (const reader of ['text', 'json', 'arrayBuffer', 'blob']) {
		const res = new VirtualResponse('{"a":1}');
		assert.equal(res.bodyUsed, false);
		await res[reader]();
		assert.equal(res.bodyUsed, true);

		for (const again of ['text', 'json', 'arrayBuffer', 'blob']) {
			await assert.rejects(
				() => res[again](),
				TypeError,
				`${reader}->${again}`,
			);
		}
		assert.throws(() => res.clone(), TypeError, `${reader}->clone`);
	}

	for (const badStatus of [0, 99, 100, 199, 600, 999]) {
		assert.throws(
			() => new VirtualResponse('x', { status: badStatus }),
			RangeError,
			`status ${badStatus}`,
		);
	}
});

test('VirtualRequest rejects body on GET/HEAD and re-reads after consumption', async () => {
	const { VirtualRequest } = await loadWebPlatform();

	for (const method of ['GET', 'get', 'HEAD', 'head']) {
		assert.throws(
			() =>
				new VirtualRequest('https://example.test/', {
					method,
					body: 'payload',
				}),
			TypeError,
			method,
		);
	}

	const req = new VirtualRequest('https://example.test/submit', {
		method: 'POST',
		body: '{"ok":true}',
	});
	assert.equal(req.bodyUsed, false);
	assert.deepEqual(await req.json(), { ok: true });
	assert.equal(req.bodyUsed, true);

	for (const again of ['text', 'json', 'arrayBuffer', 'blob']) {
		await assert.rejects(() => req[again](), TypeError, `req->${again}`);
	}
	assert.throws(() => req.clone(), TypeError);
});
