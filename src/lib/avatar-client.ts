"use client";

import { useSyncExternalStore } from "react";
import { API_URL } from "@/lib/config";
import { AVATAR_MAX_BYTES, AVATAR_PIXELS } from "@/lib/poker/avatar";
import { ApiError, apiRequest } from "@/lib/session";
import { withPass } from "@/lib/training-client";

// Profile pictures in the browser: shrink a chosen image to a small square, upload it, and remember the version of
// the user's own picture so that it shows up right away everywhere (other people's pictures carry their version already).

interface Known { uid: string; v: string | null }
const STORAGE_KEY = "pp.avatar";
let mine: Known | null | undefined; // undefined = not read from storage yet
const listeners = new Set<() => void>();

function current(): Known | null {
  if (mine === undefined) {
    try {
      mine = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Known | null;
    } catch {
      mine = null; // storage can be blocked; the picture then shows after the next visit to the Training Center
    }
  }
  return mine;
}

const setMine = (uid: string, v: string | null) => {
  mine = { uid, v };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(mine));
  } catch {
    /* a nicety only */
  }
  listeners.forEach((l) => l());
};

/**
 * Version of the given user's own picture, or null when it is not known (or there is none). Remembered in the browser,
 * so the header does not have to ask the server on every page load.
 */
export function useMyAvatarVersion(uid: string | undefined): string | null {
  const known = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, current, () => null);
  return known && known.uid === uid ? known.v : null;
}

/** Called with the ranked profile response, which carries the picture version. */
export function rememberMyAvatar(uid: string, avatar: { v: string; hidden: boolean } | null | undefined) {
  const v = avatar && !avatar.hidden ? avatar.v : null;
  if (current()?.uid !== uid || current()?.v !== v) setMine(uid, v);
}

/** Centre-crops to a square and re-encodes as JPEG: this also drops EXIF data (location, camera) from photos. */
export async function shrinkImage(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error("Please choose an image file.");
  if (file.size > 12_000_000) throw new Error("That image is too large. Please choose one under 12 MB.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("That image could not be read. Try a JPEG, PNG or WebP picture.");
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = AVATAR_PIXELS;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Your browser cannot resize images.");
  ctx.fillStyle = "#ffffff"; // transparent PNGs get a plain background in JPEG
  ctx.fillRect(0, 0, AVATAR_PIXELS, AVATAR_PIXELS);
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, AVATAR_PIXELS, AVATAR_PIXELS);
  bitmap.close();
  for (const quality of [0.86, 0.7, 0.5]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= AVATAR_MAX_BYTES) return blob;
  }
  throw new Error("That image does not compress well enough. Please choose another one.");
}

export async function uploadAvatar(file: File, uid: string): Promise<string> {
  const blob = await shrinkImage(file);
  const v = await withPass(async (pass) => {
    // Raw bytes, not JSON: apiRequest only speaks JSON, so this one call goes through fetch. The pass is the credential.
    const res = await fetch(`${API_URL}/api/training/ranked/avatar`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Training-Pass": pass },
      body: blob,
    });
    const data = (await res.json().catch(() => ({}))) as { v?: string; error?: string };
    if (!res.ok || !data.v) throw new ApiError(res.status, data.error ?? "Could not save the picture.");
    return data.v;
  });
  setMine(uid, v);
  return v;
}

export async function deleteAvatar(uid: string) {
  await withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/ranked/avatar/remove", {}, { "X-Training-Pass": pass }));
  setMine(uid, null);
}

export const reportAvatar = (uid: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/ranked/avatar/report", { uid }, { "X-Training-Pass": pass }));
