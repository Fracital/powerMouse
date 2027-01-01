import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/extensions/dnr/engine.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { DnrEngine } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('DnrEngine empty-extension beforeRequest returns lightweight state with lazy params and shared outcome', () => {
	const engine = new DnrEngine();
	const req = {
		url: 'https://cdn.example.com/assets/app.js',
		initiator: 'https://www.example.com',
		type: 'script',
		method: 'GET',
		tabId: 1,
		frame: null,
	};
	const r1 = engine.beforeRequest(req);
	const r2 = engine.beforeRequest(req);
	assert.deepEqual(r1.outcome, { type: 'none' });
	assert.equal(r1.outcome, r2.outcome);
	assert.deepEqual(r1.state.actions, []);
	assert.equal(r1.state.request, req);
	// Lazy params builds on demand and caches on the instance
	const p = r1.state.params;
	assert.equal(p.host, 'cdn.example.com');
	assert.equal(r1.state.params, p);
});
