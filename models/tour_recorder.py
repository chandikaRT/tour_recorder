# -*- coding: utf-8 -*-
import base64
import io
import json
import re
import unicodedata
import zipfile

from odoo import _, api, fields, models
from odoo.exceptions import UserError


class TourRecorder(models.Model):
    _name = "tour.recorder"
    _description = "Interactive Tour / Guide"
    _inherit = ["mail.thread"]
    _order = "name"

    name = fields.Char(string="Tour Name", required=True, tracking=True, translate=True)
    description = fields.Text(string="Description", translate=True)
    active = fields.Boolean(default=True)
    company_id = fields.Many2one(
        "res.company",
        string="Company",
        default=lambda self: self.env.company,
        help="Leave empty to show this guide in all companies.",
    )

    user_ids = fields.Many2many(
        "res.users",
        "tour_recorder_users_rel",
        "tour_id",
        "user_id",
        string="Assigned Users",
        help="Only the assigned users will see this guide in their 'Guides' list.",
    )
    step_ids = fields.One2many("tour.recorder.step", "tour_id", string="Steps", copy=True)
    progress_ids = fields.One2many("tour.recorder.progress", "tour_id", string="User Progress")

    step_count = fields.Integer(string="Step Count", compute="_compute_step_count", store=True)
    tour_key = fields.Char(string="Tour Key", compute="_compute_tour_key")

    # --- Progress roll-ups (for the dashboard kanban) ---
    assigned_count = fields.Integer(
        string="Assigned", compute="_compute_progress_stats"
    )
    completed_count = fields.Integer(
        string="Completed", compute="_compute_progress_stats"
    )
    in_progress_count = fields.Integer(
        string="In Progress", compute="_compute_progress_stats"
    )
    not_started_count = fields.Integer(
        string="Not Started", compute="_compute_progress_stats"
    )
    verified_count = fields.Integer(
        string="Verified", compute="_compute_progress_stats"
    )
    completion_rate = fields.Integer(
        string="Completion (%)", compute="_compute_progress_stats",
        help="Percentage of assigned users who have finished this guide.",
    )
    avg_best_score = fields.Float(
        string="Avg. Challenge Score", compute="_compute_progress_stats"
    )

    verification_required = fields.Boolean(
        string="Verification Required",
        default=False,
        help="When enabled, the guide is only considered done once the user "
        "passes its Challenge (replays it from memory with hints hidden and "
        "scores at or above the pass threshold).",
    )

    @api.depends("step_ids")
    def _compute_step_count(self):
        for rec in self:
            rec.step_count = len(rec.step_ids)

    @api.depends()
    def _compute_tour_key(self):
        for rec in self:
            rec.tour_key = "tour_recorder_%s" % rec.id if rec.id else False

    @api.depends(
        "user_ids",
        "progress_ids.status",
        "progress_ids.verified",
        "progress_ids.best_score",
        "verification_required",
    )
    def _compute_progress_stats(self):
        """Roll up each guide's user-progress rows for the dashboard cards."""
        for rec in self:
            progresses = rec.progress_ids
            assigned = len(rec.user_ids) or len(progresses)
            if rec.verification_required:
                completed = len(
                    progresses.filtered(lambda p: p.status == "completed" and p.verified)
                )
            else:
                completed = len(progresses.filtered(lambda p: p.status == "completed"))
            scored = progresses.filtered(lambda p: p.challenge_attempts > 0)
            rec.assigned_count = assigned
            rec.completed_count = completed
            rec.in_progress_count = len(
                progresses.filtered(lambda p: p.status == "in_progress")
            )
            rec.not_started_count = max(assigned - completed - rec.in_progress_count, 0)
            rec.verified_count = len(progresses.filtered(lambda p: p.verified))
            rec.completion_rate = round(100.0 * completed / assigned) if assigned else 0
            rec.avg_best_score = (
                sum(scored.mapped("best_score")) / len(scored) if scored else 0.0
            )

    # ------------------------------------------------------------------
    # ORM overrides: keep creator assigned and progress rows in sync
    # ------------------------------------------------------------------
    @api.model_create_multi
    def create(self, vals_list):
        records = super().create(vals_list)
        for rec in records:
            if self.env.uid not in rec.user_ids.ids:
                rec.user_ids = [(4, self.env.uid)]
            rec._sync_progress()
        return records

    def write(self, vals):
        res = super().write(vals)
        if "user_ids" in vals:
            for rec in self:
                rec._sync_progress()
        return res

    def _sync_progress(self):
        """Ensure every assigned user has a progress row (Not Started)."""
        Progress = self.env["tour.recorder.progress"].sudo()
        for rec in self:
            existing = rec.progress_ids.mapped("user_id")
            missing = rec.user_ids - existing
            for user in missing:
                Progress.create({"tour_id": rec.id, "user_id": user.id})

    # ------------------------------------------------------------------
    # Serialisation helpers used by the front-end
    # ------------------------------------------------------------------
    def _serialize_steps(self):
        self.ensure_one()
        steps = []
        for step in self.step_ids.sorted(lambda s: (s.sequence, s.id)):
            steps.append(
                {
                    "id": step.id,
                    "title": step.name or "",
                    "trigger": step.css_selector or "",
                    "content": step.content or "",
                    "description": step.description or "",
                    "position": step.position or "bottom",
                    "run": step.run or "click",
                    "is_check": step.is_check,
                    "validation_type": step.validation_type or "none",
                    "validation_regex": step.validation_regex or "",
                    "validation_message": step.validation_message or "",
                }
            )
        return steps

    @api.model
    def _step_vals_from_payload(self, step, index):
        """Map a front-end / import step dict to `tour.recorder.step` values."""
        return {
            "sequence": (index + 1) * 10,
            "name": step.get("title") or "",
            "css_selector": step.get("trigger") or "",
            "content": step.get("content") or "",
            "description": step.get("description") or "",
            "position": step.get("position") or "bottom",
            "run": step.get("run") or "click",
            "is_check": bool(step.get("is_check")),
            "validation_type": step.get("validation_type") or "none",
            "validation_regex": step.get("validation_regex") or "",
            "validation_message": step.get("validation_message") or "",
        }

    def _tour_payload(self):
        self.ensure_one()
        my_progress = self.progress_ids.filtered(lambda p: p.user_id.id == self.env.uid)[:1]
        return {
            "id": self.id,
            "tour_key": self.tour_key,
            "name": self.name,
            "description": self.description or "",
            "step_count": self.step_count,
            "company_id": self.company_id.id or False,
            "company_name": self.company_id.name or "",
            "verification_required": self.verification_required,
            "verified": bool(my_progress.verified),
            "best_score": my_progress.best_score or 0.0,
            "steps": self._serialize_steps(),
        }

    # ------------------------------------------------------------------
    # Public RPC methods (called from JS via orm.call)
    # ------------------------------------------------------------------
    @api.model
    def get_incomplete_tour_count(self):
        """Count of assigned tours not yet completed by the current user."""
        if self.env.user.has_group("tour_recorder.group_tour_manager"):
            tours = self.search([])
        else:
            tours = self.search([("user_ids", "in", self.env.uid)])
        if not tours:
            return 0
        progresses = self.env["tour.recorder.progress"].search([
            ("tour_id", "in", tours.ids),
            ("user_id", "=", self.env.uid),
        ])
        by_tour = {p.tour_id.id: p for p in progresses}
        incomplete = 0
        for tour in tours:
            prog = by_tour.get(tour.id)
            if tour.verification_required:
                # Only counts as done once the challenge is passed.
                done = bool(prog and prog.verified)
            else:
                done = bool(prog and prog.status == "completed")
            if not done:
                incomplete += 1
        return incomplete

    @api.model
    def get_my_tours(self):
        """Tours visible in the systray 'Guides' dialog.

        Managers see every tour so they can manage them; regular users only
        see the guides that have been assigned to them.
        """
        if self.env.user.has_group("tour_recorder.group_tour_manager"):
            tours = self.search([])
        else:
            tours = self.search([("user_ids", "in", self.env.uid)])
        return [tour._tour_payload() for tour in tours]

    @api.model
    def get_tour_for_play(self, tour_id, lang=None):
        tour = self.browse(tour_id)
        tour.check_access_rights("read")
        tour.check_access_rule("read")
        if lang:
            tour = tour.with_context(lang=lang)
        return tour._tour_payload()

    @api.model
    def get_languages(self):
        """Installed languages + the current user's language, for the pickers."""
        return {
            "current": self.env.context.get("lang") or self.env.lang or "en_US",
            "langs": [
                {"code": code, "name": name}
                for code, name in self.env["res.lang"].get_installed()
            ],
        }

    @api.model
    def create_from_recording(self, name, description, steps):
        """Persist a freshly recorded tour (called by the Save Tour dialog)."""
        commands = [
            (0, 0, self._step_vals_from_payload(step, index))
            for index, step in enumerate(steps or [])
        ]
        tour = self.create(
            {
                "name": name or "Untitled Tour",
                "description": description or "",
                "step_ids": commands,
            }
        )
        return tour.id

    # Fields whose value is language-specific (stored per-language as jsonb).
    _TRANSLATABLE_STEP_FIELDS = ("name", "content", "description", "validation_message")

    def save_steps(self, steps, lang=None):
        """Update the tour's steps in place (called by the Edit Steps dialog).

        Steps are matched by ``id`` and **updated** rather than deleted+recreated,
        so per-language translations stored on each step record survive. When a
        ``lang`` is given, translatable text is written for that language only.
        """
        self.ensure_one()
        Step = self.env["tour.recorder.step"]
        if lang:
            Step = Step.with_context(lang=lang)

        incoming = steps or []
        keep_ids = []
        for index, step in enumerate(incoming):
            vals = self._step_vals_from_payload(step, index)
            step_id = step.get("id")
            existing = Step.browse(step_id) if step_id else Step.browse()
            if step_id and existing.exists() and existing.tour_id.id == self.id:
                existing.write(vals)
                keep_ids.append(existing.id)
            else:
                vals["tour_id"] = self.id
                new = Step.create(vals)
                # Seed the source language so there is always a fallback value.
                if lang and lang != "en_US":
                    new.with_context(lang="en_US").write(
                        {f: vals.get(f) or "" for f in self._TRANSLATABLE_STEP_FIELDS}
                    )
                keep_ids.append(new.id)

        # Remove steps the user deleted in the editor.
        (self.step_ids - self.env["tour.recorder.step"].browse(keep_ids)).unlink()
        return True

    @api.model
    def set_progress(self, tour_id, steps_completed, status):
        """Upsert the current user's progress for a tour (called during playback)."""
        Progress = self.env["tour.recorder.progress"]
        progress = Progress.search(
            [("tour_id", "=", tour_id), ("user_id", "=", self.env.uid)], limit=1
        )
        vals = {
            "steps_completed": steps_completed,
            "status": status,
            "last_update": fields.Datetime.now(),
        }
        if progress:
            progress.write(vals)
        else:
            vals.update({"tour_id": tour_id, "user_id": self.env.uid})
            Progress.create(vals)
        return True

    # Default pass mark for the comprehension challenge (percent, first-try
    # accuracy). Overridable via ir.config_parameter "tour_recorder.challenge_pass_threshold".
    CHALLENGE_PASS_THRESHOLD = 80.0

    def _challenge_pass_threshold(self):
        param = self.env["ir.config_parameter"].sudo().get_param(
            "tour_recorder.challenge_pass_threshold"
        )
        try:
            return float(param) if param not in (None, "") else self.CHALLENGE_PASS_THRESHOLD
        except (TypeError, ValueError):
            return self.CHALLENGE_PASS_THRESHOLD

    @api.model
    def set_challenge_result(self, tour_id, accuracy, mistakes, total):
        """Record a challenge (comprehension) result for the current user.

        `accuracy` is the client-computed first-try percentage. Pass/fail is
        decided **server-side** against the threshold so the client cannot
        declare itself verified. Writes go through sudo() because the value is a
        graded result, not free user data. Returns the outcome for the UI.
        """
        try:
            accuracy = max(0.0, min(100.0, float(accuracy)))
        except (TypeError, ValueError):
            accuracy = 0.0
        threshold = self._challenge_pass_threshold()
        passed = accuracy >= threshold

        Progress = self.env["tour.recorder.progress"].sudo()
        progress = Progress.search(
            [("tour_id", "=", tour_id), ("user_id", "=", self.env.uid)], limit=1
        )
        if not progress:
            progress = Progress.create({"tour_id": tour_id, "user_id": self.env.uid})
        vals = {
            "last_score": accuracy,
            "best_score": max(progress.best_score or 0.0, accuracy),
            "challenge_attempts": (progress.challenge_attempts or 0) + 1,
            "last_update": fields.Datetime.now(),
        }
        if passed and not progress.verified:
            vals["verified"] = True
            vals["verified_date"] = fields.Datetime.now()
        progress.write(vals)
        return {"passed": passed, "accuracy": accuracy, "threshold": threshold}

    # ------------------------------------------------------------------
    # Import / Export
    # ------------------------------------------------------------------
    def _export_json(self):
        """Serialize the current tours to a base64-encoded JSON payload.

        Translatable fields are exported both as their source value (flat key,
        backward-compatible) and as a per-language ``*_i18n`` map so all
        languages travel between databases.
        """
        langs = [code for code, _name in self.env["res.lang"].get_installed()]

        def i18n(record, field):
            return {lang: (record.with_context(lang=lang)[field] or "") for lang in langs}

        payload = {"version": 2, "tours": []}
        for tour in self:
            payload["tours"].append(
                {
                    "name": tour.name,
                    "name_i18n": i18n(tour, "name"),
                    "description": tour.description or "",
                    "description_i18n": i18n(tour, "description"),
                    "steps": [
                        {
                            "sequence": step.sequence,
                            "title": step.name or "",
                            "title_i18n": i18n(step, "name"),
                            "trigger": step.css_selector or "",
                            "content": step.content or "",
                            "content_i18n": i18n(step, "content"),
                            "position": step.position or "bottom",
                            "run": step.run or "click",
                            "is_check": step.is_check,
                            "validation_type": step.validation_type or "none",
                            "description": step.description or "",
                            "description_i18n": i18n(step, "description"),
                            "validation_regex": step.validation_regex or "",
                            "validation_message": step.validation_message or "",
                            "validation_message_i18n": i18n(step, "validation_message"),
                        }
                        for step in tour.step_ids.sorted(lambda s: (s.sequence, s.id))
                    ],
                }
            )
        raw = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
        return base64.b64encode(raw)

    @api.model
    def _export_slug(self, name):
        """Filesystem-safe slug from a tour name (ascii, lower, hyphenated)."""
        base = unicodedata.normalize("NFKD", name or "")
        base = base.encode("ascii", "ignore").decode("ascii").lower()
        base = re.sub(r"[^a-z0-9]+", "-", base).strip("-")
        return base

    def _export_zip(self):
        """Return base64 of a .zip holding one standalone ``<name>.json`` per
        tour, so a multi-tour export unpacks into individual per-tour files."""
        buf = io.BytesIO()
        used = set()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for tour in self:
                raw = base64.b64decode(tour._export_json())  # single-tour JSON
                name = self._export_slug(tour.name) or ("tour-%s" % tour.id)
                fname = "%s.json" % name
                n = 1
                while fname in used:
                    n += 1
                    fname = "%s-%s.json" % (name, n)
                used.add(fname)
                zf.writestr(fname, raw)
        return base64.b64encode(buf.getvalue())

    def _export_download(self):
        """Open the download wizard. One selected tour → a single ``.json``;
        several → a ``.zip`` of individual per-tour ``.json`` files."""
        if not self:
            raise UserError(_("There are no tours to export."))
        if len(self) == 1:
            data = self._export_json()
            filename = "%s.json" % (
                self._export_slug(self.name) or ("tour-%s" % self.id)
            )
        else:
            data = self._export_zip()
            filename = "tours_export.zip"
        wizard = self.env["tour.recorder.export.wizard"].create(
            {"data": data, "filename": filename}
        )
        return {
            "type": "ir.actions.act_window",
            "name": _("Export Tours"),
            "res_model": "tour.recorder.export.wizard",
            "view_mode": "form",
            "res_id": wizard.id,
            "target": "new",
        }

    @api.model
    def _import_json(self, b64data):
        """Create tours from an uploaded export. Returns the created ids.

        Accepts either a single JSON export (which may itself hold many tours)
        or a **.zip of several JSON exports** (bulk import of a whole library).
        """
        if not b64data:
            raise UserError(_("Please select a file to import."))
        try:
            raw = base64.b64decode(b64data)
        except Exception as exc:
            raise UserError(_("The uploaded file could not be read:\n%s") % exc)

        # A .zip starts with the "PK" local-file-header signature.
        if raw[:2] == b"PK":
            return self._import_zip(raw)
        return self._import_json_bytes(raw)

    @api.model
    def _import_zip(self, raw):
        """Import every ``*.json`` tour export inside a zip archive.

        Invalid/unreadable entries are skipped so one bad file does not abort
        the whole batch. Returns the ids created across all entries.
        """
        try:
            archive = zipfile.ZipFile(io.BytesIO(raw))
        except Exception as exc:
            raise UserError(_("The uploaded archive is not a valid .zip file:\n%s") % exc)

        created = []
        with archive:
            for name in archive.namelist():
                if name.endswith("/") or not name.lower().endswith(".json"):
                    continue
                try:
                    created += self._import_json_bytes(archive.read(name))
                except Exception:
                    # Skip this entry; keep importing the rest of the archive.
                    continue
        if not created:
            raise UserError(_("The archive contains no importable .json tour files."))
        return created

    @api.model
    def _import_json_bytes(self, raw):
        """Core import of one decoded JSON export (bytes). Returns created ids."""
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise UserError(_("The uploaded file is not a valid tour export:\n%s") % exc)

        tours = payload.get("tours") if isinstance(payload, dict) else None
        if not isinstance(tours, list) or not tours:
            raise UserError(_("The file does not contain any tours."))

        installed = [code for code, _name in self.env["res.lang"].get_installed()]

        created = self.browse()
        for tour in tours:
            if not isinstance(tour, dict):
                continue
            step_dicts = tour.get("steps") or []
            new_id = self.create_from_recording(
                tour.get("name") or _("Imported Tour"),
                tour.get("description") or "",
                step_dicts,
            )
            new_tour = self.browse(new_id)
            self._apply_import_translations(new_tour, tour, step_dicts, installed)
            created |= new_tour
        return created.ids

    def _apply_import_translations(self, tour, tour_dict, step_dicts, installed):
        """Write the per-language ``*_i18n`` maps from an export onto a new tour."""
        for lang in installed:
            vals = {}
            if tour_dict.get("name_i18n", {}).get(lang):
                vals["name"] = tour_dict["name_i18n"][lang]
            if tour_dict.get("description_i18n", {}).get(lang):
                vals["description"] = tour_dict["description_i18n"][lang]
            if vals:
                tour.with_context(lang=lang).write(vals)

        steps = tour.step_ids.sorted(lambda s: (s.sequence, s.id))
        for step_rec, sdict in zip(steps, step_dicts):
            if not isinstance(sdict, dict):
                continue
            for lang in installed:
                vals = {}
                if sdict.get("title_i18n", {}).get(lang):
                    vals["name"] = sdict["title_i18n"][lang]
                if sdict.get("content_i18n", {}).get(lang):
                    vals["content"] = sdict["content_i18n"][lang]
                if sdict.get("description_i18n", {}).get(lang):
                    vals["description"] = sdict["description_i18n"][lang]
                if sdict.get("validation_message_i18n", {}).get(lang):
                    vals["validation_message"] = sdict["validation_message_i18n"][lang]
                if vals:
                    step_rec.with_context(lang=lang).write(vals)

    # ------------------------------------------------------------------
    # UI actions
    # ------------------------------------------------------------------
    def action_open_steps(self):
        self.ensure_one()
        return {
            "type": "ir.actions.act_window",
            "name": self.name,
            "res_model": "tour.recorder.step",
            "view_mode": "tree,form",
            "domain": [("tour_id", "=", self.id)],
            "context": {"default_tour_id": self.id},
        }
