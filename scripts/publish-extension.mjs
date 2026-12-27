// Uploads a zip of the extension to the Chrome Web Store and submits it for
// review (Chrome Web Store API v2). Run by the "store" job in release.yml.
//
//   node scripts/publish-extension.mjs store.zip
//   node scripts/publish-extension.mjs --check      only shows the store's status
//
// The store item has to be created by hand once; after that this needs:
//   CWS_SERVICE_ACCOUNT_KEY  secret: a Google service account's JSON key, with
//                            the account added under Account in the dashboard
//   CWS_PUBLISHER_ID         from Publisher > Settings in the dashboard
//   CWS_ITEM_ID              the extension's 32-letter ID
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = "https://chromewebstore.googleapis.com";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const { CWS_SERVICE_ACCOUNT_KEY, CWS_PUBLISHER_ID, CWS_ITEM_ID } = process.env;

const fail = (message) => { console.error(message); process.exit(1); };
if (!process.argv[2]) fail("Usage: publish-extension.mjs <zip> | --check");
if (!CWS_SERVICE_ACCOUNT_KEY || !CWS_PUBLISHER_ID || !CWS_ITEM_ID) {
  fail("CWS_SERVICE_ACCOUNT_KEY, CWS_PUBLISHER_ID and CWS_ITEM_ID must all be set.");
}

async function call(what, url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  if (!response.ok) fail(`${what} failed (${response.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

async function accessToken() {
  const key = JSON.parse(CWS_SERVICE_ACCOUNT_KEY);
  const now = Math.floor(Date.now() / 1000);
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claim = `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iss: key.client_email, scope: "https://www.googleapis.com/auth/chromewebstore", aud: TOKEN_URL, iat: now, exp: now + 600,
  })}`;
  const signature = createSign("RSA-SHA256").update(claim).sign(key.private_key, "base64url");
  const { access_token } = await call("Signing in", TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${claim}.${signature}` }),
  });
  return access_token;
}

const headers = { Authorization: `Bearer ${await accessToken()}` };
const item = `publishers/${CWS_PUBLISHER_ID}/items/${CWS_ITEM_ID}`;

if (process.argv[2] === "--check") {
  const status = await call("Checking the store", `${API}/v2/${item}:fetchStatus`, { headers });
  const show = (r) => r ? `${r.state} (version ${(r.distributionChannels || []).map((c) => c.crxVersion).join(", ") || "unknown"})` : "none";
  console.log(`Connected.\nPublished: ${show(status.publishedItemRevisionStatus)}\nSubmitted: ${show(status.submittedItemRevisionStatus)}`);
  process.exit();
}

const upload = await call("Upload", `${API}/upload/v2/${item}:upload`, { method: "POST", headers, body: readFileSync(process.argv[2]) });
let state = upload.uploadState;
for (let tries = 0; /IN_PROGRESS$/.test(state) && tries < 30; tries++) {
  await new Promise((go) => setTimeout(go, 5000));
  state = (await call("Checking the upload", `${API}/v2/${item}:fetchStatus`, { headers })).lastAsyncUploadState;
}
if (state !== "SUCCEEDED") fail(`Upload ended as ${state}: ${JSON.stringify(upload)}`);

const published = await call("Submitting", `${API}/v2/${item}:publish`, { method: "POST", headers });
for (const w of published.warningInfo?.warnings || []) console.warn(`Warning: ${w.reason}: ${w.description}`);
if (/REJECTED|CANCELLED/.test(published.state)) fail(`The store answered ${published.state}.`);
console.log(`Submitted. State: ${published.state}`);
