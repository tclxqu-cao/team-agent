import "../workspace-ui/styles/controls.css";
import { installInteractions } from "./interactions";

if (typeof document !== "undefined") {
  const dispose = installInteractions(document);
  (import.meta as ImportMeta & { hot?: { dispose(callback: () => void): void } }).hot?.dispose(dispose);
}
