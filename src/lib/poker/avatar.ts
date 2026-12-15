// Profile pictures. The browser shrinks every picture to a small square before uploading; the server does not trust that
// and checks what it receives: size, and the real file type from the first bytes (never from a name or a header).

/** Pictures are sent as 128x128 images, which are a few KB; anything above this is refused. */
export const AVATAR_MAX_BYTES = 40_000;
export const AVATAR_PIXELS = 128;
/** Distinct players who must report a picture before it is hidden. */
export const AVATAR_HIDE_REPORTS = 3;
export const AVATAR_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type AvatarType = (typeof AVATAR_TYPES)[number];

/** The image type from the file's magic bytes, or null when it is not a JPEG, PNG or WebP. SVG and GIF are refused on purpose. */
export function detectImage(bytes: Uint8Array): AvatarType | null {
  const at = (i: number) => bytes[i];
  if (bytes.length < 12) return null;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47 && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return "image/png";
  // "RIFF" .... "WEBP"
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return "image/webp";
  return null;
}

/** Where a player's picture is served from. The version makes the URL change with the picture, so it can be cached for good. */
export function avatarPath(uid: string, version?: string | null): string {
  return `/api/training/avatar/${encodeURIComponent(uid)}${version ? `?v=${encodeURIComponent(version)}` : ""}`;
}

/** What a table (or list) knows about a player besides the name. */
export interface PlayerMeta {
  /** Rank 1..10 in the variant of this table. */
  rank?: number;
  rating?: number;
  /** Version of the profile picture; absent when there is none. */
  av?: string;
}
