/**
 * Whether a website's address is made to be mistaken for one the owner knows.
 * It is compared with the connectors' sites and the sites with a saved login,
 * on the phone: nothing is looked up or sent. A match is a reason to stop and
 * look, not proof, so the owner can go on.
 */
export interface SiteDoubt {
  /** The host on screen, as the browser has it. */
  host: string;
  /** The site it can be mistaken for, when there is one. */
  like?: string;
  reason: "name" | "letters" | "number";
}

interface Known { name: string; host: string; owns: (host: string) => boolean }

const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
/** Hosts that anyone can have a name under, so a shared ending says nothing. */
const shared = ["github.io", "githubusercontent.com", "gitlab.io", "vercel.app", "netlify.app", "onrender.com", "pages.dev", "workers.dev", "web.app", "firebaseapp.com", "herokuapp.com", "fly.dev", "trycloudflare.com", "azurewebsites.net", "blogspot.com", "sites.google.com", "docs.google.com", "forms.gle", "script.google.com", "googleusercontent.com", "r2.dev", "surge.sh", "glitch.me", "repl.co", "replit.app", "supabase.co"];
const secondLevel = new Set(["co", "com", "org", "net", "gov", "ac", "edu", "or", "ne", "gob", "ltd", "plc", "me"]);

/** The part of a host that one owner registered, near enough without a full list. */
function registered(host: string): string {
  const tenant = shared.find(item => host !== item && host.endsWith(`.${item}`));
  const labels = host.split(".");
  if (tenant) return labels.slice(-(tenant.split(".").length + 1)).join(".");
  const size = labels.length > 2 && labels[labels.length - 1].length === 2 && secondLevel.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-size).join(".");
}

const onShared = (host: string) => shared.some(item => within(host, item));
const connectors: Known[] = [
  { name: "google", host: "google.com", owns: host => !onShared(host) && (/(?:^|\.)google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/.test(host) || ["googleapis.com", "withgoogle.com", "google.dev", "chromium.org"].some(item => within(host, item))) },
  { name: "github", host: "github.com", owns: host => ["github.com", "githubstatus.com", "github.blog", "github.dev", "githubcopilot.com"].some(item => within(host, item)) },
  { name: "apple", host: "apple.com", owns: host => ["apple.com", "icloud.com"].some(item => within(host, item)) },
];

/** Letters and digits that are drawn alike, written one way. */
const skeleton = (text: string) => text.replace(/rn/g, "m").replace(/vv/g, "w").replace(/[0134578i|!]/g, letter => ({ "0": "o", "1": "l", i: "l", "|": "l", "!": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" })[letter] ?? letter);

/** One letter added, dropped, changed, or swapped with its neighbour. */
function oneAway(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [left, right] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  return (left.length <= 1 && right.length <= 1) || (left.length === 2 && right.length === 2 && left[0] === right[1] && left[1] === right[0]);
}

const signInWords = "login|logon|signin|signon|sign|secure|security|account|accounts|auth|oauth|sso|verify|verification|support|help|id|web|online|app|my|www|portal|connect|session|password|update|recovery";
const affixed = (name: string) => new RegExp(`^(?:(?:${signInWords})${name}|${name}(?:${signInWords}))$`);

function likeKnown(host: string, known: Known): boolean {
  // The whole known name at the front of another one: github.com.example.net.
  if (host.startsWith(`${known.host}.`) || host.includes(`.${known.host}.`)) return true;
  const { name } = known;
  if (name.length < 4) return false;
  const tokens = host.split(".").slice(0, -1).flatMap(label => [label, label.replace(/-/g, ""), ...label.split("-")]).filter(Boolean);
  const plain = skeleton(name);
  return tokens.some(token => {
    const drawn = skeleton(token);
    return drawn === plain || affixed(plain).test(drawn) || affixed(name).test(token)
      || (name.length >= 6 && (token.includes(name) || oneAway(token, name) || oneAway(drawn, plain)));
  });
}

/** What is doubtful about a site, given the sites the owner has logins for. */
export function siteDoubt(origin: string, saved: readonly string[]): SiteDoubt | null {
  let host: string;
  try { host = new URL(origin).hostname.toLowerCase().replace(/\.$/, ""); } catch { return null; }
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")) return null;
  const sites: Known[] = saved.flatMap(item => {
    try {
      const own = new URL(item).hostname.toLowerCase();
      if (/^[\d.]+$|^\[/.test(own) || own === "localhost") return [];
      const base = registered(own);
      return [{ name: base.split(".")[0], host: own, owns: (other: string) => registered(other) === base && (!onShared(other) || onShared(own)) }];
    } catch { return []; }
  });
  // A site the owner already has a login for is one they chose.
  if (sites.some(item => item.host === host)) return null;
  const all = [...connectors, ...sites];
  if (all.some(item => item.owns(host))) return null;
  const like = all.find(item => likeKnown(host, item));
  if (like) return { host, like: like.host, reason: "name" };
  if (host.split(".").some(label => label.startsWith("xn--"))) return { host, reason: "letters" };
  if (/^\d+(?:\.\d+){3}$|^\[/.test(host)) return { host, reason: "number" };
  return null;
}

export function doubtText(doubt: SiteDoubt): { title: string; text: string } {
  if (doubt.like) return { title: `This is not ${doubt.like}`, text: `The website is ${doubt.host}. Its name is close to ${doubt.like}, and fake sign-in pages are given names like that.` };
  if (doubt.reason === "letters") return { title: "Unusual letters in this address", text: `The website is ${doubt.host}. Some of its letters are from another alphabet and can be drawn like ordinary ones, so its name may not be what it looks like.` };
  return { title: "This address has no name", text: `The website is ${doubt.host}, a number instead of a name. Sign-in pages of real services have a name.` };
}
