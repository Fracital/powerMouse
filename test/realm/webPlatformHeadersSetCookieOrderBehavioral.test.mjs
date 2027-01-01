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

test('VirtualHeaders replaces Set-Cookie on set() and matches native multi-cookie iteration order', async () => {
	const { VirtualHeaders } = await loadWebPlatform();

	// set('set-cookie', ...) replaces all previously appended Set-Cookie values
	const h = new VirtualHeaders();
	h.append('Set-Cookie', 'a=1');
	h.append('set-cookie', 'c=3');
	assert.deepEqual(h.getSetCookie(), ['a=1', 'c=3']);

	h.set('set-cookie', 'b=2');
	assert.deepEqual(h.getSetCookie(), ['b=2']);

	// Multi Set-Cookie entry iteration order matches native Headers identically
	const vh = new VirtualHeaders();
	const nh = new Headers();
	for (const [k, v] of [
		['X-Beta', '2'],
		['Set-Cookie', 's1=1'],
		['X-Alpha', '1'],
		['Set-Cookie', 's2=2'],
	]) {
		vh.append(k, v);
		nh.append(k, v);
	}
	assert.deepEqual([...vh.entries()], [...nh.entries()]);
	assert.deepEqual(vh.getSetCookie(), nh.getSetCookie());

	// Deleting Set-Cookie clears getSetCookie()
	vh.delete('SET-COOKIE');
	assert.deepEqual(vh.getSetCookie(), []);
});
