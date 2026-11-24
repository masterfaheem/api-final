/* Voice / video call setup (18 Nov 2026).

   The customer side of calling — the website's CallClient and the
   phone app's WebView around it — was already written and spoke a
   protocol nothing on the server answered, so every call button in
   the app rang nowhere. src/lib/calls.ts is the other half. These
   tests pin the parts that are easy to get wrong and impossible to
   notice until a customer is waiting on a silent line:

     - only the first person to answer gets the call
     - everyone else stops ringing
     - setup messages go to the other end of THAT call and nowhere
       near the staff room (an SDP offer broadcast to every screen
       would be both broken and a privacy leak)
     - nobody can answer or hang up a call they are not part of
     - a closed tab ends the call instead of leaving the other side
       listening to silence
     - an unanswered call becomes a missed call

   The database is mocked: the call is driven by the in-memory map,
   and the rows only matter for history.

   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/calls.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({
  q: vi.fn(async (sql: string) => (String(sql).trim().toUpperCase().startsWith("INSERT") ? { insertId: 101 } : [])),
  getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn(),
}));

const { attachCalls, iceServers, _liveCalls } = await import("../src/lib/calls.js");

type Handler = (...args: any[]) => any;

/* A socket that remembers its rooms and handlers, and an io that
   records every emit so a test can see who was told what. */
function makeWorld() {
  const sent: { to: string; event: string; payload: any }[] = [];
  const io: any = {
    to: (room: string) => ({ emit: (event: string, payload: any) => sent.push({ to: room, event, payload }) }),
  };
  const sockets: Record<string, any> = {};

  const socket = (id: string, rooms: string[]) => {
    const handlers: Record<string, Handler> = {};
    const s: any = {
      id,
      rooms: new Set(rooms),
      data: {},
      on: (ev: string, fn: Handler) => { handlers[ev] = fn; },
      /* socket.to(room) is "everyone in the room except me" */
      to: (room: string) => ({ emit: (event: string, payload: any) => sent.push({ to: `${room}!not:${id}`, event, payload }) }),
      fire: async (ev: string, payload?: any, ack?: Handler) => handlers[ev]?.(payload, ack),
      has: (ev: string) => !!handlers[ev],
    };
    attachCalls(io, s);
    sockets[id] = s;
    return s;
  };

  const to = (room: string) => sent.filter((m) => m.to === room);
  const events = (event: string) => sent.filter((m) => m.event === event);
  return { io, socket, sent, to, events, sockets };
}

const ackOf = () => {
  const box: { value: any } = { value: undefined };
  return { fn: (r: any) => { box.value = r; }, box };
};

async function ringing(w: ReturnType<typeof makeWorld>) {
  const cust = w.socket("cust-1", ["conv:7"]);
  const a = ackOf();
  await cust.fire("call:start", { conversationId: 7, kind: "voice" }, a.fn);
  return { cust, callId: a.box.value.callId as number, ack: a.box.value };
}

beforeEach(() => { _liveCalls().clear(); vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); _liveCalls().clear(); });

describe("starting a call", () => {
  it("rings every signed-in CRM screen and hands back ICE servers", async () => {
    const w = makeWorld();
    const { ack } = await ringing(w);
    expect(ack.ok).toBe(true);
    expect(ack.callId).toBeGreaterThan(0);
    expect(Array.isArray(ack.iceServers)).toBe(true);

    const rung = w.to("staff").filter((m) => m.event === "call:incoming");
    expect(rung).toHaveLength(1);
    expect(rung[0].payload).toMatchObject({ conversationId: 7, kind: "voice", from: "customer" });
  });

  it("refuses a call from a chat the socket is not in", async () => {
    const w = makeWorld();
    const stranger = w.socket("nosy", ["conv:99"]);
    const a = ackOf();
    await stranger.fire("call:start", { conversationId: 7, kind: "voice" }, a.fn);
    expect(a.box.value.ok).toBe(false);
    expect(w.events("call:incoming")).toHaveLength(0);
  });

  it("will not start a second call in a chat that is already on one", async () => {
    const w = makeWorld();
    await ringing(w);
    const again = ackOf();
    const other = w.socket("cust-1b", ["conv:7"]);
    await other.fire("call:start", { conversationId: 7, kind: "video" }, again.fn);
    expect(again.box.value.ok).toBe(false);
  });
});

describe("answering", () => {
  it("gives the call to whoever answers first and stops the others ringing", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    const bilal = w.socket("staff-bilal", ["staff"]);

    const first = ackOf();
    await sana.fire("call:accept", { callId }, first.fn);
    expect(first.box.value.ok).toBe(true);

    /* the caller is told, and the rest of the room is told it is taken */
    expect(w.to("cust-1").filter((m) => m.event === "call:accepted")).toHaveLength(1);
    expect(w.to("staff!not:staff-sana").filter((m) => m.event === "call:taken")).toHaveLength(1);

    const second = ackOf();
    await bilal.fire("call:accept", { callId }, second.fn);
    expect(second.box.value.ok).toBe(false);
    expect(String(second.box.value.error)).toMatch(/colleague/i);
  });

  it("refuses an answer from a screen that was never rung", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const outsider = w.socket("conv-99", ["conv:99"]);
    const a = ackOf();
    await outsider.fire("call:accept", { callId }, a.fn);
    expect(a.box.value.ok).toBe(false);
  });

  it("refuses an answer for a call that has already ended", async () => {
    const w = makeWorld();
    const a = ackOf();
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId: 999999 }, a.fn);
    expect(a.box.value.ok).toBe(false);
  });
});

describe("the setup messages", () => {
  it("passes a signal to the other end of the call only", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    w.sent.length = 0;

    await sana.fire("call:signal", { callId, data: { sdp: { type: "answer" } } });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0].to).toBe("cust-1");
    expect(w.sent[0].event).toBe("call:signal");

    w.sent.length = 0;
    await w.sockets["cust-1"].fire("call:signal", { callId, data: { candidate: {} } });
    expect(w.sent.map((m) => m.to)).toEqual(["staff-sana"]);
  });

  it("never sends a signal into the staff room", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    await sana.fire("call:signal", { callId, data: { sdp: { type: "answer" } } });
    expect(w.events("call:signal").every((m) => m.to !== "staff")).toBe(true);
  });

  it("drops a signal from a socket that is not on the call", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    w.sent.length = 0;
    const nosy = w.socket("staff-nosy", ["staff"]);
    await nosy.fire("call:signal", { callId, data: { sdp: { type: "offer" } } });
    expect(w.sent).toHaveLength(0);
  });
});

describe("ending", () => {
  it("declining tells the caller and clears the ringing everywhere", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:decline", { callId });

    const ended = w.to("cust-1").filter((m) => m.event === "call:ended");
    expect(ended).toHaveLength(1);
    expect(ended[0].payload.reason).toBe("declined");
    expect(w.to("staff").filter((m) => m.event === "call:over")).toHaveLength(1);
    expect(_liveCalls().has(callId)).toBe(false);
  });

  it("a hang-up from someone not on the call does nothing", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    w.sent.length = 0;
    const nosy = w.socket("staff-nosy", ["staff"]);
    await nosy.fire("call:end", { callId });
    expect(w.sent).toHaveLength(0);
    expect(_liveCalls().has(callId)).toBe(true);
  });

  it("a closed tab ends the call rather than leaving the other side on silence", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    w.sent.length = 0;

    await sana.fire("disconnect");
    /* tester #20: a 20 s grace for a network switch first */
    expect(w.to("cust-1").filter((m) => m.event === "call:peer_reconnecting")).toHaveLength(1);
    expect(_liveCalls().has(callId)).toBe(true);
    await vi.advanceTimersByTimeAsync(21 * 1000);
    expect(w.to("cust-1").filter((m) => m.event === "call:ended")).toHaveLength(1);
    expect(_liveCalls().has(callId)).toBe(false);
  });

  it("a staff phone that switches network rejoins the call within the grace window (tester #20)", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    await sana.fire("disconnect");
    const sana2 = w.socket("staff-sana-2", ["staff"]);
    let ack: any = null;
    await sana2.fire("call:rejoin", { callId }, (r: any) => { ack = r; });
    expect(ack?.ok).toBe(true);
    expect(w.to("cust-1").filter((m) => m.event === "call:peer_rejoined")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25 * 1000);
    expect(_liveCalls().has(callId)).toBe(true);
    w.sent.length = 0;
    await w.sockets["cust-1"].fire("call:signal", { callId, data: { candidate: {} } });
    expect(w.to("staff-sana-2").filter((m) => m.event === "call:signal")).toHaveLength(1);
  });

  it("signals sent while ringing are delivered when the call is answered (tester #18)", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    let ack: any = null;
    await w.sockets["cust-1"].fire("call:signal", { callId, data: { sdp: { type: "offer" } } }, (r: any) => { ack = r; });
    expect(ack).toMatchObject({ ok: true, queued: true });
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    const got = w.to("staff-sana").filter((m) => m.event === "call:signal");
    expect(got).toHaveLength(1);
    expect(got[0].payload.data.sdp.type).toBe("offer");
  });

  it("an unanswered call becomes a missed call", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    expect(_liveCalls().has(callId)).toBe(true);

    await vi.advanceTimersByTimeAsync(46 * 1000);

    const ended = w.to("cust-1").filter((m) => m.event === "call:ended");
    expect(ended).toHaveLength(1);
    expect(ended[0].payload.reason).toBe("missed");
    expect(_liveCalls().has(callId)).toBe(false);
  });

  it("stops ringing once answered, so it cannot later be marked missed", async () => {
    const w = makeWorld();
    const { callId } = await ringing(w);
    const sana = w.socket("staff-sana", ["staff"]);
    await sana.fire("call:accept", { callId }, () => {});
    w.sent.length = 0;

    await vi.advanceTimersByTimeAsync(120 * 1000);
    expect(w.events("call:ended")).toHaveLength(0);
    expect(_liveCalls().has(callId)).toBe(true);
  });
});

describe("ICE servers", () => {
  it("always offers STUN so most calls connect with no extra server", () => {
    const list = iceServers();
    const urls = list.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    expect(urls.some((u) => String(u).startsWith("stun:"))).toBe(true);
  });

  it("carries no TURN credentials when none are configured", () => {
    expect(iceServers().every((s) => !s.credential)).toBe(true);
  });
});
