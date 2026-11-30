/**
 * End-to-end encryption of push content.
 *
 * Each iOS device generates a random 256-bit key and registers it with its own OpenPager server.
 * The server seals the visible notification text with AES-256-GCM; the relay and Apple only see
 * ciphertext. The app's Notification Service Extension opens it on the device.
 *
 * Wire format (base64): nonce (12 bytes) || ciphertext || tag (16 bytes)
 * — identical to CryptoKit's `AES.GCM.SealedBox.combined`.
 */

export function b64decode(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function isValidPushKey(keyB64: unknown): keyB64 is string {
  if (typeof keyB64 !== "string") return false;
  try {
    return b64decode(keyB64).length === 32;
  } catch {
    return false;
  }
}

async function importKey(keyB64: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", b64decode(keyB64), { name: "AES-GCM" }, false, [usage]);
}

export async function seal(keyB64: string, plaintext: string): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await importKey(keyB64, "encrypt"), new TextEncoder().encode(plaintext)),
  );
  const combined = new Uint8Array(nonce.length + ct.length);
  combined.set(nonce, 0);
  combined.set(ct, nonce.length);
  return b64encode(combined);
}

export async function open(keyB64: string, sealedB64: string): Promise<string> {
  const combined = b64decode(sealedB64);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: combined.slice(0, 12) },
    await importKey(keyB64, "decrypt"),
    combined.slice(12),
  );
  return new TextDecoder().decode(pt);
}
