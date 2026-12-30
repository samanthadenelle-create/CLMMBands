package app.clmmbands.mock;

import java.util.concurrent.atomic.AtomicInteger;

/** Main-thread state machine. All times are elapsed milliseconds since boot. */
public final class MockSession {
    public static final long TIMEOUT_MS = 90_000L;

    // Never recycle a ticket, including after a React context is replaced.
    private static final AtomicInteger NEXT = new AtomicInteger(1);
    private enum State { IDLE, PREPARED, LAUNCHED, CONSUMED, CLOSED }

    private State state = State.IDLE;
    private long started;
    private long last;
    private int ticket;

    public boolean start(long now, boolean foreground) {
        if (state != State.IDLE || now < 0 || !foreground) return false;
        started = last = now;
        state = State.PREPARED;
        return true;
    }

    public int authorize(long now, boolean foreground) {
        if (state != State.PREPARED) return -1;
        state = State.CONSUMED;
        if (!foreground || now < last || now - started >= TIMEOUT_MS) return -1;
        last = now;
        ticket = NEXT.getAndUpdate(n -> n == Integer.MAX_VALUE ? n : n + 1);
        if (ticket == Integer.MAX_VALUE) return -1;
        state = State.LAUNCHED;
        return ticket;
    }

    public void pause() {
        if (state == State.PREPARED) state = State.CONSUMED;
    }

    public boolean complete(int resultTicket, boolean approved, long now) {
        if (state != State.LAUNCHED || resultTicket != ticket) return false;
        state = State.CONSUMED;
        return approved && now >= last && now - started < TIMEOUT_MS;
    }

    public void end() {
        if (state != State.CLOSED) state = State.IDLE;
        ticket = 0;
        started = last = 0L;
    }

    public void invalidate() {
        end();
        state = State.CLOSED;
    }
}
