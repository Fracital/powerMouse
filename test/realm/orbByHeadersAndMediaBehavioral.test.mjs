import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w606-beh-'));
	const out = path.join(dir, 'orb.mjs');
	await build({
		entryPoints: ['src/server/orb.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('orbByHeaders classifies JS/safelisted, never-sniffed, 206 listed, and nosniff headers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const check = (ct, status = 200, xcto = null) => {
			const h = new Headers();
			if (ct) h.set('Content-Type', ct);
			if (xcto) h.set('X-Content-Type-Options', xcto);
			return mod.orbByHeaders(h, status);
		};

		assert.equal(check('text/javascript; charset=utf-8'), 'allow');
		assert.equal(check('application/javascript'), 'allow');
		assert.equal(check('text/css'), 'allow');
		assert.equal(check('image/svg+xml'), 'allow');

		assert.equal(check('text/csv'), 'block');
		assert.equal(check('application/pdf'), 'block');
		assert.equal(
			check(
				'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			),
			'block',
		);

		assert.equal(check('application/json', 206), 'block');
		assert.equal(check('text/html', 206), 'block');
		assert.equal(check('application/atom+xml', 206), 'block');
		assert.equal(check('text/plain', 206), 'sniff');

		assert.equal(check('text/plain', 200, ' NOSNIFF, other'), 'block');
		assert.equal(check('application/json', 200, 'nosniff'), 'block');
		assert.equal(check('application/octet-stream', 200, 'nosniff'), 'sniff');
		assert.equal(check(null, 200), 'sniff');
	} finally {
		await cleanup();
	}
});

test('orbMedia recognizes image/audio/video magic bytes and rejects short or UTF-16 BOM buffers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const u8 = (...arr) => new Uint8Array(arr);
		assert.equal(mod.orbMedia(u8(0x89)), false);
		assert.equal(mod.orbMedia(u8(0xff, 0xfe, 0x3c, 0x00)), false);
		assert.equal(mod.orbMedia(u8(0x89, 0x50, 0x4e, 0x47)), true); // PNG
		assert.equal(mod.orbMedia(u8(0xff, 0xd8, 0xff, 0xe0)), true); // JPEG
		assert.equal(mod.orbMedia(u8(0x47, 0x49, 0x46, 0x38)), true); // GIF
		assert.equal(mod.orbMedia(u8(0x42, 0x4d)), true); // BMP
		assert.equal(mod.orbMedia(u8(0x00, 0x00, 0x01, 0x00)), true); // ICO
		assert.equal(mod.orbMedia(u8(0x00, 0x00, 0x02, 0x00)), true); // CUR
		assert.equal(mod.orbMedia(u8(0x52, 0x49, 0x46, 0x46)), true); // RIFF
		assert.equal(mod.orbMedia(u8(0x4f, 0x67, 0x67, 0x53)), true); // Ogg
		assert.equal(mod.orbMedia(u8(0x1a, 0x45, 0xdf, 0xa3)), true); // WebM
		assert.equal(mod.orbMedia(u8(0x49, 0x44, 0x33, 0x03)), true); // ID3
		assert.equal(mod.orbMedia(u8(0x66, 0x4c, 0x61, 0x43)), true); // FLAC
		assert.equal(mod.orbMedia(u8(0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70)), true); // ftyp
		assert.equal(mod.orbMedia(u8(0xff, 0xfb, 0x90, 0x00)), true); // MPEG audio
		assert.equal(mod.orbMedia(u8(0x7b, 0x22, 0x61, 0x22)), false); // JSON
	} finally {
		await cleanup();
	}
});
