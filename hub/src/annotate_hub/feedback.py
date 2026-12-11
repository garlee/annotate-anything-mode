"""In-process wakeup for `wait_for_feedback`: REST handlers publish new annotations and new
human messages; waiters block on an asyncio.Condition until something past their start
sequence arrives (optionally for one project)."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class Event:
    seq: int
    type: Literal["annotation", "message"]
    annotation_id: str
    project: str | None
    message_id: str | None = None


class Feedback:
    def __init__(self, keep: int = 2000):
        self._cond = asyncio.Condition()
        self._events: deque[Event] = deque(maxlen=keep)
        self._seq = 0

    @property
    def seq(self) -> int:
        return self._seq

    async def publish(self, items: list[tuple[str, str, str | None, str | None]]) -> None:
        """items: (type, annotation_id, project, message_id)."""
        async with self._cond:
            for type_, ann_id, project, msg_id in items:
                self._seq += 1
                self._events.append(Event(self._seq, type_, ann_id, project, msg_id))  # type: ignore[arg-type]
            self._cond.notify_all()

    def _since(self, start: int, project: str | None) -> list[Event]:
        return [e for e in self._events if e.seq > start and (project is None or e.project == project)]

    async def wait(self, start: int, project: str | None, timeout: float) -> list[Event]:
        """Events after `start` (matching `project`), or [] if none arrive within `timeout` seconds."""
        async with self._cond:
            try:
                await asyncio.wait_for(
                    self._cond.wait_for(lambda: bool(self._since(start, project))), timeout
                )
            except TimeoutError:
                pass  # fall through: anything published as the wait expired still counts
            return self._since(start, project)
