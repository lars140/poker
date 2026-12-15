"use client";

import { dropPushSubscription, pushKey, savePushSubscription } from "@/lib/training-client";

// Browser side of Web Push. The service worker (public/sw.js) shows the notification; the key stored here lets it
// ask the server what to show, without any login in the worker.

export type PushState = "unsupported" | "denied" | "unconfigured" | "off" | "on";

const DB = "primepoker-push";
const STORE = "kv";

export const pushSupported = () =>
  typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function put(key: string, value: string | null) {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    if (value === null) tx.objectStore(STORE).delete(key);
    else tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

function applicationServerKey(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export async function currentPushState(): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub && Notification.permission === "granted") return "on";
    const { key } = await pushKey();
    return key ? "off" : "unconfigured";
  } catch {
    return "off";
  }
}

/** Must be called from a click: browsers only show the permission prompt after a user gesture. */
export async function enablePush(): Promise<void> {
  if (!pushSupported()) throw new Error("This browser does not support notifications.");
  const { key } = await pushKey();
  if (!key) throw new Error("Notifications are not set up on this server yet.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications are blocked. Allow them in the browser's site settings.");

  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: applicationServerKey(key) };
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe(options);

  // The browser supplies randomness; the server binds it to this account, signs it and sends the final key back.
  try {
    const { key: signed } = await savePushSubscription(sub.endpoint, randomHex(24));
    await put("pushKey", signed);
  } catch (e) {
    await sub.unsubscribe().catch(() => undefined);
    await put("pushKey", null);
    throw e;
  }
}

export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await dropPushSubscription(sub.endpoint).catch(() => undefined);
    await sub.unsubscribe().catch(() => undefined);
  }
  await put("pushKey", null);
}

/** Shows an OS notification from the page (used when a popup arrives while the tab is in the background). */
export async function showLocalNotification(title: string, body: string, url: string, tag: string) {
  if (!pushSupported() || Notification.permission !== "granted") return;
  const reg = await navigator.serviceWorker.getRegistration("/");
  await reg?.showNotification(title, { body, tag, icon: "/icon.png", data: { url } });
}
