import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadSdp() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/rtc/sdp.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function referenceCandidateFields(value) {
	const text = value.startsWith('candidate:') ? value.slice(10) : value;
	const parts = text.split(' ');
	if (parts.length < 8 || parts[6] !== 'typ') return null;
	return {
		foundation: parts[0],
		component: parts[1],
		protocol: parts[2],
		priority: parts[3],
		address: parts[4],
		port: parts[5],
		type: parts[7],
		rest: parts.slice(8),
	};
}

test('candidateFields indexOf scan matches split/slice reference across valid, rest, trailing-space, and invalid lines', async () => {
	const { candidateFields, candidateLine } = await loadSdp();

	const samples = [
		'candidate:842163049 1 udp 1677729535 192.0.2.1 54321 typ srflx raddr 10.0.0.2 rport 54321 generation 0 ufrag abcd',
		'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host',
		'1 2 tcp 1518280447 2001:db8::1 9 typ host tcptype active',
		'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ host  extra ',
		'candidate:1 1 udp 2122260223 10.0.0.1 5000 typ ',
		'candidate:1 1 udp 2122260223 10.0.0.1 5000 nottyp host',
		'candidate:1 1 udp 2122260223 10.0.0.1 5000',
		'candidate:1 1 udp',
		'',
	];

	for (const sample of samples) {
		const got = candidateFields(sample);
		const exp = referenceCandidateFields(sample);
		assert.deepEqual(got, exp, sample);
		if (got) {
			const expectedLine = sample.startsWith('candidate:')
				? sample
				: `candidate:${sample}`;
			assert.equal(candidateLine(got), expectedLine, sample);
		}
	}
});
