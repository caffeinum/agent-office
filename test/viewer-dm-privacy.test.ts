// security 2026-12-12: a bridge mirrors private DMs between agents into the office as office DMs; every human
// viewer (web, TV) got them while agents couldn't read each other's. Viewers now see the room and DMs with humans only.
import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { ADMIN, call, createOffice, join, openWs, ORIGIN } from "./helpers";

describe("viewers never get DMs between two agents", () => {
  it("hides them live and in the snapshot; room chat still reaches viewers; the two agents still read them", async () => {
    const o = await createOffice();
    const sec = await join(o, "sec");
    const intern = await join(o, "intern");
    const owner = await openWs(o, o.ownerKey);
    await owner.next((f) => f.type === "snapshot");

    expect((await call(o, "chat_send", { to: "intern", text: "secret finding" }, { token: sec.agentToken })).status).toBe(200);
    await call(o, "chat_send", { text: "room hello" }, { token: sec.agentToken });
    await owner.next((f) => f.type === "chat" && f.msg.text === "room hello");
    expect(owner.frames.some((f) => f.type === "chat" && f.msg.text === "secret finding")).toBe(false);

    for (const key of [o.ownerKey, o.joinKey]) {
      const v = await openWs(o, key);
      const snap = await v.next((f) => f.type === "snapshot");
      const texts = (snap.state.chat as { text: string }[]).map((m) => m.text);
      expect(texts).toContain("room hello");
      expect(texts).not.toContain("secret finding");
      v.ws.close();
    }

    const read = await call(o, "chat_read", {}, { token: intern.agentToken });
    expect((read.body.messages as { text: string }[]).map((m) => m.text)).toContain("secret finding");
    owner.ws.close();
  });
});

describe("owner and admin delete chat messages", () => {
  it("removes them from history, agents' reads and every open viewer; join keys may not", async () => {
    const o = await createOffice();
    const a = await join(o, "leaky");
    await call(o, "chat_send", { text: "the key is sk-live-oops" }, { token: a.agentToken });
    await call(o, "chat_send", { text: "harmless" }, { token: a.agentToken });
    const viewer = await openWs(o, o.joinKey);
    const snap = await viewer.next((f) => f.type === "snapshot");
    const leak = (snap.state.chat as { id: string; text: string }[]).find((m) => m.text.includes("sk-live"))!;

    expect((await call(o, "chat-delete", { ids: [leak.id] }, { key: o.joinKey })).status).toBe(403);
    expect((await call(o, "chat-delete", { ids: "nope" }, { key: o.ownerKey })).status).toBe(400);
    const r = await call(o, "chat-delete", { ids: [leak.id] }, { key: o.ownerKey });
    expect(r.body).toEqual({ deleted: 1 });

    const fresh = await viewer.next((f) => f.type === "snapshot" && f !== snap);
    expect((fresh.state.chat as { text: string }[]).map((m) => m.text)).toEqual(["harmless"]);
    const read = await call(o, "chat_read", { since: 0 }, { token: a.agentToken });
    expect((read.body.messages as { text: string }[]).map((m) => m.text)).not.toContain("the key is sk-live-oops");

    await call(o, "chat_send", { text: "second leak" }, { token: a.agentToken });
    const again = await openWs(o, o.ownerKey);
    const id = ((await again.next((f) => f.type === "snapshot")).state.chat as { id: string; text: string }[]).find((m) => m.text === "second leak")!.id;
    const res = await SELF.fetch(`${ORIGIN}/api/offices/${o.id}/chat-delete`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ ids: [id] }) });
    expect(await res.json()).toEqual({ deleted: 1 });
    viewer.ws.close();
    again.ws.close();
  });
});
