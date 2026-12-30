import type { CuaResult } from "./client.js";

export interface Region { x: number; y: number; width: number; height: number }

export function validRegion(r: Region): boolean {
	return !!r && [r.x, r.y, r.width, r.height].every(Number.isSafeInteger) &&
		r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0;
}

/** Only the requested pixels may leave this function, including in error replies. */
export async function cropScreenshot(shot: CuaResult, region: Region): Promise<CuaResult> {
	const fail = (error: string): CuaResult => ({ content: [{ type: "text", text: error }], details: { error }, isError: true });
	const block = shot.content.find(part => part.type === "image");
	if (shot.isError || !block || block.mimeType !== "image/png") return fail("Region capture requires a window PNG. No image returned.");
	const png = Buffer.from(block.data, "base64");
	if (png.length < 33 || png.readBigUInt64BE() !== 0x89504e470d0a1a0an || png.toString("ascii", 12, 16) !== "IHDR") {
		return fail("Invalid window PNG. No image returned.");
	}
	const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
	if (!validRegion(region) || region.x + region.width > width || region.y + region.height > height) {
		return fail(`Region must fit inside the ${width}×${height} window screenshot.`);
	}
	if (width * height > 32_000_000) return fail("Window PNG exceeds the 32-megapixel crop limit.");
	const { x, y } = region;
	try {
		const { PhotonImage, crop } = await import("@silvia-odwyer/photon-node");
		const source = PhotonImage.new_from_byteslice(png);
		try {
			const part = crop(source, x, y, x + region.width, y + region.height);
			try {
				const data = Buffer.from(part.get_bytes()).toString("base64");
				const { pid, window_id, capture_id, session } = shot.details;
				const details = { pid, window_id, capture_id, session, region, window_pixels: { width, height } };
				const text = `Crop ${region.width}×${region.height} of ${width}×${height}. Add (${x}, ${y}) to crop positions for window pixels.`;
				return { content: [{ type: "text", text }, { type: "image", data, mimeType: "image/png" }], details, structuredContent: details };
			} finally { part.free(); }
		} finally { source.free(); }
	} catch {
		return fail("Could not crop the window PNG. No image returned.");
	}
}
