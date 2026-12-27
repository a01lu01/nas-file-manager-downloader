"""One supervisor owns both rate buckets and outstanding volume reservations.

Each child inherits only its endpoint. One request can be outstanding per attempt.
Unused bytes are returned with the next request; a lost endpoint fails closed.
"""

import asyncio
import os
import socket
import sqlite3
import time
from collections import defaultdict, deque

from . import storage
from .db import settings
from .models import Fault, require

BLOCK = 65536


class Client:
    def __init__(self):
        fd = os.environ.get("NFM_BUDGET_FD")
        self.sock = socket.socket(fileno=int(fd)) if fd else None
        self.remaining = 0
        self.unused = 0

    def ask(self, op, n):
        try:
            self.sock.sendall(f"{op} {n} {self.remaining} {self.unused}\n".encode())
            self.unused = 0
            answer = self.sock.recv(64)
            while answer and not answer.endswith(b"\n") and len(answer) < 64:
                tail = self.sock.recv(64)
                if not tail:
                    break
                answer += tail
            require(answer.endswith(b"\n"), "quota_unavailable")
            if answer == b"low_space\n":
                raise Fault("low_space")
            if answer == b"stopped\n":
                raise Fault("stopped")
            return int(answer)
        except (OSError, ValueError):
            raise Fault("quota_unavailable") from None

    def reserve(self, n):
        if self.sock:
            self.ask("reserve", n)
        self.remaining = n

    def grant(self, n):
        granted = self.ask("read", n) if self.sock else n
        require(0 < granted <= n, "quota_unavailable")
        self.unused = granted
        return granted

    def consumed(self, n):
        self.unused -= n

    def wrote(self, n):
        self.remaining = max(0, self.remaining - n)


class Bucket:
    def __init__(self):
        self.rate = None
        self.balance = 0
        self.at = 0

    def refill(self, rate, now):
        if rate != self.rate:
            self.rate = rate
            self.balance = 0
        if rate:
            self.balance = min(max(BLOCK, rate / 80), self.balance + (now - self.at) * rate / 8)
        self.at = now

    def available(self):
        return int(self.balance) if self.rate else BLOCK

    def charge(self, n):
        if self.rate:
            self.balance -= n


class Broker:
    def __init__(self, store, db):
        self.store, self.db = store, db
        self.reserved = {}
        self.queues = defaultdict(deque)
        self.turn = deque(["gallery", "files"])
        self.buckets = {name: Bucket() for name in ("all", *self.turn)}
        self.next_config = 0
        self.timer = None

    def active(self, token):
        return (
            self.db.execute("SELECT 1 FROM tasks WHERE id=? AND attempt=?", token).fetchone()
            is not None
        )

    def reserve(self, token, n):
        cfg = settings(self.db)
        other = sum(amount for key, amount in self.reserved.items() if key != token)
        storage.check_disk(self.store, cfg, needed=n + other)
        self.reserved[token] = n

    def allocate(self, now):
        if now >= self.next_config:
            self.cfg = settings(self.db)
            self.next_config = now + 0.15
        for key, b in self.buckets.items():
            b.refill(
                self.cfg.download_limit_bps
                if key == "all"
                else getattr(self.cfg.channels, key).download_limit_bps,
                now,
            )
        # Split the current window between backlogged channels before letting
        # either borrow the other's excess. A channel never gains weight by adding jobs.
        demand = {}
        for key in self.turn:
            pending = self.queues[key]
            for _ in range(len(pending)):
                token, n, future = pending.popleft()
                if future.done():
                    continue
                if token not in self.reserved or not self.active(token):
                    future.set_exception(Fault("stopped"))
                else:
                    pending.append((token, n, future))
            demand[key] = min(sum(n for _, n, _ in pending), self.buckets[key].available())
        total = self.buckets["all"].available()
        for key, other in (tuple(self.turn), tuple(reversed(self.turn))):
            amount = min(
                demand[key],
                max((total + 1) // 2, total - demand[other]),
                self.buckets["all"].available(),
            )
            pending = self.queues[key]
            while amount > 0 and pending:
                token, n, future = pending.popleft()
                part = min(n, (amount + len(pending)) // (1 + len(pending)))
                for b in (self.buckets["all"], self.buckets[key]):
                    b.charge(part)
                amount -= part
                future.set_result(part)
        self.turn.rotate(-1)

    def tick(self):
        self.timer = None
        try:
            self.allocate(time.monotonic())
        except (Fault, sqlite3.Error, OSError):
            for pending in self.queues.values():
                while pending:
                    future = pending.popleft()[2]
                    if not future.done():
                        future.set_exception(Fault("quota_unavailable"))
        if any(self.queues.values()):
            self.timer = asyncio.get_running_loop().call_later(0.01, self.tick)

    async def serve(self, sock, token, channel):
        reader, writer = await asyncio.open_connection(sock=sock, limit=128)
        last = 0
        try:
            while line := await reader.readline():
                op, amount, remaining, unused = line.split()
                n = int(amount)
                returned = int(unused)
                require(self.active(token), "stopped")
                require(0 <= returned <= last and n >= 0, "quota_unavailable")
                for key in ("all", channel):
                    self.buckets[key].charge(-returned)
                self.reserved[token] = max(0, min(int(remaining), self.reserved.get(token, 0)))
                if op == b"reserve":
                    self.reserve(token, n)
                    last = 0
                else:
                    require(op == b"read" and 0 < n <= BLOCK, "quota_unavailable")
                    future = asyncio.get_running_loop().create_future()
                    self.queues[channel].append((token, n, future))
                    if not self.timer:
                        self.tick()
                    last = await future
                writer.write(f"{last}\n".encode())
                await writer.drain()
        except Fault as exc:
            writer.write((exc.code + "\n").encode())
        except (OSError, ValueError):
            pass
        finally:
            self.reserved.pop(token, None)
            writer.close()
