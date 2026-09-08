import type { Widget } from "../../shared/types";

export function App({ widget }: { widget: Widget }) {
  return <div dangerouslySetInnerHTML={{ __html: widget.html }} />;
}
