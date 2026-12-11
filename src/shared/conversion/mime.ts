/** The families a drop log names; any other type logs as "other", a value off the MIME shape as "unparseable". */
const LOGGED_MIME_FAMILIES = ["image", "audio", "application", "text"] as const;

export type LoggedMimeFamily = (typeof LOGGED_MIME_FAMILIES)[number] | "other" | "unparseable";

export function isTextMimeType(mime: string): boolean {
	const lower = mime.toLowerCase();
	return lower.startsWith("text/") || lower === "application/json" || lower.endsWith("+json");
}

export function isImageMimeType(mime: string): boolean {
	return mime.toLowerCase().startsWith("image/");
}

export function isPdfMimeType(mime: string): boolean {
	return mime.toLowerCase() === "application/pdf";
}

/**
 * The input_audio wire format for an audio MIME type, or undefined for audio the wire shape does not name (the OpenAI
 * input_audio block takes only wav and mp3).
 */
export function audioInputFormatForMime(mime: string): "wav" | "mp3" | undefined {
	switch (mime.toLowerCase()) {
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
		case "audio/vnd.wave":
			return "wav";
		case "audio/mp3":
		case "audio/mpeg":
			return "mp3";
		default:
			return undefined;
	}
}

/**
 * Model-supplied MIME values must pass this before they are attached to a host part: an arbitrary string here is
 * response-derived text. A log carries loggedMimeFamily instead, never the value itself.
 */
export function isSafeMimeType(mime: string): boolean {
	return mime.length <= 100 && /^[\w.+-]+\/[\w.+-]+$/.test(mime);
}

/**
 * The classification a dropped part's MIME is logged as. The subtype is the model's or a tool's own text (a server
 * puts it in the data URL of an image it generated), and the logs feed the issue report, so only the family travels.
 */
export function loggedMimeFamily(mime: string): LoggedMimeFamily {
	if (!isSafeMimeType(mime)) {
		return "unparseable";
	}

	const type = mime.slice(0, mime.indexOf("/")).toLowerCase();
	return LOGGED_MIME_FAMILIES.find((family) => family === type) ?? "other";
}
