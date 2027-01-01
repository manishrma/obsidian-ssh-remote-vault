/** Largest file we will try to show in the side-by-side diff. */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/**
 * True when the bytes are valid UTF-8 text small enough to diff:
 * no NUL bytes near the start, and decoding then re-encoding gives the same bytes.
 */
export function isProbablyText(buf: Buffer): boolean {
	if (buf.length > MAX_DIFF_BYTES) return false;
	const probe = Math.min(buf.length, 8000);
	for (let i = 0; i < probe; i++) if (buf[i] === 0) return false;
	return Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

/** Decode and normalise line endings to \n (what the diff editor works with). */
export function decodeText(buf: Buffer): string {
	return buf.toString("utf8").replace(/\r\n?/g, "\n");
}
