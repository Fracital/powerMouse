import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWave3Platform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSecurityPolicyViolationEvent and VirtualNotification clamp non-finite/negative ints to 0', async () => {
	const mod = await loadWave3Platform();
	const ev = new mod.VirtualSecurityPolicyViolationEvent(
		'securitypolicyviolation',
		{
			statusCode: Number.NaN,
			lineNumber: Number.POSITIVE_INFINITY,
			columnNumber: -7,
		},
	);
	assert.equal(ev.statusCode, 0);
	assert.equal(ev.lineNumber, 0);
	assert.equal(ev.columnNumber, 0);

	const n = new mod.VirtualNotification('hi', {
		vibrate: [Number.NaN, -10, Number.POSITIVE_INFINITY, 12.9],
	});
	assert.deepEqual([...n.vibrate], [0, 0, 0, 12]);
});
