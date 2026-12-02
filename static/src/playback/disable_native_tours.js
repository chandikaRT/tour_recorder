/** @odoo-module **/

import { registry } from "@web/core/registry";
import { tourState } from "@web_tour/tour_service/tour_state";

/**
 * Suppress Odoo's native onboarding tours so they can't fight the recorder.
 *
 * Both Odoo's built-in onboarding tours and this module's playback drive the
 * SAME singleton `TourPointer`. When a native tour is still pending it keeps
 * calling `pointer.pointTo()` with its own target, so the recorder's pointer
 * jumps around / lands on the wrong element — and because which native tours
 * are still pending differs per user and per screen size, it looks like the
 * pointer "misbehaves on different machines".
 *
 * The manual workaround was the developer menu's "Disable Tours", which marks
 * the active tours **consumed** for the current user (`web_tour.tour.consume`)
 * — per user, every time. This service automates exactly that: on web-client
 * load it consumes every registered native tour the current user has not
 * consumed yet, so the onboarding tours never auto-run and the recorder owns
 * the pointer.
 *
 * Notes:
 *  - Recorded guides use `tour_recorder_*` keys, are added to the registry only
 *    when the user clicks Play, and are started manually — so they are never
 *    auto-active and are explicitly skipped here.
 *  - `web_tour.tour.consume` does NOT deduplicate, so we first read which tours
 *    the user already consumed and only consume the remainder (no row bloat,
 *    and after the first load there is nothing left to write).
 */

const RECORDER_PREFIX = "tour_recorder_";

export const disableNativeToursService = {
    dependencies: ["orm", "user"],
    start(env, { orm, user }) {
        const nativeNames = () => {
            try {
                return registry
                    .category("web_tour.tours")
                    .getEntries()
                    .map(([name]) => name)
                    .filter((name) => !String(name).startsWith(RECORDER_PREFIX));
            } catch {
                return [];
            }
        };

        // Clear any native tour already active this session so it can't resume.
        const clearActiveNative = () => {
            try {
                for (const name of tourState.getActiveTourNames?.() || []) {
                    if (!String(name).startsWith(RECORDER_PREFIX)) {
                        tourState.clear(name);
                    }
                }
            } catch {
                // ignore
            }
        };

        (async () => {
            const names = nativeNames();
            if (!names.length) {
                return;
            }
            clearActiveNative();
            try {
                // Only consume what this user hasn't consumed yet (consume()
                // appends a row each call — guard against duplicates).
                const consumed = await orm.searchRead(
                    "web_tour.tour",
                    [
                        ["user_id", "=", user.userId],
                        ["name", "in", names],
                    ],
                    ["name"]
                );
                const done = new Set(consumed.map((r) => r.name));
                const todo = names.filter((name) => !done.has(name));
                if (todo.length) {
                    await orm.call("web_tour.tour", "consume", [todo]);
                }
            } catch {
                // Best-effort: never block the web client over onboarding tours.
            }
        })();
    },
};

registry
    .category("services")
    .add("tour_recorder.disable_native_tours", disableNativeToursService);
