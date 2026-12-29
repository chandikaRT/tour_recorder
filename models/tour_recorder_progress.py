# -*- coding: utf-8 -*-
from odoo import api, fields, models


class TourRecorderProgress(models.Model):
    _name = "tour.recorder.progress"
    _description = "Tour Recorder User Progress"
    _order = "last_update desc, id desc"

    tour_id = fields.Many2one(
        "tour.recorder", string="Tour", required=True, ondelete="cascade", index=True
    )
    user_id = fields.Many2one(
        "res.users", string="User", required=True, ondelete="cascade", index=True
    )
    # Related fields, stored so the progress report can group/filter on them.
    company_id = fields.Many2one(
        "res.company", string="Company", related="tour_id.company_id", store=True
    )
    verification_required = fields.Boolean(
        related="tour_id.verification_required", store=True
    )
    steps_completed = fields.Integer(string="Steps Completed", default=0)
    total = fields.Integer(string="Total", related="tour_id.step_count", store=True)
    completion_rate = fields.Float(
        string="Completion (%)",
        compute="_compute_completion_rate",
        store=True,
        group_operator="avg",
        help="Share of the tour's steps the user has completed.",
    )
    # A single measure (1 per completed record) that lets the pivot/graph report
    # count completions and compute completion ratios by tour, user or company.
    done = fields.Integer(
        string="Completed",
        compute="_compute_done",
        store=True,
        group_operator="sum",
        help="1 when the guide counts as done for this user (completed, and "
        "verified too when the guide requires verification), else 0.",
    )
    status = fields.Selection(
        [
            ("not_started", "Not Started"),
            ("in_progress", "In Progress"),
            ("completed", "Completed"),
        ],
        string="Status",
        default="not_started",
        required=True,
    )
    last_update = fields.Datetime(string="Last Update")

    # --- Challenge mode (comprehension check) ---
    # Recorded when the user replays the tour from memory with hints hidden.
    best_score = fields.Float(string="Best Score (%)", default=0.0)
    last_score = fields.Float(string="Last Score (%)", default=0.0)
    challenge_attempts = fields.Integer(string="Challenge Attempts", default=0)
    verified = fields.Boolean(
        string="Verified",
        default=False,
        help="Set once the user passes the challenge (score >= threshold), "
        "confirming they can perform the flow unaided.",
    )
    verified_date = fields.Datetime(string="Verified On")

    _sql_constraints = [
        (
            "unique_tour_user",
            "unique(tour_id, user_id)",
            "A progress record already exists for this user and tour.",
        ),
    ]

    @api.depends("steps_completed", "total", "status")
    def _compute_completion_rate(self):
        for rec in self:
            if rec.status == "completed":
                rec.completion_rate = 100.0
            elif rec.total:
                rec.completion_rate = 100.0 * rec.steps_completed / rec.total
            else:
                rec.completion_rate = 0.0

    @api.depends("status", "verified", "verification_required")
    def _compute_done(self):
        for rec in self:
            if rec.verification_required:
                rec.done = 1 if (rec.status == "completed" and rec.verified) else 0
            else:
                rec.done = 1 if rec.status == "completed" else 0
