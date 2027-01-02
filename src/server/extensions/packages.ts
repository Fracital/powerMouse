// An extension package read down to its files, its manifest and its id
// (docs/extensions.md "Installing"): a .crx (2 or 3) or a .zip as bytes, or
// an unpacked extension's files. The id is Chrome's: from manifest `key`,
// else the CRX3 header's, else the CRX2 key's; an extension that carries
// none gets one from its name and file name, stable across reinstalls.
// Ported from STicks (Sticks.install).
import { decodeBase64 } from '../../base64';
import { idFromKey, idFromText, parseCrx } from '../../extensions/crx';
import { parseManifest } from '../../extensions/manifest';
import { cleanPath } from '../../extensions/origin';
import { ExtensionError, type Manifest } from '../../extensions/types';
import { readZip } from '../../extensions/zip';
import type { PackedFile, PackIndex } from './store';

export interface ReadPackage {
	id: string;
	manifest: Manifest;
	/** the package's bytes, and where each file is in them (PackageFiles) */
	pack: Blob;
	index: PackIndex;
}

const decoder = new TextDecoder();
const WS_RE = /\s+/g;
const WS_TEST_RE = /\s/;

function isIdRange(s: string, start: number): boolean {
	const end = start + 32;
	if (end > s.length) return false;
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
}

function findXId(x: string): string | null {
	const len = x.length;
	let pos = 0;
	while (pos < len) {
		const idx = x.indexOf('id=', pos);
		if (idx === -1) return null;
		const start = idx + 3;
		const end = start + 32;
		if (
			(idx === 0 || x.charCodeAt(idx - 1) === 38) &&
			end <= len &&
			(end === len || x.charCodeAt(end) === 38) &&
			isIdRange(x, start)
		)
			return x.slice(start, end);
		pos = start;
	}
	return null;
}

function findStorePathId(pathname: string): string | null {
	const len = pathname.length;
	let pos = 0;
	while (pos < len) {
		const idx = pathname.indexOf('/', pos);
		if (idx === -1) return null;
		const start = idx + 1;
		const end = start + 32;
		if (end > len) return null;
		if (end === len)
			return isIdRange(pathname, start) ? pathname.slice(start, end) : null;
		const next = pathname.charCodeAt(end);
		if (
			(next === 47 || next === 63 || next === 35) &&
			isIdRange(pathname, start)
		)
			return pathname.slice(start, end);
		pos = start;
	}
	return null;
}

const decode = (bytes: Uint8Array | undefined) =>
	bytes ? decoder.decode(bytes) : '';

function base64Bytes(text: string): Uint8Array {
	const clean = WS_TEST_RE.test(text) ? text.replace(WS_RE, '') : text;
	return decodeBase64(clean);
}

async function idOf(
	manifest: Manifest,
	crxId: string | null,
	publicKey: Uint8Array | null,
	filename: string,
): Promise<string> {
	if (typeof manifest.key === 'string' && manifest.key)
		try {
			return await idFromKey(base64Bytes(manifest.key));
		} catch (error) {
			throw new ExtensionError(
				'bad-manifest',
				'manifest.json has a "key" that is not base64',
			);
		}
	if (crxId) return crxId;
	if (publicKey) return idFromKey(publicKey);
	return idFromText(`${manifest.name}\n${filename}`);
}

/** a file of the package before it is stored: where it is in the blob, and its manifest's bytes */
interface Found {
	at: PackedFile;
	read(): Promise<Uint8Array>;
}

/** the files of a file map whose manifest may sit in a folder of its own */
function rooted(all: Map<string, Found>): Map<string, Found> {
	if (all.has('manifest.json')) return all;
	let nested: string | undefined;
	let bestDepth = Infinity;
	for (const name of all.keys()) {
		if (!name.endsWith('/manifest.json')) continue;
		let depth = 0;
		for (let i = 0; i < name.length; i++)
			if (name.charCodeAt(i) === 47) depth++;
		if (depth < bestDepth) {
			bestDepth = depth;
			nested = name;
		}
	}
	if (!nested)
		throw new ExtensionError(
			'no-manifest',
			'the package has no manifest.json (at its root or in one folder)',
		);
	const prefix = nested.slice(0, -'manifest.json'.length);
	const out = new Map<string, Found>();
	for (const [name, found] of all)
		if (name.startsWith(prefix)) out.set(name.slice(prefix.length), found);
	return out;
}

async function finish(
	all: Map<string, Found>,
	pack: Blob,
	crxId: string | null,
	publicKey: Uint8Array | null,
	filename: string,
): Promise<ReadPackage> {
	const found = rooted(all);
	let manifest: Manifest;
	try {
		manifest = parseManifest(decode(await found.get('manifest.json')?.read()));
	} catch (error) {
		throw new ExtensionError(
			'bad-manifest',
			error instanceof Error ? error.message : String(error),
		);
	}
	const index: PackIndex = Object.create(null);
	for (const [name, file] of found) index[name] = file.at;
	return {
		id: await idOf(manifest, crxId, publicKey, filename),
		manifest,
		pack,
		index,
	};
}

/**
 * A .crx or .zip: its ZIP is kept as it came, and only its manifest is
 * inflated now (every other file when it is read, PackageFiles)
 */
export async function readPackage(
	bytes: Uint8Array,
	filename: string,
): Promise<ReadPackage> {
	let parts;
	try {
		parts = parseCrx(bytes);
	} catch (error) {
		throw new ExtensionError(
			'bad-package',
			`${filename} is not a package STomp can read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const all = new Map<string, Found>();
	try {
		for (const entry of readZip(parts.zip)) {
			const entryLen = entry.name.length;
			if (entryLen > 0) {
				const last = entry.name.charCodeAt(entryLen - 1);
				if (last === 47 || last === 92) continue;
			}
			const name = cleanPath(entry.name);
			if (!name || name === '__MACOSX' || name.startsWith('__MACOSX/'))
				continue;
			all.set(name, {
				at: [
					entry.dataOffset(),
					entry.compressedSize,
					entry.size,
					entry.method,
				],
				read: entry.read,
			});
		}
	} catch (error) {
		throw new ExtensionError(
			'bad-package',
			`${filename} is neither a .crx nor a .zip STomp can read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return finish(
		all,
		new Blob([parts.zip as Uint8Array<ArrayBuffer>]),
		parts.crxId,
		parts.publicKey,
		filename,
	);
}

/** an unpacked extension's files, stored end to end in one blob */
export async function readUnpacked(
	given: Record<string, ArrayBuffer>,
	filename: string,
): Promise<ReadPackage> {
	const all = new Map<string, Found>();
	const parts: ArrayBuffer[] = [];
	let at = 0;
	for (const name in given) {
		if (!Object.prototype.hasOwnProperty.call(given, name)) continue;
		const data = given[name];
		const clean = cleanPath(name);
		if (!clean || !(data instanceof ArrayBuffer)) continue;
		all.set(clean, {
			at: [at, data.byteLength, data.byteLength, 0],
			read: async () => new Uint8Array(data),
		});
		parts.push(data);
		at += data.byteLength;
	}
	return finish(all, new Blob(parts), null, null, filename);
}
/**
 * The Web Store id a source names: an id, a Web Store detail page
 * (`chromewebstore.google.com/detail/<slug>/<id>`, the old
 * `chrome.google.com/webstore/detail/...`), or an update service URL with
 * `x=id%3D<id>`; null for anything else
 */
function isExtensionIdLower(id: string): boolean {
	if (id.length !== 32) return false;
	for (let i = 0; i < 32; i++) {
		const code = id.charCodeAt(i);
		if (code < 97 || code > 112) return false;
	}
	return true;
}

export function webStoreId(source: string): string | null {
	const text = source.trim();
	if (isExtensionIdLower(text)) return text;
	if (!text || text.indexOf(':') === -1) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch (error) {
		return null;
	}
	const x = url.searchParams.get('x');
	if (x) {
		const id = findXId(x);
		if (id) return id;
	}
	const host = url.hostname;
	if (
		host === 'chromewebstore.google.com' ||
		host.endsWith('.chromewebstore.google.com') ||
		((host === 'chrome.google.com' || host.endsWith('.chrome.google.com')) &&
			url.pathname.startsWith('/webstore'))
	)
		return findStorePathId(url.pathname);
	return null;
}

/** the update service URL a Web Store id downloads from */
export function webStoreDownload(id: string, chromeVersion: string): string {
	return `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromeVersion)}&acceptformat=crx2,crx3&x=id%3D${encodeURIComponent(id)}%26uc`;
}
