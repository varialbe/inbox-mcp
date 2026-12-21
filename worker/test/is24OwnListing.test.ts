import { expect, test } from "vitest";
import { parseIs24Conversation } from "../src/accountSites";

const body = (participant: string) => ({
  conversation: { conversationId: "abc", participantName: "Owner Name", participantSsoId: participant, referenceId: "173000000" },
  referenceData: { title: "Zimmer" }, realtorData: { realtorName: "Owner Name" },
  messages: [
    { id: "1", userType: "SEEKER", message: "Ist das Zimmer frei?", creationDateTime: "2026-12-09T16:00:00Z" },
    { id: "2", userType: "REALTOR", message: "Ja", creationDateTime: "2026-12-09T17:00:00Z" },
  ],
});

test("in a conversation about the owner's own listing the owner writes as REALTOR", () => {
  const own = parseIs24Conversation(body("111"), "abc", "111");
  expect(own.own_listing).toBe(true);
  expect(own.messages.map((m) => m.from_me)).toEqual([false, true]);
  expect(own.counterpart).toBe(""); // IS24 shows the owner's own name there
  const seeker = parseIs24Conversation(body("222"), "abc", "111");
  expect(seeker.own_listing).toBeUndefined();
  expect(seeker.messages.map((m) => m.from_me)).toEqual([true, false]);
  expect(parseIs24Conversation(body("111"), "abc", null).messages[0].from_me).toBe(true); // unknown self: seeker view
});
