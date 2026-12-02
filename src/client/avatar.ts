/** Avatars and the "bot" tag. Only GitHub's own avatar host is ever used as an <img> source. */
import { h } from "./dom.js";

const AVATAR_ORIGIN = "https://avatars.githubusercontent.com";

/** The URL when it is exactly https://avatars.githubusercontent.com/…, else null. Rejects look-alike hosts, userinfo, other schemes. */
export function safeAvatarUrl(u: string | undefined | null): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    if (url.protocol !== "https:" || url.origin !== AVATAR_ORIGIN || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** A small round avatar: the GitHub image (lazy, no referrer) or, when the URL is not acceptable, the login's first letter. */
export function avatar(actor: { login: string; avatarUrl?: string }, size = 20): HTMLElement {
  const src = safeAvatarUrl(actor.avatarUrl);
  if (src) {
    const img = h("img", "avatar");
    img.src = src;
    img.alt = `@${actor.login}`;
    img.width = img.height = size;
    img.setAttribute("loading", "lazy");
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.setAttribute("referrerpolicy", "no-referrer");
    return img;
  }
  const f = h("span", "avatar fallback", (actor.login[0] ?? "?").toUpperCase());
  f.style.width = f.style.height = `${size}px`;
  f.setAttribute("role", "img");
  f.setAttribute("aria-label", `@${actor.login}`);
  return f;
}

/** `[avatar] @login` plus a small "bot" tag for Bot accounts. */
export function actorLabel(actor: { login: string; avatarUrl?: string; type?: "User" | "Bot" }, size = 20): HTMLElement {
  const w = h("span", "actor");
  w.append(avatar(actor, size), h("span", "actor-login", `@${actor.login || "ghost"}`));
  if (actor.type === "Bot") {
    const t = h("span", "bot-tag", "bot");
    t.title = "This account is a bot";
    w.append(t);
  }
  return w;
}
