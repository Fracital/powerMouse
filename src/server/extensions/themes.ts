// Themes (docs/extensions.md "Themes"): a package whose manifest has a
// "theme" key is a theme, as Chrome reads it (Manifest::GetType). Chrome
// runs nothing of a theme and grants it nothing: the manifest features of
// extensions (background, content scripts, permissions, rules, pages)
// are ignored for one, with an install warning. The worker keeps a theme
// with the extensions (management.getAll lists it, as type "theme"), but
// loads it from the manifest this file leaves of it, so none of the request
// path, the content scripts, the rules or the hub ever sees code in it.
// One theme is shown at a time (ThemeService): the registry turns off the
// theme a new one replaced and drops it later (registry.ts #replaceThemes).
import { cleanPath } from '../../extensions/origin';
import type {
	ChromeTheme,
	Manifest,
	ThemeImageFile,
} from '../../extensions/types';
import { mimeOf } from './store';
const HAS_OWN = Object.prototype.hasOwnProperty;

/** whether a manifest is a theme's: it has the key, whatever its value (Manifest::GetTypeFromManifestValue) */
export function isTheme(manifest: Manifest): boolean {
	return HAS_OWN.call(manifest, 'theme');
}

/** the manifest keys a theme keeps: the ones every type of package has */
const isThemeKey = (key: string): boolean => {
	switch (key.length) {
		case 3:
			return key === 'key';
		case 4:
			return key === 'name';
		case 5:
			return key === 'icons' || key === 'theme';
		case 6:
			return key === 'author';
		case 7:
			return key === 'version';
		case 10:
			return key === 'short_name' || key === 'update_url';
		case 11:
			return key === 'description';
		case 12:
			return key === 'version_name' || key === 'homepage_url';
		case 14:
			return key === 'default_locale';
		case 16:
			return key === 'manifest_version';
		case 22:
			return key === 'minimum_chrome_version';
		default:
			return false;
	}
};

/** a theme's manifest without what Chrome ignores for a theme, and a warning for each key left out */
export function themeManifest(manifest: Manifest): {
	manifest: Manifest;
	warnings: string[];
} {
	const kept: Record<string, unknown> = {};
	const warnings: string[] = [];
	for (const key in manifest) {
		if (!Object.prototype.hasOwnProperty.call(manifest, key)) continue;
		if (isThemeKey(key)) kept[key] = manifest[key];
		else
			warnings.push(
				`"${key}" is ignored: a theme runs no code and has no permissions`,
			);
	}
	return { manifest: kept as Manifest, warnings };
}

const SCALES = /^\d+_percent$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const section = (value: unknown): Record<string, unknown> =>
	isObject(value) ? { ...value } : {};

/**
 * manifest.theme's four sections, Chrome's keys and values unchanged, its
 * images read from the package (`read` gives a file's bytes, null for one
 * it does not have). An image Chrome could not load (a path that is no
 * file, a value that is neither a path nor a dictionary of scales) is left
 * out, as BrowserThemePack leaves it out.
 */
export async function themeSections(
	manifest: Manifest,
	read: (path: string) => Promise<Uint8Array | null>,
): Promise<ChromeTheme<ThemeImageFile>> {
	const theme = isObject(manifest.theme) ? manifest.theme : null;
	const file = async (value: unknown): Promise<ThemeImageFile | null> => {
		if (typeof value !== 'string' || !value) return null;
		const path = cleanPath(value);
		if (!path) return null;
		let bytes: Uint8Array | null;
		try {
			bytes = await read(path);
		} catch {
			return null;
		}
		if (!bytes) return null;
		const mime = mimeOf(path);
		const semi = mime.indexOf(';');
		return {
			path,
			type: semi >= 0 ? mime.slice(0, semi) : mime,
			bytes:
				bytes.byteOffset === 0 &&
				bytes.byteLength === bytes.buffer.byteLength &&
				bytes.buffer instanceof ArrayBuffer
					? bytes.buffer
					: (bytes.slice().buffer as ArrayBuffer),
		};
	};
	const images: ChromeTheme<ThemeImageFile>['images'] = Object.create(null);
	if (theme && isObject(theme.images)) {
		const tasks: Promise<void>[] = [];
		const rawImages = theme.images;
		for (const key in rawImages) {
			if (!Object.prototype.hasOwnProperty.call(rawImages, key)) continue;
			const value = rawImages[key];
			if (typeof value === 'string') {
				tasks.push(
					file(value).then((found) => {
						if (found) images[key] = found;
					}),
				);
			} else if (isObject(value)) {
				const scaled: Record<string, ThemeImageFile> = Object.create(null);
				let scaledCount = 0;
				for (const scale in value) {
					if (!Object.prototype.hasOwnProperty.call(value, scale)) continue;
					const path = value[scale];
					if (SCALES.test(scale))
						tasks.push(
							file(path).then((found) => {
								if (!found) return;
								scaled[scale] = found;
								if (!scaledCount++) images[key] = scaled;
							}),
						);
				}
			}
		}
		if (tasks.length) await Promise.all(tasks);
	}
	return {
		colors: section(theme?.colors),
		tints: section(theme?.tints),
		properties: section(theme?.properties),
		images,
	};
}
