import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeFrame(id, connected = true) {
	return { id, element: { isConnected: connected } };
}

test('ClientFrames attributes clients, falls back to owner, and prunes disconnected frames', async () => {
	const mod = await bundleAndImport('src/controller/clientFrames.ts');
	const f1 = makeFrame('f1');
	const f2 = makeFrame('f2');
	const frames = [f1, f2];
	const cf = new mod.ClientFrames(
		() => frames,
		async () => [],
	);

	assert.equal(cf.frame('c1'), null);
	assert.deepEqual(cf.sizes, { clients: 0, silent: 0 });

	cf.silence('c1');
	assert.equal(cf.silent('c1'), true);
	assert.deepEqual(cf.sizes, { clients: 0, silent: 1 });

	// Attributing clears silent status.
	cf.attribute('c1', f1);
	assert.equal(cf.silent('c1'), false);
	assert.equal(cf.frame('c1'), f1);
	assert.equal(cf.frame('worker-1', 'c1'), f1);

	// Disconnected frame is dropped on lookup and owner fallback still works.
	cf.attribute('c2', f2);
	f2.element.isConnected = false;
	assert.equal(cf.frame('c2'), null);
	assert.equal(cf.frame('c2', 'c1'), f1);
	assert.deepEqual(cf.sizes, { clients: 1, silent: 0 });

	// Removing f1 from frames() list also invalidates its entry.
	frames.splice(0, 1);
	assert.equal(cf.frame('c1'), null);
	assert.deepEqual(cf.sizes, { clients: 0, silent: 0 });
});

test('ClientFrames polls gone() every 16 additions and swallows errors', async () => {
	const mod = await bundleAndImport('src/controller/clientFrames.ts');
	const f1 = makeFrame('f1');
	const asked = [];
	let mode = 'remove-first-two';

	const cf = new mod.ClientFrames(
		() => [f1],
		(ids) => {
			asked.push(ids);
			if (mode === 'throw') throw new Error('sync fail');
			if (mode === 'reject') return Promise.reject(new Error('async fail'));
			return Promise.resolve(['c0', 's0']);
		},
	);

	// 15 additions do not trigger gone() yet.
	for (let i = 0; i < 10; i++) cf.attribute(`c${i}`, f1);
	for (let i = 0; i < 5; i++) cf.silence(`s${i}`);
	assert.equal(asked.length, 0);

	// 16th addition triggers gone() and deletes returned clients/silent entries.
	cf.silence('s5');
	await new Promise((r) => setImmediate(r));
	assert.equal(asked.length, 1);
	assert.equal(cf.frame('c0'), null);
	assert.equal(cf.silent('s0'), false);
	assert.equal(cf.frame('c1'), f1);

	// Rejected gone() leaves remaining entries intact.
	mode = 'reject';
	for (let i = 0; i < 16; i++) cf.silence(`r${i}`);
	await new Promise((r) => setImmediate(r));
	assert.equal(asked.length, 2);
	assert.equal(cf.silent('r15'), true);

	// Synchronous throw from gone() is swallowed and allows future polls.
	mode = 'throw';
	for (let i = 0; i < 16; i++) cf.silence(`t${i}`);
	await new Promise((r) => setImmediate(r));
	assert.equal(asked.length, 3);
});

test('ClientFrames caps clients and silent sets at 1024 entries (oldest evicted)', async () => {
	const mod = await bundleAndImport('src/controller/clientFrames.ts');
	const f1 = makeFrame('f1');
	const cf = new mod.ClientFrames(
		() => [f1],
		async () => [],
	);

	for (let i = 0; i < 1030; i++) {
		cf.attribute(`c${i}`, f1);
		cf.silence(`s${i}`);
	}
	assert.deepEqual(cf.sizes, { clients: 1024, silent: 1024 });
	assert.equal(cf.frame('c0'), null);
	assert.equal(cf.frame('c5'), null);
	assert.equal(cf.frame('c6'), f1);
	assert.equal(cf.silent('s0'), false);
	assert.equal(cf.silent('s6'), true);
});
