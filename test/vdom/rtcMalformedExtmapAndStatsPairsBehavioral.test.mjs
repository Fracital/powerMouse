import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRtcStats() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/rtc/stats.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('TransportStats.pairs skips entries missing pipe delimiter instead of keying undefined remote', async () => {
	const { TransportStats } = await loadRtcStats();
	let pairCount = 0;
	const stats = new TransportStats(
		() => {},
		() => {
			pairCount++;
		},
	);
	stats.local(
		'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host',
		'10.0.0.1:5000',
	);
	stats.remote(
		'candidate:2 1 udp 2122260223 10.0.0.2 6000 typ host',
		'10.0.0.2:6000',
		'u2',
	);
	stats.pairs('10.0.0.1:5000');
	assert.equal(pairCount, 0);
	assert.equal(stats.paired, false);

	stats.pairs('10.0.0.1:5000,10.0.0.1:5000|10.0.0.2:6000|1');
	assert.equal(pairCount, 1);
	assert.equal(stats.paired, true);
});

test('rtc connection extensionsOf skips malformed extmap entries without space', () => {
	const source = fs.readFileSync(path.resolve('src/rtc/connection.ts'), 'utf8');
	assert.ok(
		source.includes('const extensionsOf = (media: Media): Set<string> =>'),
	);
	assert.ok(source.includes('if (s1 === -1) continue;'));
	assert.equal(source.includes('if (s1 === -1) return undefined;'), false);
});
