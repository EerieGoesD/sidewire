// The store checks behind Remote rooms that are not Google's: HUAWEI IAP (the
// AppGallery build), Amazon (Fire tablets) and the Microsoft Store (the Windows
// build). Google Play's is in index.js.

// ── AppGallery ──
// The app sends Huawei's own signed record of the subscription. Only Huawei
// can sign it, for this app, so the relay checks the signature with the app's
// IAP public key (secret HUAWEI_IAP_PUBLIC_KEY) and reads the end date inside.
const HUAWEI_PACKAGE_NAME = "com.eeriegoesd.sidewire";
const HUAWEI_PRODUCT_IDS = ["com.eeriegoesd.sidewire.remote.monthly", "com.eeriegoesd.sidewire.remote.yearly"];

function fromBase64(text) {
  const binary = atob(String(text).replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// data is the exact text Huawei signed: parsing and rebuilding it would lose
// the long numbers in it and break the signature.
export async function verifyHuaweiProof(publicKey, proof, now = Date.now()) {
  if (!publicKey || typeof proof?.data !== "string" || typeof proof?.signature !== "string") return false;
  if (proof.data.length > 8192 || proof.signature.length > 2048) return false;
  try {
    const pss = /PSS/i.test(String(proof.algorithm || ""));
    const algorithm = pss ? { name: "RSA-PSS", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("spki", fromBase64(publicKey), algorithm, false, ["verify"]);
    const signed = await crypto.subtle.verify(
      pss ? { name: "RSA-PSS", saltLength: 32 } : "RSASSA-PKCS1-v1_5",
      key, fromBase64(proof.signature), new TextEncoder().encode(proof.data),
    );
    if (!signed) return false;
    const p = JSON.parse(proof.data);
    if (p.packageName !== HUAWEI_PACKAGE_NAME || !HUAWEI_PRODUCT_IDS.includes(p.productId)) return false;
    // subIsvalid is Huawei's own word at the time it signed; the end date is
    // what makes an old record stop working.
    return p.subIsvalid === true && Number(p.expirationDate) > now;
  } catch { return false; }
}

// ── Amazon Appstore ──
// The app sends its receipt's id and Amazon's id for the person. The relay asks
// Amazon's Receipt Verification Service about it with the developer account's
// shared key (secret AMAZON_SHARED_KEY).
const AMAZON_RVS_URL = "https://appstore-sdk.amazon.com/version/1.0/verifyReceiptId/developer";

// An ended or refunded subscription has a cancel date in the past. A receipt
// from Amazon's sandbox never passes at this address.
export function runningOnAmazon(receipt, now = Date.now()) {
  const ours = HUAWEI_PRODUCT_IDS.includes(receipt?.termSku) || HUAWEI_PRODUCT_IDS.includes(receipt?.productId);
  return ours && receipt.productType === "SUBSCRIPTION" && (receipt.cancelDate == null || Number(receipt.cancelDate) > now);
}

// true / false is Amazon's answer. An error means Amazon did not answer.
export async function verifyAmazonProof(sharedKey, proof) {
  if (!sharedKey || typeof proof?.receiptId !== "string" || typeof proof?.userId !== "string") return false;
  if (!proof.receiptId || !proof.userId || proof.receiptId.length > 1024 || proof.userId.length > 1024) return false;
  const res = await fetch(`${AMAZON_RVS_URL}/${encodeURIComponent(sharedKey)}/user/${encodeURIComponent(proof.userId)}/receiptId/${encodeURIComponent(proof.receiptId)}`);
  if (res.status >= 500 || res.status === 429 || res.status === 496) throw new Error(`Amazon answered ${res.status}`);
  return res.ok && runningOnAmazon(await res.json());
}

// ── Microsoft Store ──
// The app trades a ticket from this relay for a Store ID key: a text signed by
// Microsoft that stands for the person signed in to the Store. The relay asks
// Microsoft which subscriptions that person has. Off until the three secrets
// are there: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET.
const MS_STORE_IDS = ["9NS8CXVWHH7X", "9P5JH1TM2CPR"]; // Remote monthly, yearly
const MS_TICKET_AUDIENCE = "https://onestore.microsoft.com/b2b/keys/create/purchase";
const MS_API_AUDIENCE = "https://onestore.microsoft.com";
const MS_QUERY_URL = "https://purchase.mp.microsoft.com/v8.0/b2b/recurrences/query";
const msTokens = new Map(); // audience -> { token, expiresAtMs }

export function microsoftReady(env) {
  return Boolean(env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET);
}

async function microsoftToken(env, audience) {
  const kept = msTokens.get(audience);
  if (kept && kept.expiresAtMs > Date.now() + 5 * 60_000) return kept.token;
  const res = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials", client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET, resource: audience,
    }),
  });
  if (!res.ok) throw new Error(`Microsoft token request failed: ${res.status}`);
  const data = await res.json();
  msTokens.set(audience, { token: data.access_token, expiresAtMs: Date.now() + Number(data.expires_in || 3600) * 1000 });
  return data.access_token;
}

// What the app hands to the Microsoft Store to get its Store ID key. It can
// only be used for that, so it is safe to give out.
export async function microsoftTicket(env) {
  return microsoftReady(env) ? microsoftToken(env, MS_TICKET_AUDIENCE) : null;
}

export function runningOnMicrosoft(items, storeIds, now = Date.now()) {
  return (items || []).some((i) => {
    if (!storeIds.includes(String(i.productId || "").toUpperCase())) return false;
    if (!["Active", "InDunning"].includes(i.recurrenceState)) return false;
    const end = Math.max(Date.parse(i.expirationTime) || 0, Date.parse(i.expirationTimeWithGrace) || 0);
    return end > now;
  });
}

// true / false is Microsoft's answer. An error means Microsoft did not answer.
export async function verifyMicrosoftProof(env, proof) {
  if (typeof proof?.key !== "string" || !proof.key || proof.key.length > 16384) return false;
  const res = await fetch(MS_QUERY_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${await microsoftToken(env, MS_API_AUDIENCE)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ b2bKey: proof.key }),
  });
  if (res.status >= 500 || res.status === 429) throw new Error(`Microsoft answered ${res.status}`);
  if (!res.ok) {
    const answer = await res.text();
    // Microsoft names the "B2B key" when the customer's key is the bad one. A 401
    // without it is our own ticket (its secret ran out): not the customer's fault.
    // "The Authorization header is invalid" stands in both answers.
    if ([401, 403].includes(res.status) && !/B2B key/i.test(answer)) throw new Error("Microsoft refused the relay's own ticket");
    console.error("Microsoft verify failed:", res.status, answer.slice(0, 300));
    return false;
  }
  return runningOnMicrosoft((await res.json()).items, MS_STORE_IDS);
}
