import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, home, readTextFile, layout, exec, checking } from "herdr";

const URL = "https://api.anthropic.com/api/oauth/usage";
const POLL_MS = 5 * 60000;
const CLICK_MS = 30000;
const MAX_BACKOFF_MS = 60 * 60000;
const RENEW_MS = 15 * 60000;

async function credentials() {
  const raw = await readTextFile(`${home()}/.claude/.credentials.json`);
  return (raw && JSON.parse(raw)?.claudeAiOauth) || null;
}

// Herdr may not have ~/.local/bin (the native installer's) in its PATH.
async function claude(args) {
  const opts = { cwd: home(), timeout: 90000 };
  try { return await exec("claude", args, opts); } catch { return exec(`${home()}/.local/bin/claude`, args, opts); }
}

// The access token lasts a few hours and only Claude Code renews it (as it starts or calls the API). First
// `claude auth status`, which costs nothing; if the token didn't change, a one-word `claude -p`
// on Haiku without tools, MCP, settings or saved session (a second or two, a few tokens).
async function renew(old) {
  await claude(["auth", "status"]).catch(() => {});
  if ((await credentials())?.accessToken !== old) return true;
  await claude(["-p", "ok", "--model", "haiku", "--tools", "", "--strict-mcp-config",
    "--setting-sources", "", "--no-session-persistence"]).catch(() => {});
  return (await credentials())?.accessToken !== old;
}

function untilText(iso) {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (!(ms > 0)) return "now";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// The empty part of a meter: `dim` at 40%, so it shows on `chrome` in light and dark themes alike
// (`raised` is too close to `chrome` in some themes).
function track(t) {
  return /^#[0-9a-f]{6}$/i.test(t.dim) ? `${t.dim}66` : t.border;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, as in leddt-chrome.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Two lines at the bottom of the sidebar, above its footer; on the rail, only the percentages.
export default class ClaudeUsage extends View {
  init(_props, cx) {
    this.data = null;
    this.error = null;
    this.busy = false;
    this.lastAt = 0;        // when the last request was sent
    this.nextAt = 0;        // when the next scheduled poll is due
    this.blockedUntil = 0;  // after a 429: no request before this, not even on click
    this.backoff = 0;
    this.renewedAt = 0;     // the last try at renewing an expired token: at most every RENEW_MS
    this.refresh(cx);
    cx.timer.every(30000, (cx) => this.refresh(cx));
  }

  // The endpoint is rate-limited and Claude Code uses it with the same token, so: one request at
  // a time, a poll every POLL_MS, clicks at most every CLICK_MS, and after a 429 nothing until
  // Retry-After (or a doubling backoff) has passed. A 429 keeps the last values on screen.
  refresh(cx, manual = false) {
    const now = Date.now();
    if (this.busy || now < this.blockedUntil) return;
    if (manual ? now - this.lastAt < CLICK_MS : now < this.nextAt) return;
    this.busy = true;
    this.lastAt = now;
    this.nextAt = now + POLL_MS;
    cx.spawn(async (cx) => {
      try {
        const creds = await credentials();
        if (!creds?.accessToken) throw new Error("not signed in");
        const get = (token) => fetch(URL, {
          headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
        });
        let r = await get(creds.accessToken);
        // Past the sign-in's own end (refreshTokenExpiresAt) nothing renews it but a new login.
        const loginOver = creds.refreshTokenExpiresAt && Date.now() > creds.refreshTokenExpiresAt;
        if (r.status === 401 && loginOver) throw new Error("signed out: run claude auth login");
        if (r.status === 401 && !checking() && Date.now() - this.renewedAt > RENEW_MS) {
          this.renewedAt = Date.now();
          this.error = "token expired, renewing…";
          cx.notify();
          if (await renew(creds.accessToken)) r = await get((await credentials()).accessToken);
        }
        if (r.status === 429) {
          const after = Number(r.headers?.get?.("retry-after")) * 1000;
          this.backoff = Math.min(this.backoff ? this.backoff * 2 : POLL_MS, MAX_BACKOFF_MS);
          this.blockedUntil = Date.now() + Math.max(after > 0 ? after : 0, this.backoff);
          this.error = this.data ? null : "rate limited, will retry";
        } else {
          if (r.status === 401) throw new Error("token expired: run claude");
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          this.data = await r.json();
          this.error = null;
          this.backoff = 0;
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  meter(id, label, entry) {
    const t = theme();
    const pct = Math.max(0, Math.min(100, entry?.utilization ?? 0));
    const color = pct >= 90 ? t.blocked : pct >= 70 ? t.done : t.accent;
    if (narrow()) return div().id(id).text_size(10.5).text_color(entry && pct >= 70 ? color : t.dim)
      .tooltip(entry ? `${label}: ${Math.round(pct)}%, resets in ${untilText(entry.resets_at)}` : label)
      .child(entry ? `${Math.round(pct)}%` : "—");
    return h_flex().id(id).w_full().gap(8).items_center().whitespace_nowrap()
      .child(div().w(34).flex_none().text_color(t.muted).child(label))
      .child(div().flex_1().min_w(0).h(4).rounded(2).bg(track(t))
        .child(div().h_full().rounded(2).bg(color).w(`${pct}%`).transition("width", 400)))
      .child(div().flex_none().text_color(t.dim).child(
        entry ? `${Math.round(pct)}% · ${untilText(entry.resets_at)}` : "—"));
  }

  render() {
    const t = theme();
    const rail = narrow();
    return v_flex().id("root").size_full().bg(t.chrome).border_t(1).border_color(t.border)
      .px(rail ? 0 : 16).gap(4).justify_center().when(rail, el => el.items_center())
      .overflow_hidden().text_size(11.5).cursor_pointer()
      .tooltip("Claude usage (click to refresh)")
      .on_click((_e, cx) => this.refresh(cx, true))
      .when(!!this.error, (el) => el.child(div().text_color(t.blocked).truncate().child(rail ? "!" : this.error)))
      .when(!this.error, (el) => el
        .child(this.meter("five", "5h", this.data?.five_hour))
        .child(this.meter("week", "Week", this.data?.seven_day)));
  }
}
