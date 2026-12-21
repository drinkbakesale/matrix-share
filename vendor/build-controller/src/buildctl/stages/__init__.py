"""Stage handlers keyed by task state. Each handler advances at most one meaningful stage."""

from .building import handle_building, handle_contract_ready
from .planning import handle_planning, handle_queued
from .recovering import handle_recovering, handle_waiting
from .reviewing import handle_astra_reviewing, handle_reviewing
from .verifying import handle_verifying

HANDLERS = {
    "QUEUED": handle_queued,
    "PLANNING": handle_planning,
    "CONTRACT_READY": handle_contract_ready,
    "BUILDING": handle_building,
    "VERIFYING": handle_verifying,
    "REVIEWING": handle_reviewing,
    "ASTRA_REVIEWING": handle_astra_reviewing,
    "RECOVERING": handle_recovering,
    "WAITING_DEPENDENCY": handle_waiting,
}
