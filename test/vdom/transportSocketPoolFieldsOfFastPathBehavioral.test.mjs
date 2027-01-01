import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entryPoint) {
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

test('socketPool fieldsOf fast path parses full, partial, minimal, invalid, and override queue headers', async () => {
	const { fieldsOf } = await loadBundle('src/transport/socketPool.ts');
	const { REQUEST_QUEUE } = await loadBundle('src/transport/requestQueue.ts');
	const { NETWORK_PARTITION } = await loadBundle(
		'src/transport/networkPartition.ts',
	);
	const url = new URL('https://example.com/app.js');

	const full = fieldsOf(url, [
		['accept', '*/*'],
		[REQUEST_QUEUE, '3 anonymous req-42 1735700000123 image'],
		[NETWORK_PARTITION, 'part-a'],
	]);
	assert.deepEqual(full, {
		origin: 'https://example.com',
		partition: 'part-a',
		credentials: 'anonymous',
		urgency: 3,
		id: 'req-42',
		asked: 1735700000123,
		image: true,
	});

	// Partial header without asked/kind keeps defaults and fills asked with now()
	const partial = fieldsOf(url, [[REQUEST_QUEUE, '2 credentialed id-7']]);
	assert.equal(partial.urgency, 2);
	assert.equal(partial.credentials, 'credentialed');
	assert.equal(partial.id, 'id-7');
	assert.equal(partial.image, false);
	assert.ok(partial.asked > 0);

	// Minimal header with only urgency
	const minimal = fieldsOf(url, [[REQUEST_QUEUE, '0']]);
	assert.equal(minimal.urgency, 0);
	assert.equal(minimal.credentials, 'credentialed');
	assert.equal(minimal.id, '');
	assert.equal(minimal.image, false);
	assert.ok(minimal.asked > 0);

	// Non-numeric urgency becomes 0; non-positive asked is ignored
	const bad = fieldsOf(url, [[REQUEST_QUEUE, 'abc anonymous id1 -5 other']]);
	assert.equal(bad.urgency, 0);
	assert.equal(bad.credentials, 'anonymous');
	assert.equal(bad.id, 'id1');
	assert.equal(bad.image, false);
	assert.ok(bad.asked > 0);

	// Shorter later header resets id and image while preserving credentials/asked fallback
	const override = fieldsOf(url, [
		[REQUEST_QUEUE, '2 anonymous id9 555 image'],
		[REQUEST_QUEUE.toUpperCase(), '4'],
	]);
	assert.equal(override.urgency, 4);
	assert.equal(override.credentials, 'anonymous');
	assert.equal(override.id, '');
	assert.equal(override.asked, 555);
	assert.equal(override.image, false);

	// Non-image kind or extra token stays false
	const notImage = fieldsOf(url, [[REQUEST_QUEUE, '1 credentialed x 10 img']]);
	assert.equal(notImage.image, false);
});
