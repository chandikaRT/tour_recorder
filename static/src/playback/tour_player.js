/** @odoo-module **/

import { registry } from "@web/core/registry";
import { tourState } from "@web_tour/tour_service/tour_state";
import { TourPointer } from "@web_tour/tour_pointer/tour_pointer";
import { isValid, validationMessage } from "../validation";

/**
 * Plays a recorded tour through Odoo's native (manual mode) tour engine and
 * mirrors the user's progress into `tour.recorder.progress` records.
 *
 * NOTE (Odoo 17 specifics):
 *  - Steps are registered dynamically in the "web_tour.tours" registry.
 *  - `isCheck` does not exist in 17; a "check only" step is emulated with an
 *    empty run function so the engine only asserts the element is visible.
 *  - There is no completion callback, so progress is derived by polling
 *    `tourState` (currentIndex / getActiveTourNames).
 *  - Data-type validation: a validated step advances only on a custom
 *    `consumeEvent` ("tr_validated"). The engine will not advance until that
 *    event fires on the trigger, and we only dispatch it once the field's value
 *    is valid -> the tour is physically blocked on wrong input.
 */

const CONSUME_EVENT = "tr_validated";

const POPUP_TRIGGER_RE =
    /o_datetime_picker|o_popover|o-autocomplete|ui-autocomplete|dropdown-menu|o_notification/;

export const tourPlayerService = {
    dependencies: ["orm", "tour_service", "notification", "overlay"],
    start(env, { orm, tour_service, notification, overlay }) {
        // Recorded selectors can be pinned to a dialog's position among its
        // siblings (`div.o_dialog:nth-of-type(2) > div.modal.d-block > ...`). With
        // 3+ stacked wizards that index points at the wrong dialog, so the target
        // is never found and the highlight never shows. The player already
        // searches inside the frontmost dialog, so drop the positional prefix.
        function normalizeDialogTrigger(trigger) {
            if (!trigger) return trigger;
            return trigger.replace(
                /^(?:div)?\.o_dialog(?::nth-(?:of-type|child)\(\d+\))?\s*>\s*(?:div)?\.modal(?:\.[\w-]+)*\s*>\s*/,
                ""
            );
        }

        function buildSteps(steps, { challenge = false } = {}) {
            return steps.map((s) => {
                // Combine the short tooltip with the optional description as plain
                // text: the TourPointer escapes its content, so HTML would show up
                // as literal markup. A newline separates them (see scss pre-line).
                // Challenge mode hides both.
                const tooltip = challenge ? "" : (
                    s.content && s.description
                        ? `${s.content}\n${s.description}`
                        : (s.content || "")
                );
                const step = {
                    trigger: normalizeDialogTrigger(s.trigger),
                    content: tooltip,
                    position: s.position || "bottom",
                };
                // With a modal open the engine only searches inside it, so popups
                // rendered outside the modal (date picker, dropdowns) are never found.
                if (POPUP_TRIGGER_RE.test(s.trigger || "")) {
                    step.in_modal = false;
                }
                if (s.is_check) {
                    // Emulate isCheck on Odoo 17: assert visibility, no interaction.
                    step.run = () => {};
                } else if (typeof s.run === "string" && /^press\s+enter$/i.test(s.run.trim())) {
                    // Finish only when the learner presses Enter in the field. The
                    // default consume event for an input is "input", which fires on
                    // every typed character instead.
                    step.run = () => {};
                    step.consumeEvent = CONSUME_EVENT;
                    step.tr_enter = true;
                } else if (typeof s.run === "string" && s.run.trim() === "apply-picker") {
                    // Date/time picker: the learner picks the day and the time inside
                    // the popup, and the step finishes when Apply is clicked (see the
                    // validator). A click on the day alone must not finish it.
                    step.run = () => {};
                    step.consumeEvent = CONSUME_EVENT;
                    step.tr_apply = true;
                } else if (typeof s.run === "string" && s.run.trim() === "edit-any") {
                    // Input that may already hold a value, so "change" might never
                    // fire. Finish when the learner leaves the field (Tab or a click).
                    step.run = () => {};
                    step.consumeEvent = "blur";
                } else if (typeof s.run === "string" && s.run.trim() === "select-any") {
                    // Dropdown where any choice is fine, including the one already
                    // selected (which fires no "change"). Finish when the field
                    // loses focus, e.g. after the learner presses Tab.
                    step.run = () => {};
                    step.consumeEvent = "blur";
                } else if (typeof s.run === "string" && s.run.trim() === "drag") {
                    // Drag-to-column: the trigger is the DESTINATION column (drop
                    // zone). The step finishes when a card lands in it (detected by
                    // the validator's drag watcher, which dispatches CONSUME_EVENT on
                    // the column). The pointer-blocker is disabled for this step so
                    // the learner can freely pick up a card from another column.
                    step.run = () => {};
                    step.consumeEvent = CONSUME_EVENT;
                    step.tr_drag = true;
                } else if (s.run) {
                    step.run = s.run;
                    // When the intended action is a click, tell the engine to
                    // advance on the 'click' event. Without this, input elements
                    // (e.g. Many2one / dropdown triggers like the Department field)
                    // use their default consumeEvent of 'input', which never fires
                    // on a click and leaves the tour stuck on that step.
                    if (s.run === "click") {
                        step.consumeEvent = "click";
                    } else if (s.run === "dblclick") {
                        step.consumeEvent = "dblclick";
                    } else if (s.run === "select" || s.run.startsWith("select:")) {
                        // Native <select> field: the user must pick an option from
                        // the OS dropdown. Advance only on the "change" event so the
                        // tour waits for an actual selection, not just for the user
                        // clicking the select to open the OS picker.
                        // "select:value" steps additionally enforce the specific value
                        // via the spotlight's change interceptor — the tour engine
                        // still only cares about consumeEvent:"change".
                        // In manual mode the engine does not auto-interact, so a
                        // no-op run keeps the type check happy.
                        step.consumeEvent = "change";
                        step.run = () => {};
                    } else if (s.run === "edit") {
                        const trig = s.trigger || "";
                        const isDropdown = /o_field_(many2one|many2many|selection|tags)/.test(
                            trig
                        );
                        if (/o-autocomplete--input/.test(trig)) {
                            // Autocomplete input the user TYPES into (e.g. a product
                            // on an order line). Advance when they start typing — not
                            // on "click" (which fires on focus, before any typing, and
                            // jumps the tour ahead), and not on "change" (which never
                            // fires until a value is committed, deadlocking a
                            // type -> pick-from-dropdown flow). "input" lets the
                            // following "pick the option" step become active while the
                            // dropdown is open.
                            step.consumeEvent = "input";
                        } else if (isDropdown) {
                            // Legacy: an "edit" step pointed at the field-widget
                            // CONTAINER (not its input) means click-to-open the
                            // dropdown, so advance on click.
                            step.consumeEvent = "click";
                        } else if (
                            /contenteditable|\bodoo-editor-editable\b|\.note-editable\b|o_field_html/.test(
                                s.trigger || ""
                            )
                        ) {
                            // Contenteditable / rich-text editors do not fire "change".
                            // "blur" fires once when focus leaves the element.
                            step.consumeEvent = "blur";
                        } else {
                            // Regular <input> / <textarea>: advance only when the
                            // user finishes typing AND moves focus away, not on every
                            // keystroke (the "input" event default would advance
                            // the tour after the first character typed).
                            step.consumeEvent = "change";
                        }
                    }
                }
                if (s.validation_type && s.validation_type !== "none") {
                    // Advance only via our validated custom event (see validator).
                    // This overrides the click consumeEvent set above when needed.
                    step.consumeEvent = CONSUME_EVENT;
                }
                return step;
            });
        }

        /**
         * Query for a CSS selector, preferring elements inside open dialogs.
         *
         * Odoo appends dialog DOMs at the END of <body>, so a plain
         * document.querySelector() always returns background-page elements
         * first (earlier document order). When a wizard is open, we want
         * the match inside the dialog — search .o_dialog containers
         * newest-first (frontmost modal wins), then fall back to the full
         * document.
         *
         * Defined at start() scope so both createValidator() and
         * createSpotlight() can reach it via closure.
         */
        function queryWithDialogPriority(selector) {
            try {
                // Only the frontmost dialog is interactive. With 3+ stacked
                // wizards, matching in a lower one highlights a hidden element.
                const dialogs = [...document.querySelectorAll(".o_dialog")].filter(
                    (d) => d.offsetParent !== null || d.getClientRects().length
                );
                const top = dialogs[dialogs.length - 1];
                if (top) {
                    const el = top.querySelector(selector);
                    if (el) return el;
                }
                return document.querySelector(selector);
            } catch {
                return null;
            }
        }

        // ---------------------------------------------------------------
        // Live validation controller
        // ---------------------------------------------------------------
        function createValidator(steps, tourKey) {
            let errorEl = null;
            // Baseline card count of a drag step's destination column, captured
            // when the step becomes current; the step finishes once the column
            // gains a card (see checkDrag).
            let dragBaseline = null;

            function currentStep() {
                let idx = 0;
                try {
                    idx = tourState.get(tourKey, "currentIndex") || 0;
                } catch {
                    idx = 0;
                }
                return steps[idx];
            }

            function isValidated(step) {
                return step && step.validation_type && step.validation_type !== "none";
            }

            function elementValue(el) {
                if (el && "value" in el) {
                    return el.value;
                }
                return el ? el.textContent : "";
            }

            function ensureErrorEl() {
                if (!errorEl) {
                    errorEl = document.createElement("div");
                    errorEl.className = "o_tr_validation_error";
                    document.body.appendChild(errorEl);
                }
                return errorEl;
            }

            function showError(el, message) {
                const box = ensureErrorEl();
                box.textContent = message;
                box.style.display = "block";
                const rect = el.getBoundingClientRect();
                box.style.top = `${rect.bottom + 4}px`;
                box.style.left = `${rect.left}px`;
            }

            function clearError() {
                if (errorEl) {
                    errorEl.style.display = "none";
                }
            }

            function resolveElement(step, target) {
                if (!step) {
                    return null;
                }
                try {
                    if (target && target.matches && target.matches(step.trigger)) {
                        return target;
                    }
                    if (target && target.closest) {
                        const found = target.closest(step.trigger);
                        if (found) {
                            return found;
                        }
                    }
                    return queryWithDialogPriority(step.trigger);
                } catch {
                    return null;
                }
            }

            function advance(el) {
                clearError();
                el.dispatchEvent(new CustomEvent(CONSUME_EVENT, { bubbles: true }));
            }

            function evaluate(el, step, { silent = false } = {}) {
                if (!el) {
                    return;
                }
                const value = elementValue(el);
                if (isValid(value, step.validation_type, step.validation_regex)) {
                    advance(el);
                } else if (!silent && (value ?? "").toString().trim().length) {
                    showError(el, validationMessage(step.validation_type, step.validation_message));
                }
            }

            function onInput(ev) {
                const step = currentStep();
                if (!isValidated(step)) {
                    return;
                }
                const el = resolveElement(step, ev.target);
                if (el) {
                    evaluate(el, step);
                }
            }

            // Number of kanban cards currently inside a drag step's destination
            // column (the step's trigger), or null when it's not a drag step /
            // the column isn't rendered yet.
            function dragColumnCount(step) {
                if (!step || !step.tr_drag) {
                    return null;
                }
                const col = resolveElement(step, null);
                return col ? col.querySelectorAll(".o_kanban_record").length : null;
            }

            // Drag-to-column gate: once the destination column holds more cards
            // than when the step started, a card was dropped in — finish the step
            // by dispatching the consume event on the column (a stable element the
            // engine keeps watching). Dispatched every poll until the step
            // advances, so a transient re-render of the column can't lose it.
            function checkDrag(step) {
                const col = resolveElement(step, null);
                if (!col) {
                    return;
                }
                const count = col.querySelectorAll(".o_kanban_record").length;
                // Re-baseline downward: the first observation can happen before a
                // search/filter re-renders the board with fewer cards (or the learner
                // may drag a card out first). Lowering the baseline to any smaller
                // count makes the step settle on the filtered board, so a later drop
                // is still detected as count > baseline.
                if (dragBaseline == null || count < dragBaseline) {
                    dragBaseline = count;
                    return;
                }
                if (count > dragBaseline) {
                    col.dispatchEvent(new CustomEvent(CONSUME_EVENT, { bubbles: true }));
                }
            }

            // Called from the poll loop: catches pre-filled valid fields and any
            // input event we might have missed. Never nags with an error.
            function checkCurrent() {
                const step = currentStep();
                if (step && step.tr_drag) {
                    checkDrag(step);
                    return;
                }
                if (!isValidated(step)) {
                    clearError();
                    return;
                }
                const el = resolveElement(step, null);
                if (el) {
                    evaluate(el, step, { silent: true });
                }
            }

            function onStepChange() {
                clearError();
                // Re-baseline the drag detector for the new step (if it's a drag
                // step and its column is already on screen).
                dragBaseline = dragColumnCount(currentStep());
            }

            const handler = onInput;
            // "apply-picker" steps: finish when Apply is clicked in the picker.
            function onPickerApplyClick(ev) {
                if (!ev.isTrusted) return;
                const step = currentStep();
                if (!step || !step.tr_apply) return;
                const apply = ev.target.closest?.(".o_datetime_picker .o_apply");
                if (!apply) return;
                const picker = apply.closest(".o_datetime_picker");
                // Dispatch now, while the picker (the engine's anchor) still exists.
                picker.dispatchEvent(new CustomEvent(CONSUME_EVENT, { bubbles: true }));
            }
            document.addEventListener("click", onPickerApplyClick, true);

            // "press Enter" steps: finish on the Enter key inside the target field.
            function onEnterStepKey(ev) {
                if (ev.key !== "Enter" || !ev.isTrusted) return;
                const step = currentStep();
                if (!step || !step.tr_enter) return;
                const el = resolveElement(step, ev.target);
                if (!el || (el !== ev.target && !el.contains(ev.target))) return;
                const finish = () =>
                    el.dispatchEvent(new CustomEvent(CONSUME_EVENT, { bubbles: true }));
                // If Enter is confirming a many2one autocomplete (e.g. the top
                // "Create 'X'" quick-create), the field value is only set once the
                // async create/select RPC resolves. Finishing on a fixed timer can
                // advance the tour mid-create and race the value-set, leaving the
                // record created but the field empty. Waiting only for the dropdown
                // to close is not enough either: on "Create" the dropdown often
                // closes immediately while the create is still in flight. So wait
                // until the field has actually COMMITTED a value (its record link
                // button appears) — or, for fields without that button, until the
                // dropdown has been closed for a short grace — then finish. A hard
                // cap guarantees the step never hangs. Plain inputs / the search box
                // have no autocomplete and keep the original short delay.
                const fieldRoot = el.closest(".o_field_widget") || el.parentElement || el;
                const hasAutocomplete = !!(
                    fieldRoot && fieldRoot.querySelector(".o-autocomplete")
                );
                if (!hasAutocomplete) {
                    setTimeout(finish, 150);
                    return;
                }
                const dropdownOpen = () =>
                    !!fieldRoot.querySelector(".o-autocomplete--dropdown-menu");
                // A committed many2one value renders an "open record" link button.
                const hasValue = () => !!fieldRoot.querySelector("button.o_external_button");
                const startedAt = Date.now();
                let dropdownClosedAt = 0;
                const tick = () => {
                    const now = Date.now();
                    if (now - startedAt > 3000) {
                        finish(); // hard cap — never hang the tour
                        return;
                    }
                    if (dropdownOpen()) {
                        setTimeout(tick, 80); // still choosing / creating
                        return;
                    }
                    if (!dropdownClosedAt) dropdownClosedAt = now;
                    if (hasValue()) {
                        setTimeout(finish, 80); // value committed → safe to advance
                    } else if (now - dropdownClosedAt > 1200) {
                        finish(); // no link button on this field — grace elapsed
                    } else {
                        setTimeout(tick, 80);
                    }
                };
                tick();
            }
            document.addEventListener("keydown", onEnterStepKey, true);
            document.addEventListener("input", handler, true);
            document.addEventListener("change", handler, true);
            document.addEventListener("blur", handler, true);

            function teardown() {
                document.removeEventListener("click", onPickerApplyClick, true);
                document.removeEventListener("keydown", onEnterStepKey, true);
                document.removeEventListener("input", handler, true);
                document.removeEventListener("change", handler, true);
                document.removeEventListener("blur", handler, true);
                if (errorEl && errorEl.parentNode) {
                    errorEl.parentNode.removeChild(errorEl);
                }
                errorEl = null;
            }

            return { checkCurrent, onStepChange, teardown };
        }

        // ---------------------------------------------------------------
        // Spotlight overlay controller
        // ---------------------------------------------------------------
        function createSpotlight() {
            const div = document.createElement("div");
            div.className = "o_tr_spotlight";
            div.style.display = "none";
            document.body.appendChild(div);

            // Drag-to-column steps don't highlight a single element (that reads as
            // "click here"). Instead a full-screen overlay with a centred
            // instruction tells the learner to drag; the board stays visible and
            // draggable underneath (pointer-events: none). Text set per step.
            const dragOverlay = document.createElement("div");
            dragOverlay.className = "o_tr_drag_overlay";
            dragOverlay.style.display = "none";
            dragOverlay.innerHTML = '<div class="o_tr_drag_msg"></div>';
            document.body.appendChild(dragOverlay);
            const dragMsg = dragOverlay.querySelector(".o_tr_drag_msg");
            let currentDragText = "";
            // Hide the native tour pointer/bubble while a drag step is active so it
            // doesn't also point at the (now invisible) destination column.
            const dragStyle = document.createElement("style");
            dragStyle.textContent = "";
            document.head.appendChild(dragStyle);
            const DRAG_HIDE_POINTER =
                ".o_tour_pointer, .o_tour_pointer_content { display: none !important; }";

            let currentTrigger = null;
            // When non-null, only a <select> change event with this exact value is
            // allowed through to the tour engine.  Any other selection is silently
            // swallowed so the step cannot advance on the wrong pick.
            let currentRequiredValue = null;
            // True for steps that finish when the field loses focus (rich-text
            // editors, where Tab and Enter edit the text instead of leaving it).
            // The learner must be able to click elsewhere to blur the field.
            let currentAllowBlur = false;
            // True for steps finished by a custom signal (picker Apply, Enter key,
            // validated input): a click inside the target does not end them, so it
            // must not lock the step.
            let currentNoLock = false;
            // True for "press Enter" steps. The validator finishes those (via
            // tr_validated) once the value commits, so the synthetic "change"
            // below must not fire for them (see onEnterKey).
            let currentEnterStep = false;
            // True for "drag to column" steps: the learner must pick up a card from
            // ANOTHER column and drop it on the target, so the pointer-blocker must
            // let every pointer event through (see onCapturingPointer).
            let currentDragStep = false;
            let rafId = null;
            let transitionTimer = null;
            // True after a click passes through to the tour engine and before the
            // next step's trigger is set. Blocks all further pointer events during
            // the inter-step gap so a rapid second click cannot toggle a dropdown
            // back closed (or otherwise undo the action the tour just consumed).
            let stepLocked = false;

            function getTargetEl() {
                if (!currentTrigger) return null;
                return queryWithDialogPriority(currentTrigger);
            }

            // Helper: only touch a DOM property when it actually changes. Writing
            // on every animation frame (60/sec) keeps mutating the DOM, which
            // continuously resets Odoo's ~750ms "page quiet" timer so the tour
            // engine never re-checks the current step — the drag step then never
            // advances. Guarding every write keeps the DOM quiet between changes.
            function setStyle(el, prop, value) {
                if (el.style[prop] !== value) {
                    el.style[prop] = value;
                }
            }

            function updatePosition() {
                if (currentDragStep) {
                    // Full-screen instruction instead of a single-element highlight.
                    setStyle(div, "display", "none");
                    const txt = currentDragText || "";
                    if (dragMsg.textContent !== txt) {
                        dragMsg.textContent = txt;
                    }
                    setStyle(dragOverlay, "display", "flex");
                    return;
                }
                setStyle(dragOverlay, "display", "none");
                const target = getTargetEl();
                if (!target) {
                    setStyle(div, "display", "none");
                    return;
                }
                const rect = target.getBoundingClientRect();
                // Guard: element present but inside a collapsed/hidden ancestor
                if (rect.width === 0 && rect.height === 0) {
                    setStyle(div, "display", "none");
                    return;
                }
                const pad = 8;
                setStyle(div, "display", "block");
                setStyle(div, "top",    `${rect.top    - pad}px`);
                setStyle(div, "left",   `${rect.left   - pad}px`);
                setStyle(div, "width",  `${rect.width  + pad * 2}px`);
                setStyle(div, "height", `${rect.height + pad * 2}px`);
            }

            function tick() {
                updatePosition();
                rafId = requestAnimationFrame(tick);
            }

            // Capture-phase pointer blocker: intercepts click/mousedown/pointerdown
            // before any bubbling handler fires, and cancels them when they land
            // outside the current step's target subtree.
            function onCapturingPointer(e) {
                // Programmatic (untrusted) events — e.g. an upload button calling
                // fileInput.click() to open the native file picker, or Odoo's own
                // internal JS dispatching synthetic clicks — must always pass through.
                // Blocking them (especially with preventDefault) prevents the browser
                // from opening the file dialog / upload wizard on the first user click.
                if (!e.isTrusted) return;
                // The stop-tour button must always pass through regardless of step
                // state — the spotlight must never trap the user with no exit.
                if (e.target && e.target.closest && e.target.closest(".o_tr_stop_btn")) return;
                // Drag-to-column steps: never block — the learner drags a card from
                // a different column onto the highlighted destination.
                if (currentDragStep) return;

                if (stepLocked) {
                    // The trigger element has left the DOM (e.g. a wizard was closed
                    // by the button click that advanced the step).  The step is done;
                    // we are just waiting for trackProgress to poll and call
                    // setTrigger().  Release the lock immediately so that events in
                    // the newly-opened wizard or page are not blocked — a frozen wizard
                    // can cause Odoo's dialog system to report a tour failure.
                    if (!getTargetEl()) {
                        stepLocked = false;
                        // fall through: target is null so the guard below returns early
                    } else {
                        // Target still in DOM — genuine inter-step gap (e.g. a custom
                        // dropdown that was just opened).  Keep blocking rapid clicks.
                        e.stopImmediatePropagation();
                        e.preventDefault();
                        return;
                    }
                }
                if (!currentTrigger) return;
                const target = getTargetEl();
                // Target not found: we are in a between-steps transition (e.g. a
                // wizard is opening, a page is navigating).  Don't block anything —
                // the spotlight has no element to protect right now, and blocking
                // here would prevent the new wizard/page from receiving focus and
                // initialising correctly.
                if (!target) return;
                // Rich-text targets finish on blur. Decide from the element itself so
                // this does not depend on how the step's consume event was derived.
                const blurStep = currentAllowBlur || !!target.isContentEditable
                    || !!target.querySelector?.("[contenteditable='true']");
                if (!target.contains(e.target)) {
                    // Let the press go through so focus moves away and the field
                    // blurs; the click that follows is still cancelled below.
                    if (blurStep && e.type !== "click") return;
                    e.stopImmediatePropagation();
                    e.preventDefault();
                    return;
                }
                // A click reached the target — the tour engine will consume it and
                // advance the step.  Lock out all further events immediately so no
                // rapid second click can undo what just happened (e.g. close a
                // dropdown that the next step needs to be open).
                //
                // Exception: native <select> steps advance on "change" not "click".
                // The click only opens the OS-rendered dropdown; locking here would
                // prevent the user from re-opening it to try again after a wrong pick.
                // The OS manages the dropdown state so the rapid-click issue that
                // stepLocked guards against does not apply.
                if (e.type === "click" && target.tagName !== "SELECT" && !blurStep && !currentNoLock) {
                    stepLocked = true;
                    div.style.display = "none";
                    // The tour engine only looks for the next step's trigger when
                    // the DOM mutates. A click on a static element (a read-only card,
                    // a column header) changes nothing, so the engine would sit on
                    // the finished step. Poke the DOM so it re-evaluates.
                    for (const delay of [60, 250, 800]) {
                        setTimeout(() => {
                            const nudge = document.createElement("span");
                            nudge.style.display = "none";
                            document.body.appendChild(nudge);
                            nudge.remove();
                        }, delay);
                    }
                }
            }
            document.addEventListener("click",       onCapturingPointer, true);
            document.addEventListener("mousedown",   onCapturingPointer, true);
            document.addEventListener("pointerdown", onCapturingPointer, true);

            // For "select:value" steps: block the tour engine from advancing on the
            // wrong selection.  We intercept the change event in capture phase before
            // the engine's own listener sees it.  The <select> value visually stays
            // changed (we can't revert it after the fact), but the tour cannot advance
            // until the user picks the correct option.
            function onCapturingChange(e) {
                if (!currentRequiredValue) return;
                const targetEl = getTargetEl();
                if (!targetEl) return;
                const changed = e.target;
                if (changed !== targetEl && !targetEl.contains(changed)) return;
                if (changed.tagName !== "SELECT") return;
                if (changed.value !== currentRequiredValue) {
                    // Wrong value picked — stop the tour engine from advancing.
                    e.stopImmediatePropagation();
                    // The click on the <select> set stepLocked=true (rapid-click
                    // guard). Since the tour did not advance, setTrigger() won't be
                    // called to clear it.  Reset here so the user can re-open the
                    // dropdown and pick the correct option.
                    stepLocked = false;
                }
            }
            document.addEventListener("change", onCapturingChange, true);

            // Pressing Enter in a search/autocomplete input (e.g. the "Add more
            // items" wizard) makes Odoo pick the highlighted result and clear the
            // field for another entry, without blurring it. No "change" event
            // reaches the engine, so the step never advances. Fire one ourselves
            // once Odoo has handled the key.
            //
            // Never fire that "change" with an EMPTY many2one input: Odoo's
            // Many2XAutocomplete.onChange treats an empty value as "clear the
            // field" (update(false)). On a quick-create ("Create 'X'" + Enter)
            // Odoo empties the input while the name_create RPC runs, so a change
            // fired in that window queues a clear that lands right after the
            // create — the record is created but the field ends up empty.
            function onEnterKey(e) {
                if (e.key !== "Enter" || !e.isTrusted || !currentTrigger) return;
                // "press Enter" steps are finished by the validator; the engine
                // waits for tr_validated, so a synthetic change is useless there
                // and only risks wiping the value being created.
                if (currentEnterStep) return;
                const targetEl = getTargetEl();
                const input = e.target;
                if (!targetEl || !input || input.tagName !== "INPUT") return;
                if (input !== targetEl && !targetEl.contains(input)) return;
                if (!input.value) return;
                const isMany2one = !!input.closest(".o_field_many2one");
                const startedAt = Date.now();
                const fire = () => {
                    if (!input.isConnected) return;
                    if (isMany2one && !input.value) {
                        // Still creating/selecting — wait for the value to
                        // commit; give up rather than send a clearing change.
                        if (Date.now() - startedAt < 3000) setTimeout(fire, 100);
                        return;
                    }
                    input.dispatchEvent(new Event("change", { bubbles: true }));
                };
                setTimeout(fire, 250);
            }
            document.addEventListener("keydown", onEnterKey, true);

            rafId = requestAnimationFrame(tick);

            return {
                setTrigger(trigger, requiredValue, allowBlur = false, noLock = false, enterStep = false, dragStep = false, dragText = "") {
                    stepLocked = false; // new step ready — re-enable interaction
                    currentTrigger = trigger;
                    currentEnterStep = !!enterStep;
                    currentDragStep = !!dragStep;
                    currentDragText = dragText || "";
                    // Hide the native pointer only while a drag step is current.
                    dragStyle.textContent = currentDragStep ? DRAG_HIDE_POINTER : "";
                    currentAllowBlur = !!allowBlur;
                    currentNoLock = !!noLock;
                    currentRequiredValue = requiredValue || null;
                    // Short CSS transition for the step-change animation.
                    // Removed after 300 ms so the RAF tracking loop stays lag-free
                    // during scroll / resize.
                    div.style.transition =
                        "top 0.25s ease, left 0.25s ease, width 0.25s ease, height 0.25s ease";
                    updatePosition();
                    if (transitionTimer) clearTimeout(transitionTimer);
                    transitionTimer = setTimeout(() => {
                        div.style.transition = "";
                        transitionTimer = null;
                    }, 300);
                },
                destroy() {
                    if (rafId) {
                        cancelAnimationFrame(rafId);
                        rafId = null;
                    }
                    if (transitionTimer) {
                        clearTimeout(transitionTimer);
                        transitionTimer = null;
                    }
                    document.removeEventListener("click",       onCapturingPointer, true);
                    document.removeEventListener("mousedown",   onCapturingPointer, true);
                    document.removeEventListener("pointerdown", onCapturingPointer, true);
                    document.removeEventListener("change",      onCapturingChange,  true);
                    document.removeEventListener("keydown",     onEnterKey,         true);
                    if (div.parentNode) {
                        div.parentNode.removeChild(div);
                    }
                    if (dragOverlay.parentNode) {
                        dragOverlay.parentNode.removeChild(dragOverlay);
                    }
                    if (dragStyle.parentNode) {
                        dragStyle.parentNode.removeChild(dragStyle);
                    }
                },
            };
        }

        // ---------------------------------------------------------------
        // Challenge-mode controller
        //
        // Replaces the spotlight in "challenge" playback. It hides every hint
        // (tooltip text is already blanked in buildSteps; here we hide the
        // web_tour location pointer via injected CSS) so the user must find and
        // act on each element from memory. A capture-phase listener counts wrong
        // clicks/changes per step (interactions that miss the current step's
        // trigger), WITHOUT blocking them — making mistakes is the whole point.
        // A small HUD shows progress + mistake count, and score() computes the
        // first-try accuracy used to decide pass/fail.
        // ---------------------------------------------------------------
        function createChallenge(steps, tourKey) {
            // Hide the native tour pointer/bubble (the "where" hint).
            const style = document.createElement("style");
            style.textContent =
                ".o_tour_pointer, .o_tour_pointer_content { display: none !important; }";
            document.head.appendChild(style);

            const hud = document.createElement("div");
            hud.className = "o_tr_challenge_hud";
            document.body.appendChild(hud);

            const interactiveTotal = steps.filter((s) => !s.is_check).length;
            const wrong = new Array(steps.length).fill(0);

            function currentIndex() {
                try {
                    return tourState.get(tourKey, "currentIndex") || 0;
                } catch {
                    return 0;
                }
            }

            function targetEl() {
                const step = steps[currentIndex()];
                if (!step) {
                    return null;
                }
                try {
                    return queryWithDialogPriority(step.trigger);
                } catch {
                    return null;
                }
            }

            function totalMistakes() {
                return wrong.reduce((a, b) => a + b, 0);
            }

            function renderHud() {
                const idx = Math.min(currentIndex() + 1, steps.length);
                hud.textContent = `Challenge — Step ${idx} of ${steps.length} · Mistakes: ${totalMistakes()}`;
            }
            renderHud();

            function flashMiss() {
                hud.classList.add("o_tr_challenge_miss");
                setTimeout(() => hud.classList.remove("o_tr_challenge_miss"), 400);
            }

            // Count a miss when a real click/change lands outside the current
            // step's trigger. Never preventDefault/stop — let the user roam.
            function onPointer(e) {
                if (!e.isTrusted) {
                    return;
                }
                // Never penalise a click on the stop button — it's not a "wrong" answer.
                if (e.target && e.target.closest && e.target.closest(".o_tr_stop_btn")) return;
                const idx = currentIndex();
                const step = steps[idx];
                if (!step) {
                    return;
                }
                const target = targetEl();
                // Between steps / target not yet in DOM: don't penalize.
                if (!target) {
                    return;
                }
                if (target !== e.target && !target.contains(e.target)) {
                    wrong[idx] = (wrong[idx] || 0) + 1;
                    renderHud();
                    flashMiss();
                }
            }
            document.addEventListener("click", onPointer, true);
            document.addEventListener("change", onPointer, true);

            return {
                // Called by trackProgress on each step change (keeps HUD fresh).
                onStepChange() {
                    renderHud();
                },
                // First-try accuracy over interactive steps + total mistakes.
                score() {
                    let firstTry = 0;
                    steps.forEach((s, i) => {
                        if (s.is_check) {
                            return;
                        }
                        if ((wrong[i] || 0) === 0) {
                            firstTry += 1;
                        }
                    });
                    const accuracy = interactiveTotal
                        ? Math.round((firstTry / interactiveTotal) * 100)
                        : 100;
                    return { accuracy, mistakes: totalMistakes(), total: interactiveTotal };
                },
                destroy() {
                    document.removeEventListener("click", onPointer, true);
                    document.removeEventListener("change", onPointer, true);
                    if (style.parentNode) {
                        style.parentNode.removeChild(style);
                    }
                    if (hud.parentNode) {
                        hud.parentNode.removeChild(hud);
                    }
                },
            };
        }

        // ---------------------------------------------------------------
        // Stop button
        //
        // A persistent "✕ Stop" pill in the bottom-left corner that the user
        // can click at any time to abandon a guided play or a challenge run.
        // The spotlight's capture-phase blocker and the challenge's miss
        // detector both have explicit exemptions for this element so the button
        // is always reachable regardless of step state.
        //
        // onStop() is called synchronously on click (before the button is
        // removed from the DOM) so callers can do immediate teardown.
        // ---------------------------------------------------------------
        function createStopButton(onStop) {
            const btn = document.createElement("button");
            btn.className = "o_tr_stop_btn";
            btn.setAttribute("type", "button");
            btn.textContent = "✕ Stop";   // ✕ Stop
            document.body.appendChild(btn);
            btn.addEventListener("click", () => {
                destroy();
                onStop();
            });
            function destroy() {
                if (btn.parentNode) btn.parentNode.removeChild(btn);
            }
            return { destroy };
        }

        function trackProgress(tourId, tourKey, total, validator, spotlight, steps, challenge, onCleanup) {
            let last = 0;
            let sawActive = false;
            // The last step that actually requires user interaction (non-check steps
            // auto-advance in Odoo 17 manual mode and may fire faster than the 800ms
            // poll).  Using this index instead of (total - 1) prevents a false
            // "incomplete" reading when the tour ends with one or more check steps.
            const lastInteractiveIdx = steps.reduce(
                (acc, s, i) => (!s.is_check ? i : acc),
                total - 1 // fallback: treat last step as interactive if all are checks
            );
            const interval = setInterval(async () => {
                const activeNames = tourState.getActiveTourNames
                    ? tourState.getActiveTourNames()
                    : [];
                if (activeNames.includes(tourKey)) {
                    sawActive = true;
                    let idx = 0;
                    try {
                        idx = tourState.get(tourKey, "currentIndex") || 0;
                    } catch {
                        idx = 0;
                    }
                    if (idx !== last) {
                        last = idx;
                        validator.onStepChange();
                        const stepIdx = Math.min(idx, steps.length - 1);
                        const stepData = steps[stepIdx];
                        if (challenge) {
                            challenge.onStepChange();
                        } else {
                            const reqVal =
                                typeof stepData.run === "string" &&
                                stepData.run.startsWith("select:")
                                    ? stepData.run.slice(7)
                                    : null;
                            spotlight.setTrigger(
                                stepData.trigger,
                                reqVal,
                                stepData.consumeEvent === "blur",
                                stepData.consumeEvent === CONSUME_EVENT,
                                !!stepData.tr_enter,
                                !!stepData.tr_drag,
                                stepData.tr_drag ? stepData.content || "" : ""
                            );
                        }
                        await orm.call("tour.recorder", "set_progress", [
                            tourId,
                            Math.min(idx, total),
                            "in_progress",
                        ]);
                    }
                    // Safety net for validated steps (pre-filled / missed events).
                    validator.checkCurrent();
                } else if (sawActive) {
                    // The tour left the active set: it either completed or was
                    // stopped by the user.  Make one last synchronous read of
                    // currentIndex — if Odoo hasn't cleared localStorage yet we
                    // may catch an index that the 800ms poll missed.
                    try {
                        const finalIdx = tourState.get(tourKey, "currentIndex") || 0;
                        if (finalIdx > last) {
                            last = finalIdx;
                        }
                    } catch {}
                    clearInterval(interval);
                    validator.teardown();
                    // A tour is "completed" when the user reached the last step that
                    // requires an action.  Trailing check steps (run: () => {}) auto-
                    // advance without user input and can exit the active set before the
                    // next 800ms poll — so we gate on lastInteractiveIdx, not total-1.
                    const completed = last >= lastInteractiveIdx;
                    if (challenge) {
                        // Record the comprehension result (pass/fail decided
                        // server-side from the accuracy + threshold).
                        const { accuracy, mistakes, total: interactive } = challenge.score();
                        challenge.destroy();
                        if (completed) {
                            const res = await orm.call("tour.recorder", "set_challenge_result", [
                                tourId,
                                accuracy,
                                mistakes,
                                interactive,
                            ]);
                            if (res && res.passed) {
                                notification.add(
                                    `Challenge passed — ${accuracy}% (${mistakes} mistake(s)). Verified!`,
                                    { type: "success" }
                                );
                            } else {
                                const threshold = res ? res.threshold : 80;
                                notification.add(
                                    `Challenge scored ${accuracy}% — ${threshold}% needed to verify. Try again!`,
                                    { type: "warning" }
                                );
                            }
                        }
                    } else {
                        spotlight.destroy();
                        await orm.call("tour.recorder", "set_progress", [
                            tourId,
                            completed ? total : last,
                            completed ? "completed" : "in_progress",
                        ]);
                    }
                    if (onCleanup) onCleanup();
                }
            }, 800);

            // Safety net: never poll forever.
            // Also clear localStorage so an abandoned tour doesn't leave stale
            // state behind that would block the next play attempt.
            setTimeout(() => {
                clearInterval(interval);
                validator.teardown();
                if (challenge) {
                    challenge.destroy();
                } else {
                    spotlight.destroy();
                }
                tourState.clear(tourKey);
                if (onCleanup) onCleanup();
            }, 1000 * 60 * 30);
        }

        async function play(tourId, lang = null, options = {}) {
            const challengeMode = !!options.challenge;
            const tour = await orm.call("tour.recorder", "get_tour_for_play", [tourId, lang]);
            const tourKey = tour.tour_key;
            const rawSteps = tour.steps || [];
            // Steps the engine runs (consume events, normalized triggers) merged
            // with the raw fields the overlays still read (run, validation_*).
            // The spotlight and validator must see the consume event, otherwise
            // flags derived from it (blur, no-lock, apply-picker) are never set.
            const builtSteps = buildSteps(rawSteps, { challenge: !!options.challenge });
            const steps = rawSteps.map((raw, i) => ({
                ...raw,
                trigger: builtSteps[i].trigger,
                consumeEvent: builtSteps[i].consumeEvent,
                tr_enter: builtSteps[i].tr_enter,
                tr_apply: builtSteps[i].tr_apply,
                tr_drag: builtSteps[i].tr_drag,
            }));
            const total = steps.length;
            if (!total) {
                return;
            }

            // Clear any stale localStorage state BEFORE adding to the registry.
            // If stale state exists, the registry UPDATE listener sees tourKey in
            // tourState.getActiveTourNames(), calls resumeTour(), and adds the key
            // to Odoo's internal `runningTours` Set. The subsequent startTour() call
            // is then silently blocked by the guard:
            //   if (runningTours.has(tourName) && mode === "manual") return;
            // Clearing first breaks that chain and guarantees a clean restart.
            tourState.clear(tourKey);

            registry.category("web_tour.tours").add(
                tourKey,
                {
                    steps: () => buildSteps(rawSteps, { challenge: challengeMode }),
                },
                { force: true }
            );

            const validator = createValidator(steps, tourKey);
            let spotlight = null;
            let challenge = null;
            if (challengeMode) {
                // No spotlight/pointer: the user must find each element unaided.
                challenge = createChallenge(steps, tourKey);
            } else {
                spotlight = createSpotlight();
                // Point to the first step immediately so the overlay is visible
                // before the TourPointer bubble appears. steps[0] is safe here
                // because play() returns early above when total === 0.
                const firstReqVal =
                    typeof steps[0].run === "string" && steps[0].run.startsWith("select:")
                        ? steps[0].run.slice(7)
                        : null;
                spotlight.setTrigger(
                    steps[0].trigger,
                    firstReqVal,
                    steps[0].consumeEvent === "blur",
                    steps[0].consumeEvent === CONSUME_EVENT,
                    !!steps[0].tr_enter,
                    !!steps[0].tr_drag,
                    steps[0].tr_drag ? steps[0].content || "" : ""
                );
            }

            // Stop button — always visible during play/challenge so the user
            // can abandon at any point.  Clicking it:
            //   1. Immediately removes the overlay (spotlight / challenge HUD).
            //   2. Clears tour state so the poll's next tick detects completion
            //      and persists partial progress (guided: "in_progress" at the
            //      last seen step; challenge: no score written since completed=false).
            const stopBtn = createStopButton(() => {
                // 1. Immediate teardown of our own overlays (spotlight / HUD).
                //    destroy() is idempotent — the trackProgress cleanup path
                //    can call them again safely.
                if (challenge) {
                    challenge.destroy();
                } else if (spotlight) {
                    spotlight.destroy();
                }

                // 2. Remove Odoo's native TourPointer Owl component.
                //    Odoo 17 has no public API to stop a running tour — the
                //    macro engine and runningTours Set are private to tour_service.
                //    We reach into the overlay service (which IS injectable) and
                //    remove any TourPointer entry directly.  The component
                //    unmounts immediately; subsequent pointer.pointTo() calls by
                //    the still-running macro update reactive state that has no
                //    subscriber, so nothing re-renders.
                for (const ov of Object.values(overlay.overlays)) {
                    if (ov.component === TourPointer) {
                        ov.remove();
                    }
                }

                // 3. Clear localStorage — prevents the tour from resuming on
                //    the next page navigation / browser refresh.
                tourState.clear(tourKey);

                notification.add("Tour stopped.", { type: "info" });
            });

            await orm.call("tour.recorder", "set_progress", [tourId, 0, "in_progress"]);
            tour_service.startTour(tourKey, { mode: "manual" });
            trackProgress(tourId, tourKey, total, validator, spotlight, steps, challenge, () => {
                stopBtn.destroy();
            });
        }

        return { play };
    },
};

registry.category("services").add("tour_player", tourPlayerService);
