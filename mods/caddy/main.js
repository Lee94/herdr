import { View } from "gpui-kit";
import { CaddyController } from "./panel.js";

export default class CaddyMod extends View {
  init(_props, cx) {
    this.panel = new CaddyController(this, cx);
  }

  render() {
    return this.panel.render();
  }
}
