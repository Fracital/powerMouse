const objectCreate = Object.create;
const hasOwn = Object.hasOwn;

// The request headers the synchronous bridge sends to the service worker,
// as a plain record (they travel as JSON): from a Headers of any realm (an
// about:blank child's own, which `instanceof Headers` in this bundle does
// not recognise), a list of pairs, or a record. None: undefined.
export function headersRecord(
	headers: HeadersInit | null | undefined,
): Record<string, string> | undefined {
	if (headers === null || headers === undefined) return undefined;
	const record = objectCreate(null) as Record<string, string>;
	if (Array.isArray(headers)) {
		for (let i = 0; i < headers.length; i++) {
			const pair = headers[i];
			const key = String(pair[0]).toLowerCase();
			const value = pair[1];
			record[key] =
				record[key] !== undefined ? `${record[key]}, ${value}` : String(value);
		}
	} else if (typeof (headers as { forEach?: unknown }).forEach === 'function') {
		// a Headers: its own iteration joins repeated names as fetch does
		(headers as Headers).forEach((value, name) => (record[name] = value));
	} else {
		const obj = headers as Record<string, string>;
		for (const name in obj) {
			if (hasOwn(obj, name)) {
				const key = name.toLowerCase();
				const value = obj[name];
				record[key] =
					record[key] !== undefined
						? `${record[key]}, ${value}`
						: String(value);
			}
		}
	}
	return record;
}
