// middleware.js — server-side lock for the whole site (runs on Vercel before any file is sent)
//
// The password lives ONLY in a Vercel environment variable called SITE_PASSWORD.
// It is never in the code, so nobody can find it by reading the website.
//
// How it works:
//   • Every request (page, scripts, every photo) must carry a signed pass, or it is refused.
//   • The password form is asked for on every open and every refresh of the page.
//   • Wrong guesses are slowed down to make guessing impractical.
//   • If SITE_PASSWORD is missing, the site stays locked rather than opening up.

import { next } from "@vercel/functions";

export const config = { runtime: "nodejs" };

const AUTH_COOKIE = "bb_auth";    // lets the page's scripts and photos load (12 hours)
const ENTRY_COOKIE = "bb_entry";  // one-time pass to open the page once (60 seconds)
const AUTH_TTL = 12 * 60 * 60;
const ENTRY_TTL = 60;
const LOGIN_PATH = "/__login";

const enc = new TextEncoder();
const toHex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode("bb-v1:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

function sameString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function makeToken(secret, kind, ttl) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  return `${exp}.${await hmac(secret, `${kind}:${exp}`)}`;
}

async function validToken(secret, kind, token) {
  if (!token) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  return sameString(sig, await hmac(secret, `${kind}:${exp}`));
}

const cookie = (name, value, maxAge) =>
  `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

const PRIVATE = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

function loginPage(error) {
  const html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow"><title>for you ✦</title>
<style>
  html,body{margin:0;height:100%;background:#0A0E27;color:#EAE6F0;font-family:-apple-system,BlinkMacSystemFont,"Inter",sans-serif}
  form{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 24px;box-sizing:border-box}
  p{margin:0 0 16px;font-size:1rem}
  input{padding:10px 14px;font-size:1rem;border-radius:6px;border:1px solid ${error ? "#e06b6b" : "#555"};background:#11152e;color:#EAE6F0;outline:none;width:240px;text-align:center}
  button{margin-top:14px;padding:10px 24px;font-size:1rem;border-radius:6px;border:none;background:#E8C39E;color:#0A0E27;cursor:pointer}
  .err{color:#e06b6b;margin-top:12px;font-size:.85rem}
</style></head>
<body><form method="POST" action="${LOGIN_PATH}">
  <p>Enter password</p>
  <input type="password" name="password" autofocus autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" required>
  <button type="submit">Enter</button>
  ${error ? '<div class="err">Incorrect password</div>' : ""}
</form></body></html>`;
  return new Response(html, { status: error ? 401 : 200, headers: { "Content-Type": "text/html; charset=utf-8", ...PRIVATE } });
}

export default async function middleware(request) {
  const url = new URL(request.url);
  const secret = process.env.SITE_PASSWORD;

  if (!secret) {
    return new Response("This site is locked. SITE_PASSWORD is not set.", { status: 503, headers: { "Content-Type": "text/plain", ...PRIVATE } });
  }

  // ── password submitted ──
  if (url.pathname === LOGIN_PATH) {
    if (request.method !== "POST") return Response.redirect(new URL("/", url), 303);
    let typed = "";
    try { typed = String((await request.formData()).get("password") || ""); } catch (e) { typed = ""; }
    const ok = sameString(await hmac(secret, "pw:" + typed.trim().toLowerCase()), await hmac(secret, "pw:" + secret.trim().toLowerCase()));
    if (!ok) {
      await new Promise((r) => setTimeout(r, 1200)); // slow every wrong guess down
      return Response.redirect(new URL("/?wrong=1", url), 303);
    }
    const headers = new Headers({ Location: "/", ...PRIVATE });
    headers.append("Set-Cookie", cookie(AUTH_COOKIE, await makeToken(secret, "auth", AUTH_TTL), AUTH_TTL));
    headers.append("Set-Cookie", cookie(ENTRY_COOKIE, await makeToken(secret, "entry", ENTRY_TTL), ENTRY_TTL));
    return new Response(null, { status: 303, headers });
  }

  const dest = request.headers.get("sec-fetch-dest");
  const accept = request.headers.get("accept") || "";
  const isPage = dest === "document" || (!dest && accept.includes("text/html"));

  // ── opening or refreshing the page: needs the one-time pass, which is then used up ──
  if (isPage) {
    const authOk = await validToken(secret, "auth", readCookie(request, AUTH_COOKIE));
    const entryOk = await validToken(secret, "entry", readCookie(request, ENTRY_COOKIE));
    if (!authOk || !entryOk) return loginPage(url.searchParams.get("wrong") === "1");
    return next({ headers: { "Set-Cookie": cookie(ENTRY_COOKIE, "", 0), ...PRIVATE } });
  }

  // ── scripts, styles, photos: need a valid signed pass ──
  if (!(await validToken(secret, "auth", readCookie(request, AUTH_COOKIE)))) {
    return new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain", ...PRIVATE } });
  }
  return next({ headers: { "X-Robots-Tag": "noindex, nofollow" } });
}
