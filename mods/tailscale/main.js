import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { hc, theme, props, closeOverlay } from "herdr";
import { TailscaleController } from "./panel.js";
import { ensureSettingsPatched, openSettingsSync } from "./settings-sync.js";

export default class TailscaleMod extends View {
  init(_props, cx) {
    if (props()?.sync) {
      this.sync = true;
      cx.spawn(async (cx) => {
        await ensureSettingsPatched(cx);
      });
      return;
    }
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.machineList = [];
    this.ts = new TailscaleController(this, cx);
    cx.spawn(async (cx) => {
      await Promise.all([this.ts.refresh(), this.loadMachines(), ensureSettingsPatched(cx)]);
      try {
        openSettingsSync();
      } catch {
        /* check runs without a window */
      }
      cx.notify();
    });
  }

  async loadMachines() {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      this.machineList =
        r?.code === 0
          ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary)
          : [];
    } catch {
      this.machineList = [];
    }
  }

  heading(t, text) {
    return div()
      .pt(6)
      .pb(8)
      .text_size(12)
      .font_semibold()
      .text_color(t.dim)
      .child(text.toUpperCase());
  }

  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .gap(16)
      .py(12)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) =>
            el.child(div().text_size(12.5).line_height("18px").text_color(t.dim).child(about)),
          ),
      )
      .child(div().flex_none().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  render(cx) {
    if (this.sync) {
      return div()
        .id("tailscale-settings-sync")
        .w(0)
        .h(0)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    }
    const t = theme();
    return v_flex()
      .id("tailscale-mod")
      .track_focus(this.handle)
      .w_full()
      .h(620)
      .min_h(0)
      .bg(t.popover)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (props()?.overlay) closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      })
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .w_full()
          .child(
            div()
              .id("ts-mod-scroll")
              .size_full()
              .overflow_y_scroll()
              .child(div().px(28).py(22).child(this.ts.render(t, cx))),
          )
          .child(Scrollbar.vertical("ts-mod-scroll").mode("always").absolute().inset_0()),
      );
  }
}
