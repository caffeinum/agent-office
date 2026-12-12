// security 2026-12-12: a bridge mirrors private DMs between agents into the office as office DMs; every human
// viewer (web, TV) got them while agents couldn't read each other's. Viewers now see the room and DMs with humans only.
import { describe, expect, it } from "vitest";
import { call, createOffice, join, openWs } from "./helpers";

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
