import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { NETWORK_PARTITION, networkPartitionName } = await loadModule(
	'src/transport/networkPartition.ts',
);
const { parseHostsFile, getSystemHostsPath, UnifiedHostsTable } =
	await loadModule('src/transport/localNetwork.ts');

describe('src/transport/networkPartition', () => {
	test('formats opaque, same-site, cross-site, and partitioned network names', () => {
		assert.equal(NETWORK_PARTITION, '$stomp$network');
		assert.equal(networkPartitionName(null, null, false), 'opaque');
		assert.equal(
			networkPartitionName('https://a.example', 'https://a.example', false),
			'https://a.example same-site',
		);
		assert.equal(
			networkPartitionName('https://a.example', 'https://b.example', false),
			'https://a.example cross-site',
		);
		assert.equal(
			networkPartitionName('https://a.example', 'https://a.example', true),
			'https://a.example cross-site',
		);
		assert.equal(
			networkPartitionName(null, 'https://a.example', false),
			'https://a.example same-site',
		);
	});
});

describe('src/transport/localNetwork', () => {
	test('parses hosts files and resolves UnifiedHostsTable precedence', () => {
		assert.equal(getSystemHostsPath('linux', {}), '/etc/hosts');
		assert.equal(
			getSystemHostsPath('win32', { SystemRoot: 'D:\\Win\\' }),
			'D:\\Win\\System32\\drivers\\etc\\hosts',
		);

		const parsed = parseHostsFile(
			'# comment\r\n127.0.0.1 LOCAL.TEST alias.test # inline\n::1 ipv6.test\nonlyip\n',
		);
		assert.deepEqual(parsed, [
			{ host: 'local.test', ip: '127.0.0.1' },
			{ host: 'alias.test', ip: '127.0.0.1' },
			{ host: 'ipv6.test', ip: '::1' },
		]);

		const table = new UnifiedHostsTable();
		assert.equal(table.version, 0);
		table.loadHostsFileText('10.0.0.1 app.test\n', 'os');
		assert.deepEqual(table.resolveDetailed('APP.TEST'), {
			host: 'app.test',
			ip: '10.0.0.1',
			source: 'os',
		});

		table.set('app.test', '10.0.0.2', 'holywisp');
		assert.equal(table.resolve('app.test'), '10.0.0.2');
		table.set('app.test', '10.0.0.3', 'vibeos');
		assert.equal(table.resolve('app.test'), '10.0.0.3');

		assert.equal(table.delete('app.test', 'vibeos'), true);
		assert.equal(table.resolve('app.test'), '10.0.0.2');
		table.clear('holywisp');
		assert.equal(table.resolve('app.test'), '10.0.0.1');
		assert.ok(table.version >= 5);
		table.clear();
		assert.equal(table.resolve('app.test'), null);
	});
});
