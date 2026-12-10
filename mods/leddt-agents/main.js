// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, layoutOptions, hc, notify } from "herdr";
import { toggleSidebar } from "./sidebar.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Agent address -> helpers folded (true) or shown (false), as the person last chose (as the shipped
// sheet-side). Read fresh each time: several copies of this mod share the store.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = (choices) => localStorage.setItem("helpers.folded", JSON.stringify(choices));

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// Done: replaces the Claude pane with a fresh Claude in the same place and folder (~30 ms;
// Claude itself takes a second or two to start). A new pane is split off this one, then
// this one closes and ends its Claude: the session stays on disk, resumable with /resume.
// Not /clear: hc holds typed keys for ~3 s of quiet after a person types, which still
// delayed the click by about 3 s, and Herdr has no other way to type into a terminal.
function freshClaude(pane) {
  if (!pane) return; // without a pane (a sub-agent), a split would land on the focused pane
  run("pane.split", { pane, direction: "right", argv: ["claude"] });
  run("pane.close", { pane });
}

// Alt+click marks an idle agent unread: its row shows as done until someone looks at it (its
// pane gets the focus, or loses it and gets it back when it was focused when marked), or it starts
// working again. Herdr has no command for this, so only this list shows it. Shared value
// { [address]: { focused } }, `focused` being whether its pane had the focus when it was marked.
const UNREAD = "leddt-agents.unread";
function toggleUnread(a) {
  const unread = { ...(shared(UNREAD) ?? {}) };
  if (unread[a.address]) delete unread[a.address];
  else if (a.status === "idle") unread[a.address] = { focused: a.focused };
  else return;
  setShared(UNREAD, unread);
}
// Drops the marks that were read; returns the marks left.
function readUnread(list) {
  const unread = shared(UNREAD) ?? {};
  const byAddress = new Map(list.map((a) => [a.address, a]));
  const live = new Set(terminals().filter((t) => t.state === "live").map((t) => t.address));
  const next = {};
  let dirty = false;
  for (const [address, mark] of Object.entries(unread)) {
    const a = byAddress.get(address);
    // An agent missing from the list for now (another machine away) keeps its mark while its terminal lives.
    if (!a ? !live.has(address) : a.status === "working" || a.status === "blocked" || (a.focused && !mark.focused)) { dirty = true; continue; }
    if (a && mark.focused && !a.focused) { next[address] = { focused: false }; dirty = true; continue; }
    next[address] = mark;
  }
  if (dirty) setShared(UNREAD, next);
  return next;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Keep the whole leading emoji (as leddt-spaces and the shipped sheet-side).
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

// The layout's Space marks option set to Color: the agent's icon, with its space's mark on the
// corner as leddt-spaces draws it in that mode (a dot of the space's theme color, or the name's
// leading emoji), cut out of the icon by the sidebar's color.
function colorBadge(a, t) {
  const pic = icon(a.program, 18, t.foreground) ?? div().size(18);
  const color = (shared("space.colors") ?? {})[a.space] ?? "ansi6";
  const emoji = EMOJI.exec(spaces().find((s) => s.id === a.space)?.name ?? "")?.[0];
  const mark = emoji ? div().text_size(9).line_height("10px").child(emoji)
    : div().size(7).rounded(2).bg(color.startsWith("#") ? color : t[color] ?? t.ansi6);
  return div().relative().w(24).h(23).flex_none().child(pic)
    .child(div().absolute().right(0).bottom(0).p(2).rounded(4).bg(t.chrome).child(mark));
}

// The agent's space avatar (published by leddt-spaces) with the agent's icon on its
// corner, cut out of the avatar by the sidebar's color; without one, the agent's icon alone.
// With the Space marks option set to Color, colorBadge instead.
function badge(a, t) {
  if (layoutOptions().space_marks === "color") return colorBadge(a, t);
  const av = (shared("leddt-spaces.avatars") ?? {})[a.space];
  if (!av) return icon(a.program, 16, t.foreground);
  const space = av.icon
    ? image(av.icon).size(18).flex_none().rounded(4)
    : h_flex().size(18).flex_none().rounded(5).bg(av.fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child(av.letter);
  const pic = icon(a.program, 12, t.foreground);
  return div().relative().w(24).h(23).flex_none().child(space)
    .when(Boolean(pic), (el) => el.child(div().absolute().right(0).bottom(0).p(1).rounded(4).bg(t.chrome).child(pic)));
}

// Claude Code agents can be renamed: double-click sends `/rename <name>` to the session.
const isClaude = (a) => a.program?.key === "claude" || a.app === "claude-code";

function openRename(a, current) {
  openOverlay({ mod: "leddt-agents", kind: "dialog", width: 380, height: 210, props: { rename: { address: a.address, tab: a.tab, value: current } } });
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.rename) return this.initRename(cx);
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
    // A fold outlives its agent only as long as the agent's age record does.
    const choices = helperChoices();
    const stale = Object.keys(choices).filter((k) => !listed.has(k) && !(k in this.changed));
    if (stale.length) { for (const k of stale) delete choices[k]; saveHelperChoices(choices); }
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Whether an agent's helpers are folded: the person's choice for it, else the layout's Helpers
  // option. A helper that needs you always shows.
  helpersFolded(a, subs) {
    if (subs.some((s) => kidStatus(s.t, this.listed) === "blocked")) return false;
    return helperChoices()[a.address] ?? layoutOptions().helpers === "folded";
  }

  toggleHelpers(a, subs) {
    saveHelperChoices({ ...helperChoices(), [a.address]: !this.helpersFolded(a, subs) });
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  initRename(cx) {
    const r = props().rename;
    this.text = r.value ?? "";
    this.input = InputState.new({ value: this.text });
    if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.submitRename(cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  submitRename(cx) {
    const { rename: r, overlay } = props();
    const name = this.text.replace(/\s+/g, " ").trim();
    closeOverlay(overlay);
    if (!name) return;
    // Claude puts the session name in the terminal title, so the row follows by itself.
    cx.spawn(async () => {
      const res = await hc(["send", r.address, `/rename ${name}`]);
      if (res.code !== 0) notify({ title: "Couldn't rename the session", body: (res.stderr || res.stdout).trim(), level: "error" });
    });
  }

  renameDialog(t) {
    const p = props();
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("rename").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(p.overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("Rename Claude session"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(div().pt(6).text_size(11.5).text_color(t.dim).child(`Sends /rename to ${p.rename.address}.`))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("rn-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("rn-save", "Rename", true, (_e, cx) => this.submitRename(cx))));
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.rename) return this.renameDialog(t);
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    const raw = agents();
    const unread = readUnread(raw);
    let list = raw.map((a) => (unread[a.address] && a.status === "idle" ? { ...a, status: "done", unread: true } : a));
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(raw, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.helpersFolded(a, subs)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.helpersFolded(a, subs);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleHelpers(a, subs);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 tab": only a tab someone named, else nothing.
    const tabNames = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab.named ? tab.name : ""]));

    const row = (a, i, subs = []) => {
      const pic = badge(a, t);
      const more = tabNames.get(a.tab) || null;
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((e) => (e.modifiers.alt ? toggleUnread(a) : run("pane.focus", { pane: a.pane })))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Done: archive this Claude session (resumable with /resume) and start a fresh one in place.
      const done = div()
        .id(`done-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Done: archive this session, start a fresh one")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          freshClaude(a.pane);
        })
        .child(svg("mods/workspace-chrome/check.svg").size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || "" : more ?? "";
      const agentName = clean(a.title) || a.program?.name || a.address;
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(42)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .tooltip(`${isClaude(a) ? "Double-click to rename · " : ""}Alt+click to mark ${a.unread ? "read" : "unread"}`)
        .on_click((e) => {
          if (e.modifiers.alt) toggleUnread(a);
          else if (e.click_count === 2 && isClaude(a)) openRename(a, clean(a.title));
          else run("pane.focus", { pane: a.pane });
        })
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.toggleHelpers(a, subs);
            cx.notify();
          })).child(pic)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          // First line: where it is, then the row's tools on the right.
          .child(h_flex().min_w(0).gap(9).items_center()
            .child(h_flex().flex_1().min_w(0).gap(5).items_center()
              .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
              .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
            .when(subs.length > 0, el => el.child(fold(a, subs)))
            .when(this.hovered === a.address, el => el.child(pin))
            .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
            // Hovered, a Claude row's status gives its place to the Done check, unless it's busy.
            .child(this.hovered === a.address && isClaude(a) && a.status !== "working" ? done : this.status(t, a, byPriority && !isPinned)))
          // Second line: the agent's own name (Claude's session name), always; its machine on the right.
          .child(h_flex().min_w(0).gap(9).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(agentName))
            .when(Boolean(machine), el => el.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            // "Agents 12": there's no status row to count them. Grouped by space, no "Needs you"
            // section says how many need you, so the heading does (as the shipped sheet-side).
            .child(h_flex().gap(6).items_center().text_size(11.5).font_medium().text_color(t.dim).child("Agents")
              .when(raw.length > 0, (el) => el.child(div().opacity(0.8).child(String(raw.length))))
              .when(!byPriority && raw.some((a) => a.status === "blocked"), (el) => {
                const needs = raw.filter((a) => a.status === "blocked").length;
                return el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`));
              }))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "leddt-agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
