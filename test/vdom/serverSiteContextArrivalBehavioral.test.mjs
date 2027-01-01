import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { contextDeparture, contextArrived } from './src/server/siteContext';
				export { rememberUpgradeInsecure, upgradesInsecure } from './src/server/insecureRequests';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('contextDeparture and contextArrived round-trip upgradeInsecure and ignore missing context', async () => {
	const {
		contextDeparture,
		contextArrived,
		rememberUpgradeInsecure,
		upgradesInsecure,
	} = await loadModules();
	const dir = '/stomp/s1/';
	const fromUrl = `https://slot-a.example${dir}html/abc`;
	const toUrl = `https://slot-b.example${dir}html/abc`;

	// No state recorded returns undefined
	assert.equal(await contextDeparture(fromUrl, null, dir), undefined);

	// Undefined context is a safe no-op
	contextArrived(undefined, toUrl, dir, false);
	assert.equal(upgradesInsecure(undefined, toUrl), false);

	// Round-trip upgradeInsecure flag across slots
	rememberUpgradeInsecure(fromUrl);
	const departed = await contextDeparture(fromUrl, null, dir);
	assert.deepEqual(departed, { upgradeInsecure: true });

	contextArrived(departed, toUrl, dir, false);
	assert.equal(upgradesInsecure(undefined, toUrl), true);
});
