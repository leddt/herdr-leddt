// The sidebar's footer: the shipped sheet-side's (the machine of the shown space, which opens
// sheet-side's machines menu, and Settings), with a keyboard shortcuts button left of Settings.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, window, updates, layout, keys, spaces, openOverlay } from "herdr";

// Herdr's own way of writing a key ("Ctrl ⇧ /", "⌘⇧/" on macOS), as in the shipped menus.
function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, as sheet-side's.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const icon = (name, size) => svg(name.includes("/") ? name : `mods/workspace-chrome/${name}.svg`).size(size).flex_none();

export default class Chrome extends View {
  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  render() {
    const t = theme();
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "sheet-side", kind: "popup", width: 220, height: 320, props: { menu: "machines" } });
    // As sheet-side since 0.1.21: also an update not downloaded yet (Notify only, Off), or downloading by hand.
    const { app, mode } = updates();
    const settings = this.button(t, "settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow()) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "machines", machine ? "server" : "monitor", label, openMachines).w(22))
      .child(settings.w(22));

    const help = formatShortcut(keys().find(b => b.section === "global" && b.action === "app.help")?.keys, window()?.platform === "macos");
    // No hairline above: leddt-usage, just above, draws the one that ends the lists.
    return h_flex().size_full().px(8).gap(2).items_center()
      .child(h_flex().id("machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(div().flex_1())
      // Keyboard shortcuts, left of Settings. Not on the rail: no room there (the key still works).
      .child(this.button(t, "keys", "mods/leddt-chrome/keyboard.svg", help ? `Keyboard shortcuts (${help})` : "Keyboard shortcuts", () => run("app.help")))
      .child(settings);
  }
}
