package app.clmmbands.mock;

/** Host JVM only. No Android, device, wallet, clocks, or scheduling. */
public final class MockSessionTest {
    private static void check(boolean ok, String reason) {
        if (!ok) throw new AssertionError(reason);
    }

    private static int launch(MockSession session, long start, long invocation) {
        check(session.start(start, true), "foreground start refused");
        int ticket = session.authorize(invocation, true);
        check(ticket > 0, "foreground authorization refused");
        return ticket;
    }

    private static void preparation() {
        MockSession s = new MockSession();
        check(s.authorize(100, true) == -1, "launched before start");
        check(!s.start(-1, true), "accepted invalid start time");
        check(!s.start(100, false), "prepared while paused");
        check(s.authorize(100, true) == -1, "background start survived resume");
        check(s.start(100, true), "prepare failed");
        s.pause();
        check(s.authorize(101, true) == -1, "resurrected paused preparation");
        s.end();
        check(s.start(110, true), "prepare after end failed");
        check(s.authorize(111, false) == -1, "launched while paused");
        s.end();
        check(s.start(120, true), "prepare failed");
        check(!s.start(121, true), "overlapping start");
        s.end();
        check(s.authorize(122, true) == -1, "launched after end");
    }

    private static void correlation() {
        MockSession s = new MockSession();
        int a = launch(s, 100, 101);
        check(s.authorize(102, true) == -1, "double launch");
        check(!s.start(103, true), "replaced pending launch");
        s.pause();
        check(s.complete(a, true, 104), "lost in-flight approval");
        check(!s.complete(a, true, 105), "approval replay");
        check(s.authorize(106, true) == -1, "second launch on one start");
        s.end();
        int b = launch(s, 120, 121);
        check(b != a, "reused ticket after end");
        check(!s.complete(a, false, 122), "accepted stale decline");
        check(!s.complete(a, true, 123), "accepted stale approval");
        check(!s.complete(-1, true, 124), "accepted invalid ticket");
        check(s.complete(b, true, 125), "stale result consumed newer launch");
        s.end();
        int c = launch(s, 150, 150);
        check(!s.complete(c, false, 151), "decline counted as approval");
        check(!s.complete(c, true, 152), "decline replayed as approval");
        s.end();
        int d = launch(s, 160, 161);
        s.end();
        check(!s.complete(d, true, 162), "accepted cancelled attempt");
        int e = launch(s, 163, 164);
        check(!s.complete(d, true, 165), "cancelled ticket aliased replacement");
        check(s.complete(e, true, 166), "lost replacement");
    }

    private static void expiry() {
        for (long time : new long[]{-1, 99, 90_100, Long.MAX_VALUE}) {
            MockSession s = new MockSession();
            check(s.start(100, true), "prepare failed");
            check(s.authorize(time, true) == -1, "launched at invalid time");
            check(s.authorize(110, true) == -1, "invalid time did not expire start");
        }
        for (long time : new long[]{-1, 99, 109, 90_100, Long.MAX_VALUE}) {
            MockSession s = new MockSession();
            int ticket = launch(s, 100, 110);
            s.pause();
            check(!s.complete(ticket, true, time), "invalid or expired approval");
            check(!s.complete(ticket, true, 111), "expired approval revived");
        }
        MockSession s = new MockSession();
        int ticket = launch(s, 100, 90_099);
        s.pause();
        check(s.complete(ticket, true, 90_099), "early expiry");
    }

    private static void invalidation() {
        for (boolean launched : new boolean[]{false, true}) {
            MockSession s = new MockSession();
            check(s.start(100, true), "prepare failed");
            int ticket = launched ? s.authorize(101, true) : -1;
            if (launched) check(ticket > 0, "missing launch");
            s.invalidate();
            s.invalidate();
            check(!s.complete(ticket, true, 102), "approval after teardown");
            check(s.authorize(103, true) == -1, "launched after teardown");
            s.end();
            check(!s.start(104, true), "end revived module");
        }
    }

    // Emit actual state-machine outcomes. The JS harness checks the complete
    // trace including rejection of a second result after each decision.
    private static void trace(MockSession s, boolean approved) {
        boolean ready = s.start(1000, true);
        int ticket = s.authorize(1001, true);
        s.pause();
        boolean accepted = s.complete(ticket, approved, 1002);
        boolean replay = s.complete(ticket, true, 1003);
        s.end();
        check(ready && ticket > 0 && accepted == approved && !replay, "invalid host trace");
        System.out.println("prepare " + ready);
        System.out.println("authorize " + ticket);
        System.out.println("pause");
        System.out.println("complete " + ticket + " " + approved + " " + accepted);
        System.out.println("replay " + ticket + " " + replay);
        System.out.println("end");
    }

    public static void main(String[] args) {
        if (args.length == 1 && "trace".equals(args[0])) {
            MockSession s = new MockSession();
            trace(s, true);
            trace(s, false);
            return;
        }
        check(args.length == 0, "expected no arguments or trace");
        preparation();
        correlation();
        expiry();
        invalidation();
        System.out.println("PASS host MockSession preparation, correlation, expiry, invalidation");
    }
}
