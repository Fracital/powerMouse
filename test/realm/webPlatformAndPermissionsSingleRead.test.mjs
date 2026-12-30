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

test('virtualStructuredClone, VirtualFile, VirtualRequest, and VirtualPermissions.query read option getters once', async () => {
	const webPlatform = await loadRealmModule('src/realm/mdnWebPlatform.ts');
	const idbWorkers = await loadRealmModule(
		'src/realm/mdnIndexedDbAndWorkers.ts',
	);
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const buf = new ArrayBuffer(4);
	const cloned = webPlatform.virtualStructuredClone(
		buf,
		Object.defineProperties({}, { transfer: track('transfer', [buf]) }),
	);
	assert.equal(cloned.byteLength, 4);

	const file = new webPlatform.VirtualFile(
		['hi'],
		'hello.txt',
		Object.defineProperties(
			{},
			{
				lastModified: track('lastModified', 123456),
				webkitRelativePath: track('webkitRelativePath', 'dir/hello.txt'),
			},
		),
	);
	assert.equal(file.lastModified, 123456);
	assert.equal(file.webkitRelativePath, 'dir/hello.txt');

	const controller = new AbortController();
	const req = new webPlatform.VirtualRequest(
		'https://example.com/submit',
		Object.defineProperties(
			{},
			{
				method: track('method', 'POST'),
				headers: track('headers', { 'x-test': '1' }),
				body: track('body', 'payload'),
				signal: track('signal', controller.signal),
			},
		),
	);
	assert.equal(req.headers.get('x-test'), '1');
	assert.equal(req.signal, controller.signal);
	assert.equal(await req.text(), 'payload');

	const perms = new idbWorkers.VirtualPermissions('https://example.com', {
		initialStates: { geolocation: 'granted' },
	});
	const status = await perms.query(
		Object.defineProperties({}, { name: track('permName', 'geolocation') }),
	);
	assert.equal(status.state, 'granted');

	for (const [key, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${key}`);
	}
});
