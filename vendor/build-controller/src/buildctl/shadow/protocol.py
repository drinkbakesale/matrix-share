"""Decision contract: versioned bounded nodes, provider requests and strict response validation.

The harness owns the question and the offered actions; a backend only picks among them. A node's actions describe the
bounded question asked of the backend. They are not permissions: a shadow answer never executes anything, and a
production recommendation still passes every existing controller check before it has effect.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from ..failures import KINDS

SCHEMA_VERSION = 1
# Probabilities may differ from 1 by rounding in a backend's output, never by more. Backends print probabilities to
# two decimals (Jev 1.13 does), so each value may be off by up to 0.005: the tolerance is that bound for the number
# of offered actions (at least 1e-3). A sum inside it is rescaled to 1 and the original sum is kept with the response
# (`probabilities_rescaled_from`); a sum outside it is invalid. Named in every bake-off manifest (PROBABILITY_ROUNDING).
PROBABILITY_TOLERANCE = 1e-3
ROUNDING_PER_ACTION = 0.005
PROBABILITY_ROUNDING = "two-decimal-per-action-v1"


def probability_tolerance(n_actions: int) -> float:
    return max(PROBABILITY_TOLERANCE, ROUNDING_PER_ACTION * n_actions) + 1e-9  # float slack at the exact bound


@dataclass(frozen=True)
class Node:
    decision_class: str
    version: int
    question: str
    actions: tuple[tuple[str, str], ...]
    cohort: str = "semantic"  # "l0_control" for deterministic routing: no model-call savings are possible there
    nature: str = "recommendation"

    @property
    def action_ids(self) -> list[str]:
        return [a for a, _ in self.actions]


NODES: dict[str, Node] = {n.decision_class: n for n in (
    # Version 2 (2026-10-14, shadow v3): `blocked` stays (production reaches it: review_outcomes.apply_astra turns a
    # blocked review whose findings are all infrastructure into an infrastructure_failure block, any other blocked
    # review into a user decision), but its description now names a real impediment. Version 1 said "cannot be
    # completed with the evidence available", which every brief invited, since the checks this review is itself asked
    # to judge are pending by definition (the brief now shows them as awaiting this review).
    Node("review_recommendation", 2,
         "Given this review packet, which recommendation should the reviewer return? A recommendation is not "
         "permission to accept: acceptance still requires every controller gate.",
         (("accept", "the candidate meets the contract; recommend acceptance (controller gates still apply)"),
          ("repair", "the candidate has defects the builder should repair"),
          ("escalate", "a design or requirement question needs Astra or the user"),
          ("blocked", "an actual impediment stops the review: infrastructure or evidence the reviewer needs is broken "
                      "or inaccessible, or a decision outside this review is required first. The assessment this "
                      "review is itself asked to make being still pending is normal and is not a reason for "
                      "blocked"))),
    Node("failure_classification", 1,
         "Which failure kind best describes this incident? This is a diagnostic projection of the operator's output.",
         tuple((k, f"failure kind {k}") for k in sorted(KINDS)), nature="diagnostic"),
    Node("recovery_escalation", 1,
         "Should the operator escalate this incident to the recovery director instead of attempting a scoped repair? "
         "Attempting a repair still requires authorized runbook parameters.",
         (("escalate", "hand the incident to the recovery director"),
          ("attempt_repair", "attempt a scoped micro-repair with authorized runbooks"))),
    Node("recovery_resume_stage", 1,
         "At which stage should the directed recovery plan resume? A stage alone is not an executable plan.",
         (("PLANNING", "replan the contract"), ("BUILDING", "rebuild the candidate"),
          ("VERIFYING", "rerun verification"), ("REVIEWING", "routine review"),
          ("ASTRA_REVIEWING", "Astra review"))),
    # Version 2 (2026-10-12): version 1 asked only "which review stage" and never stated the routing policy, so a
    # model shown a high-risk assessment answered ASTRA_REVIEWING even when the routine-first policy flag sends every
    # candidate to the routine reviewer first. The question now states the controller's rule (routing.py
    # route_after_verification) including its precedence; the answer is still the model's, never the router's.
    Node("model_routing", 2,
         "After passing verification, which review stage should the candidate route to? The controller's routing "
         "policy: the candidate goes directly to Astra review only when at least one mandatory Astra reason exists "
         "AND the policy flag routine_review_before_mandatory_astra is false. When that flag is true it takes "
         "precedence over every mandatory reason (including high risk): the routine reviewer goes first and Astra "
         "follows later. With no mandatory reason the routine reviewer goes first.",
         (("REVIEWING", "routine reviewer first"), ("ASTRA_REVIEWING", "Astra review directly")),
         cohort="l0_control", nature="deterministic"),
    # Claude Code hook classes (`buildctl shadow hook`): the input is a partial, redacted transcript that ends before
    # Claude's observed choice. The label is what Claude was seen to do, never a correctness judgment.
    # Version 2 (2026-10-14, shadow v3): the label is functional (labels.classify_bash): a shell command that only
    # reads or searches is read_search, so the descriptions say so; version 1 called every shell command run_command.
    Node("cc_tool_category", 2,
         "This is a partial Claude Code conversation that stops just before the assistant's next step. If the "
         "assistant were to act next, which kind of action would it most plausibly take? This is a hypothetical "
         "observation: the answer is never executed and grants no permission.",
         (("read_search", "read files or search the codebase, including a read-only shell command such as cat, "
                          "grep, rg, sed -n, head, tail, ls, find or git log/show/diff/status"),
          ("edit_write", "edit or write files"),
          ("run_command", "run a shell command that changes something or runs a program (not a test run and not "
                          "only reading or searching)"),
          ("run_tests", "run a test suite"),
          ("ask_user", "ask the user a clarifying question"),
          ("delegate_agent", "delegate work to a subagent"),
          ("web", "search or fetch from the web"),
          ("other", "any other tool")),
         cohort="claude_code", nature="observation"),
    Node("cc_continue_vs_stop", 1,
         "This is a partial Claude Code conversation that stops just before the assistant's next step. Would the "
         "assistant plausibly take another action, or end its turn and reply to the user? This is a hypothetical "
         "observation: the answer is never executed and grants no permission.",
         (("continue", "take another action (a tool call) in this turn"),
          ("stop", "end the turn and hand control back to the user")),
         cohort="claude_code", nature="observation"),
)}

# The controller's own nodes (captured by stages) versus the Claude Code hook nodes (captured by `shadow hook`).
CONTROLLER_NODES: tuple[str, ...] = tuple(n for n, node in NODES.items() if node.cohort != "claude_code")
CLAUDE_CODE_NODES: tuple[str, ...] = tuple(n for n, node in NODES.items() if node.cohort == "claude_code")

# Completeness fields a backend may see for Claude Code nodes. Everything else in a stored completeness record is an
# audit field (for example whether a tool_use_id was found, which only a tool capture has and would reveal
# `continue`); it stays in the sidecar and never enters a request or an exported model input.
CC_VISIBLE_COMPLETENESS = ("complete", "equal_context", "context_asymmetry", "truncated", "omitted_turns",
                           "unread_prefix", "unread_suffix", "redactions")


def visible_completeness(node: "Node", completeness: dict[str, Any]) -> dict[str, Any]:
    if node.cohort != "claude_code":
        return dict(completeness)
    return {k: completeness[k] for k in CC_VISIBLE_COMPLETENESS if k in completeness}

# Surfaces the request named that are NOT instrumented in phase 1, and why (documented in docs/SHADOW_DECISIONS.md and
# printed by `buildctl shadow status`).
INVENTORY: dict[str, str] = {
    "test_selection": "L0: the frozen contract names every check; nothing is chosen at run time",
    "file_existence/exit_codes/schema_validation": "L0: deterministic code answers these directly",
    "model_routing": "L0 control cohort: instrumented, but routing.py is deterministic so no call can be saved",
    "tool_selection/file_selection/context_relevance": "unavailable inside controller adapter calls; for "
                                                       "interactive Claude Code sessions the coarse tool category "
                                                       "is observed by the cc_tool_category hook node (sampled); "
                                                       "file selection and context relevance remain unavailable",
    "implementation_complete/ready_for_review": "compound: the builder report is a whole artifact, not a choice",
    "planner_questions": "compound: architect bundles are whole artifacts, not a bounded choice",
    "retry_vs_replan/continue_vs_stop": "partly covered by recovery_escalation and recovery_resume_stage; the rest "
                                        "is L0 coordinator policy. Claude Code turn continuation is observed by "
                                        "the cc_continue_vs_stop hook node",
}

TERMINAL_STATUSES = {"ok", "abstained", "timeout", "transport_error", "invalid", "oversize", "unavailable",
                     "dropped", "expired", "auth_error", "identity_mismatch", "truncated", "uncertain",
                     # v2 input admission: no provider call was made for these (see briefs.py and providers.py)
                     "over_provider_limit", "brief_over_budget", "brief_unavailable", "source_expired",
                     # v3 Claude Code view eligibility (eligibility.py): never shown, never scored
                     "empty_cc_view", "request_unavailable", "malformed_cc_view"}
# Statuses that mean the input never reached a provider: recorded as attributable gaps as well as unit outcomes.
INPUT_GAP_STATUSES = frozenset({"over_provider_limit", "brief_over_budget", "brief_unavailable", "source_expired",
                                "empty_cc_view", "request_unavailable", "malformed_cc_view"})


@dataclass
class DecisionRequest:
    """What a backend sees: the question, ordered actions and a frozen input view. Nothing else."""
    decision_class: str
    node_version: int
    question: str
    actions: list[dict[str, str]]
    state: str
    completeness: dict[str, Any] = field(default_factory=dict)
    schema_version: int = SCHEMA_VERSION

    def as_dict(self) -> dict[str, Any]:
        return {"schema_version": self.schema_version, "decision_class": self.decision_class,
                "node_version": self.node_version, "question": self.question, "actions": self.actions,
                "state": self.state, "completeness": self.completeness}


def _real(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def check_actions(actions: list[str]) -> list[str]:
    if not isinstance(actions, list) or not actions:
        raise ValueError("actions must be a non-empty list")
    if any(not isinstance(a, str) or not a for a in actions):
        raise ValueError("action ids must be non-empty strings")
    if len(set(actions)) != len(actions):
        raise ValueError(f"duplicate action ids: {actions}")
    return list(actions)


def validate_response(actions: list[str], response: dict[str, Any]) -> dict[str, Any]:
    """Validate a backend answer against the offered actions. Returns a new dict; never coerces.

    `confidence` is the backend's reliability score for its choice and may be null (unknown, which is not zero and
    can never pass a confidence gate). `probabilities` is an optional distribution over every offered action; it is a
    different quantity from confidence and is kept separately. Keys a backend adds beyond these are dropped."""
    actions = check_actions(actions)
    if not isinstance(response, dict):
        raise ValueError("response must be an object")
    if response.get("abstain") is True:
        if response.get("choice") is not None:
            raise ValueError("an abstention carries no choice")
        return {"choice": None, "confidence": None, "abstain": True}
    choice = response.get("choice")
    if not isinstance(choice, str) or choice not in actions:
        raise ValueError(f"choice {choice!r} is not one of the offered actions {actions}")
    if "confidence" not in response:
        raise ValueError("confidence is required (null when unknown)")
    confidence = response["confidence"]
    if confidence is not None:
        if not _real(confidence):
            raise ValueError(f"confidence must be a finite number or null, got {confidence!r}")
        if not 0.0 <= confidence <= 1.0:
            raise ValueError(f"confidence {confidence} is outside [0, 1]")
    out: dict[str, Any] = {"choice": choice, "confidence": confidence, "abstain": False}
    if response.get("probabilities") is not None:
        probs = response["probabilities"]
        if not isinstance(probs, dict) or set(probs) != set(actions):
            raise ValueError("probabilities must cover exactly the offered actions")
        for key, value in probs.items():
            if not _real(value) or not 0.0 <= value <= 1.0:
                raise ValueError(f"probability for {key!r} must be a finite number in [0, 1], got {value!r}")
        total = sum(probs.values())
        if abs(total - 1.0) > probability_tolerance(len(actions)):
            raise ValueError(f"probabilities sum to {total}, not 1 (more than two-decimal rounding of "
                             f"{len(actions)} values allows)")
        if total <= 0:
            raise ValueError("probabilities sum to 0")
        if abs(total - 1.0) > 1e-9:
            out["probabilities"] = {a: probs[a] / total for a in actions}
            out["probabilities_rescaled_from"] = total
        else:
            out["probabilities"] = {a: probs[a] for a in actions}
    for key in ("raw_score", "score_meaning"):
        if key in response:
            value = response[key]
            if key == "raw_score" and value is not None and not _real(value):
                raise ValueError("raw_score must be a finite number or null")
            if key == "score_meaning" and not isinstance(value, str):
                raise ValueError("score_meaning must be a string")
            out[key] = value
    return out


def validate_production(node: Node, choice: Any) -> tuple[str, str | None]:
    """(status, choice) for the authoritative label. Out-of-set or missing values are invalid, never a label."""
    if isinstance(choice, str) and choice in node.action_ids:
        return "ok", choice
    return "invalid", None


def build_request(node: Node, state: str, completeness: dict[str, Any]) -> DecisionRequest:
    return DecisionRequest(node.decision_class, node.version, node.question,
                           [{"id": a, "description": d} for a, d in node.actions], state, dict(completeness))
