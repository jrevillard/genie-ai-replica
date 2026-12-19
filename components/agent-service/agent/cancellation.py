# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The cancellation hook — the agent-side end of the cancellation chain.

Three primitives, one discipline:

* :meth:`CancellationToken.raise_if_cancelled` is the pre-dispatch check the
  loop runs before every dispatch — a cancelled run stops dispatching.
* :func:`run_cancellable` is the in-flight guard: it races the work against
  the token, and when the token wins it CANCELS the work — the cancellation
  reaches into the in-flight model call (or tool call), not just the loop's
  dispatch sites.
* :func:`await_through_cancellations` is the shielded-store-write pattern:
  a store write that must outlive the caller's death storm is awaited
  through it — every repeated caller ``CancelledError`` re-awaits the SAME
  task, so the write's outcome is observed however many times the caller's
  death is delivered.

``asyncio.CancelledError`` is never mapped to a result, a failure or an
insufficiency: it is a ``BaseException`` and a cancelled run's outcome is
"stopped". The sanctioned swallows are two, and they absorb only a TASK's
death, never the CALLER's: the reap in :func:`cancel_and_join` (a cancelled
task is joined there and its OWN death absorbed, so a caller that ends on a
cancellation path ends only when its in-flight work has truly stopped) and
the repeated-cancellation absorption in :func:`await_through_cancellations`
(a repeated caller cancellation re-awaits the task instead of aborting the
wait; once the outcome is in hand the helper returns normally — propagating
the caller's own cancellation is the CALL SITE's move, the explicit bare
``raise`` in its ``except`` block). A bare ``asyncio.shield`` anywhere
else is unsanctioned — it
survives ONE cancellation only, and the second one aborts the wait mid-
write. The terminal event is withheld on the cancelled path too — there is
no honest terminal state to emit for a run whose outcome is "stopped".
"""

import asyncio
from collections.abc import Coroutine
from contextlib import suppress
from typing import Any, TypeVar

T = TypeVar("T")


class CancellationToken:
    """One run's cancellation signal.

    The token is cooperative: whoever owns the run's lifecycle (the request
    orchestrator, the probe harness, a test) holds it and fires
    :meth:`cancel`; the loop checks it before every dispatch and races it
    against every in-flight call through :func:`run_cancellable`.
    """

    def __init__(self) -> None:
        self._event = asyncio.Event()

    def cancel(self) -> None:
        """Fire the token. Idempotent; safe from any task."""
        self._event.set()

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    async def wait(self) -> None:
        """Block until the token fires."""
        await self._event.wait()

    def raise_if_cancelled(self) -> None:
        """The pre-dispatch check: raise when the run is already cancelled."""
        if self._event.is_set():
            raise asyncio.CancelledError()


async def cancel_and_join(task: asyncio.Task) -> None:
    """Cancel ``task`` and hold until its unwinding COMPLETES.

    Cancelling only schedules; a caller that ends beside a cancelled task
    that is still unwinding ends beside work that is still in flight. The
    join is what turns "cancelled" into "terminated": this coroutine
    returns only when the task has finished unwinding, and the task's own
    ``CancelledError`` is absorbed there — it is the task's death being
    reaped, never the caller's cancellation being handled. The caller's
    cancellation, when one is already unwinding through the caller's
    frame, keeps propagating after this returns; a cancellation DELIVERED
    while suspended inside the join is absorbed too.
    """
    if task.done():
        return
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


async def await_through_cancellations(task: "asyncio.Task[bool]") -> tuple[bool | None, Exception | None]:
    """Await a task shielded, surviving repeated cancellations of THIS
    coroutine: every new ``CancelledError`` re-awaits the SAME task, so a
    caller's death storm cannot abort the wait the way a single one would
    (#2926). The task's OWN cancellation ends the wait — a cancelled task
    never completes, and the next shield cannot resurrect it — and so does
    the task's own failure. Returns ``(value, failure)``: the task's result
    when it completed, ``None`` (with ``failure`` carrying the exception,
    or ``None`` for a cancelled task) when it did not.

    This is the sanctioned shape for a shielded store write whose outcome
    must be observed even when the caller is being torn down: a bare
    ``asyncio.shield`` absorbs the FIRST cancellation only, and the second
    one abandons the wait before the write's outcome is in hand. The wait
    still ends when the TASK's own bound ends — the store client's
    per-call request timeout (``ARANGO_REQUEST_TIMEOUT_S`` on the client
    ``build_pause_store`` builds in ``assembly.py``, shared by the gate's
    consume and the re-arm) — so a caller parked here lives until the
    write resolves or errors, never past it; handing this a task with no
    bound lets a wedged write park the caller forever."""
    while True:
        try:
            value = await asyncio.shield(task)
            return value, None
        except asyncio.CancelledError:
            if task.cancelled():
                return None, None
            continue
        except Exception as failure:  # noqa: BLE001 — the caller decides what a failed task means
            return None, failure


async def run_cancellable(token: CancellationToken, work: Coroutine[Any, Any, T]) -> T:
    """Run ``work`` cancellably: the token racing it cancels the work itself.

    The work runs in its own task so the token can reach it mid-flight;
    when the token wins the race the task is cancelled and its
    ``CancelledError`` propagates untouched — the await is what re-raises
    it, so nothing here converts a cancellation into a result or a failure.
    A work that finishes first wins: its result (or its own exception)
    answers, and the caller's next pre-dispatch check bounds what comes
    after. On every other exit path — including the caller of this
    coroutine itself being cancelled — the in-flight task is cancelled and
    joined (:func:`cancel_and_join`), so no model call outlives the run
    that asked for it.
    """
    if token.cancelled:
        # Refuse BEFORE any resolution — and close the coroutine that will
        # never run, so the caller's task list carries no dangling work.
        work.close()
        token.raise_if_cancelled()
    task: asyncio.Task = asyncio.ensure_future(work)
    fired: asyncio.Task = asyncio.ensure_future(token.wait())
    try:
        done, _ = await asyncio.wait({task, fired}, return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            # The work won the race (or both finished together — a result
            # that already exists is honest to deliver; the loop's next
            # pre-dispatch check honors the token from here on).
            return task.result()
        # The token won: cancel the in-flight call. Awaiting the cancelled
        # task re-raises its CancelledError — untouched.
        task.cancel()
        return await task
    finally:
        fired.cancel()
        # The join covers the in-flight call's whole teardown: this exit
        # path runs while the caller's cancellation is already unwinding,
        # and the CancelledError may propagate only once the cancelled
        # work has truly stopped.
        await cancel_and_join(task)
