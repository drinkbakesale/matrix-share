"""One evidence-based outcome view for CLI, reports and Matrix consumers."""
from __future__ import annotations
from typing import Any


def outcome(ctrl: Any, task_id: str) -> dict[str, Any]:
    from .outcomes import status
    from .delivery import status as delivery_status
    result = status(ctrl, task_id)
    result['integration'] = delivery_status(ctrl, task_id)
    result['summary'] = f"{result['quality']} / {result['delivery']}"
    if result['disposition'] != 'active':
        result['summary'] += f" / {result['disposition']}"
    return result
