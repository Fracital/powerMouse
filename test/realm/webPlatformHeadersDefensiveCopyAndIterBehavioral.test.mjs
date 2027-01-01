import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualHeaders returns defensive getSetCookie copy, supports repeated iteration, and sorts forEach/keys/values', async () => {
	const { VirtualHeaders } = await loadWebPlatform();

	// Defensive copy on getSetCookie() (E291)
	const h = new VirtualHeaders();
	h.append('Set-Cookie', 'a=1');
	h.append('Set-Cookie', 'b=2');
	const cookies = h.getSetCookie();
	cookies.push('mutated=3');
	assert.deepEqual(h.getSetCookie(), ['a=1', 'b=2']);

	// Multiple Set-Cookie get('set-cookie') matches native Headers (E292)
	const nh = new Headers();
	nh.append('Set-Cookie', 'a=1');
	nh.append('Set-Cookie', 'b=2');
	assert.equal(h.get('set-cookie'), nh.get('set-cookie'));

	// Repeated Symbol.iterator, sorted keys/values, and forEach order (E293-E296)
	const pairs = new VirtualHeaders([
		['X-B', '2'],
		['X-A', '1'],
	]);
	assert.deepEqual(
		[...pairs],
		[
			['x-a', '1'],
			['x-b', '2'],
		],
	);
	assert.deepEqual(
		[...pairs],
		[
			['x-a', '1'],
			['x-b', '2'],
		],
	);
	assert.deepEqual([...pairs.keys()], ['x-a', 'x-b']);
	assert.deepEqual([...pairs.values()], ['1', '2']);

	const visited = [];
	pairs.forEach((value, key) => visited.push(`${key}=${value}`));
	assert.deepEqual(visited, ['x-a=1', 'x-b=2']);

	pairs.delete('X-A');
	assert.deepEqual([...pairs], [['x-b', '2']]);
});
