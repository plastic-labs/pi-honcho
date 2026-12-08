import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ConfigParseError, displayPath } from "../config-file.js";
import { errorMessage } from "../honcho.js";
import type { HonchoRuntime } from "../runtime.js";
import { ConfigModel, buildRows } from "./config/model.js";
import { ConfigOverlay } from "./config/overlay.js";
import type { OverlayResult, ViewState } from "./config/overlay.js";
import { runLogin, runLogout } from "./login.js";

/** Rows kept free for pi's footer while the settings replace the editor. */
const FOOTER_ROWS = 6;

const unreadable = (path: string, error: unknown): string =>
  error instanceof ConfigParseError
    ? `honcho: ${displayPath(path)} is not valid JSON. Fix it, then run /honcho config again.`
    : `honcho: could not read ${displayPath(path)} (${errorMessage(error)})`;

/** `/honcho config`: every change is saved as it is made; the runtime picks them up on close. */
export const openConfig = async (
  ctx: ExtensionCommandContext,
  runtime: HonchoRuntime,
): Promise<void> => {
  const { path } = runtime.store;
  if (ctx.mode !== "tui") {
    ctx.ui.notify(
      `honcho: /honcho config needs the interactive terminal. Settings live in hosts.pi in ${displayPath(path)}.`,
      "warning",
    );
    return;
  }
  let model: ConfigModel;
  try {
    model = new ConfigModel({ path, expired: runtime.phase === "expired" });
  } catch (error) {
    ctx.ui.notify(unreadable(path, error), "error");
    return;
  }

  const rows = buildRows(model);
  const view: ViewState = { selected: 0, scroll: 0, box: 0 };
  const result = await ctx.ui.custom<OverlayResult | undefined>(
    (tui, theme, _keybindings, done) =>
      new ConfigOverlay(model, rows, theme, view, {
        maxLines: () => Math.max(10, tui.terminal.rows - FOOTER_ROWS),
        requestRender: () => tui.requestRender(),
        done,
      }),
  );

  await runtime.refreshSettings();
  if (result?.action === "login") {
    await runLogin(ctx, runtime);
  } else if (result?.action === "logout") {
    await runLogout(ctx, runtime);
  }
};
