import { View } from "gpui-kit";
import { PortForwardController } from "./panel.js";

export default class PortForward extends View {
  init(_props, cx) {
    this.panel = new PortForwardController(this, cx);
  }

  render() {
    return this.panel.render();
  }
}
