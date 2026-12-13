import { FooterComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";

const STATUS_KEY = "codex-persistent";
const PROBE_KEY = `${STATUS_KEY}-footer-probe`;
const MIN_MODEL_PADDING = 2;

function findNativeFooter(tui: TUI): FooterComponent | undefined {
  for (const container of tui.children) {
    if (!(container instanceof Container)) continue;
    for (const child of container.children) {
      if (child instanceof FooterComponent && child.constructor === FooterComponent) return child;
    }
  }
}

export function createPersistentFooter(ctx: ExtensionContext): { set(text: string): void; dispose(): void } {
  const { ui, model } = ctx;
  let text: string | undefined;
  let nativeTui: TUI | undefined;

  if (ctx.mode === "tui" && model?.reasoning) {
    let native: FooterComponent | undefined;
    // Pi clears the footer container before invoking the footer factory.
    ui.setWidget(PROBE_KEY, (tui) => {
      native = findNativeFooter(tui);
      return new Container();
    });
    ui.setWidget(PROBE_KEY, undefined);

    if (native) {
      const footer = native;
      const modelPrefix = `${model.id} • `;
      const providerPrefix = `(${model.provider}) `;
      ui.setFooter((tui) => {
        nativeTui = tui;
        return {
          invalidate: () => footer.invalidate(),
          render(width) {
            const lines = footer.render(width);
            if (text === undefined) return lines;

            // The native footer pads the model on the left and dims the entire
            // right side together. Keep both the stats and the terminal styling.
            const line = lines[1];
            const modelStart = line.indexOf(modelPrefix);
            if (modelStart < 0) return lines;
            const hasProvider = line.slice(0, modelStart).endsWith(providerPrefix);
            const start = hasProvider ? modelStart - providerPrefix.length : modelStart;
            const left = line.slice(0, start).trimEnd();
            const available = width - visibleWidth(left) - MIN_MODEL_PADDING;
            const label = stripTerminalSequences(line.slice(modelStart));
            const route = label.indexOf(" →", modelPrefix.length);
            const suffix = route < 0 ? "" : label.slice(route);
            let replacement = modelPrefix + text + suffix;
            if (visibleWidth(replacement) > available) {
              replacement = truncateToWidth(modelPrefix + "Persistent" + suffix, available, "");
            }
            if (hasProvider && visibleWidth(providerPrefix + replacement) <= available) {
              replacement = providerPrefix + replacement;
            }
            const padding = " ".repeat(available + MIN_MODEL_PADDING - visibleWidth(replacement));
            lines[1] = left + padding + replacement + line.slice(modelStart + label.length);
            return lines;
          },
          dispose() {
            nativeTui = undefined;
            if (text !== undefined) ui.setStatus(STATUS_KEY, text);
          },
        };
      });
    }
  }

  return {
    set(value) {
      text = value;
      if (nativeTui) nativeTui.requestRender();
      else ui.setStatus(STATUS_KEY, text);
    },
    dispose() {
      text = undefined;
      if (nativeTui) ui.setFooter(undefined);
      else ui.setStatus(STATUS_KEY, undefined);
    },
  };
}
