// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { ActiveRoomMemberStream, DiscussionRoom, RoomMember, RoomMessage, RoomRoundResponse } from "../src/shared/contracts/rooms";
import { useRoomSessionActions } from "../src/renderer/features/bots/rooms/useRoomSessionActions";
import { DiscussionRoomView } from "../src/renderer/features/bots/rooms/DiscussionRoomView";
import { useRoomDraft } from "../src/renderer/store/roomDraft";
import { applyRoomDetail, applyWsEvent, onNodeReconnected, resetRoomsStoreForTests, useRoomDetail } from "../src/renderer/store/roomsStore";
import * as api from "../src/renderer/store/apiClient";
import * as rooms from "../src/renderer/store/roomsClient";
import { ensureTestStorage } from "./testStorage";

const at = new Date().toISOString();
const members: RoomMember[] = [
  { memberId: "m1", label: "甲", entryId: "agy", enabled: true },
  { memberId: "m2", label: "乙", entryId: "codex", enabled: true },
];
const room = (roomId: string): DiscussionRoom => ({
  roomId, title: roomId, mode: "blind", archived: false, trimmedCount: 0, members,
  messages: [], createdAt: at, updatedAt: at,
});
const changed = (label: string) => [{ ...members[0], label }, members[1]];
const message: RoomMessage = { messageId: "user", roundId: "real", kind: "user", mode: "blind", content: "第一轮", status: "ok", createdAt: at };
const answer: RoomMessage = { ...message, messageId: "answer", memberId: "m1", kind: "blind_answer", content: "结论" };
function busy(kind: ActiveRoomMemberStream["kind"] = "blind_answer") {
  const stream: ActiveRoomMemberStream = {
    roundId: "real", memberId: "m1", memberLabel: "甲", entryId: "agy", kind,
    phase: "delta", content: "已完成一半", seq: 3, startedAt: at,
  };
  return { ...room("one"), messages: kind === "judge_summary" ? [message, answer] : [message], activeStreams: [stream] };
}
function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const task = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { task, resolve, reject };
}
let root: Root;
let current: ReturnType<typeof useRoomSessionActions>;
let input: ReturnType<typeof useRoomDraft>;
function Host({ id }: { id: string }) {
  input = useRoomDraft("n", id);
  const detail = useRoomDetail("n", id);
  current = useRoomSessionActions({
    nodeId: "n", roomId: id, detail, viewMode: "blind", onOpenDock: vi.fn(), confirm: async () => true,
  });
  return null;
}
const open = (id: string) => act(async () => root.render(<Host id={id} key={id} />));
const send = () => current.sendRound({
  prompt: "第一轮", quotedMessageIds: [], quotedRoundId: null, quotedRoundTargetMemberId: null, onSent: input.clearSent,
});
beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetRoomsStoreForTests();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  for (const id of ["one", "two"]) applyRoomDetail("n", room(id));
  vi.spyOn(rooms, "getRoom").mockImplementation(async (_node, id) => room(id));
  vi.spyOn(toast, "error");
});
afterEach(async () => {
  await act(async () => root.unmount());
  input?.clearSent();
  document.body.replaceChildren();
  resetRoomsStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["blind_answer", "mention_reply", "judge_summary"] as const)("作答期间不能叠加新一轮或再次综合，保留原输出与取消入口 %s", async kind => {
  const post = vi.spyOn(rooms, "runBlindRound").mockRejectedValue(new Error("不该到后台"));
  const judge = vi.spyOn(rooms, "runJudgeSynthesis").mockRejectedValue(new Error("不该到后台"));
  const retry = vi.spyOn(rooms, "changeRoomRound").mockResolvedValue();
  applyRoomDetail("n", busy(kind));
  await open("one");
  await act(async () => { await send(); await current.runJudge("real", "m1"); await current.controlRound("real", "retry"); });
  expect(post).not.toHaveBeenCalled();
  expect(judge).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
  expect(current.activeStreams).toMatchObject([{ content: "已完成一半", kind }]);
  await act(async () => current.controlRound("real", "cancel"));
  expect(retry).toHaveBeenCalledWith("n", "one", "real", "cancel");
});

function watchMemberPatch(label: string) {
  const request = vi.fn().mockResolvedValue({ ...room("one"), members: changed(label) });
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request } as never);
  return vi.spyOn(rooms, "updateRoom");
}

it("成员暂改离开后仍会在本轮结束时保存，另一组不受影响", async () => {
  const patch = watchMemberPatch("留在第一组");
  applyRoomDetail("n", busy());
  await open("one");
  await act(async () => current.applyMemberUpdate(changed("留在第一组")));
  expect(current.hasPendingDraft).toBe(true);
  await open("two");
  expect(current.activeMembers[0].label).toBe("甲");
  await open("one");
  expect(current.activeMembers[0].label).toBe("留在第一组");
  await open("two");
  expect(patch).not.toHaveBeenCalled();
  await act(async () => applyWsEvent("n", { type: "room-updated", roomId: "one", roundId: "real", action: "round-settled" }));
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch).toHaveBeenCalledWith("n", "one", { members: changed("留在第一组") });
  expect(current.activeMembers[0].label).toBe("甲");
  await open("one");
  expect(current.activeMembers[0].label).toBe("留在第一组");
  expect(current.hasPendingDraft).toBe(false);
});

it.each([true, false])("成员连改只允许一个写入进行，旧响应不能盖掉后一次修改，首个成功=%s", async success => {
  const first = gate<DiscussionRoom>();
  const second = gate<DiscussionRoom>();
  const patch = vi.spyOn(rooms, "updateRoom");
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request: vi.fn().mockReturnValueOnce(first.task).mockReturnValueOnce(second.task) } as never);
  await open("one");
  await act(async () => current.applyMemberUpdate(changed("第一次")));
  await act(async () => current.applyMemberUpdate(changed("第二次")));
  await act(async () => current.applyMemberUpdate(changed("最终选择")));
  expect(patch).toHaveBeenCalledTimes(1);
  expect(current.activeMembers[0].label).toBe("最终选择");
  await act(async () => success ? first.resolve({ ...room("one"), members: changed("第一次") }) : first.reject(Error("暂时失败")));
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][2].members).toEqual(changed("最终选择"));
  expect(current.activeMembers[0].label).toBe("最终选择");
  await act(async () => second.resolve({ ...room("one"), members: changed("最终选择") }));
  await open("two");
  await open("one");
  expect(current.activeMembers[0].label).toBe("最终选择");
  expect(current.hasPendingDraft).toBe(false);
});

it.each([true, false])("回包晚于切组，成功只清原稿、失败保留原稿，两边均不留假消息，成功=%s", async ok => {
  const gate1 = gate<RoomRoundResponse>();
  const request = vi.fn().mockReturnValue(gate1.task);
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request } as never);
  await open("one");
  await act(async () => input.field("prompt")("第一轮"));
  let pending!: Promise<void>;
  await act(async () => { pending = send(); });
  expect(current.activeStreams.length).toBe(2);
  await open("two");
  await act(async () => input.field("prompt")("第二组的草稿"));
  await act(async () => {
    if (ok) gate1.resolve({ room: { ...room("one"), messages: [message, answer] }, roundId: "real", newMessages: [message, answer] });
    else gate1.reject(Error("提交失败"));
    await pending;
  });
  expect(current.room?.messages).toEqual([]);
  expect(input.draft.prompt).toBe("第二组的草稿");
  await act(async () => input.clearSent());
  await open("one");
  expect(current.room?.messages).toEqual(ok ? [message, answer] : []);
  expect(input.draft.prompt).toBe(ok ? "" : "第一轮");
  expect(current.activeStreams).toEqual([]);
});

it("第一轮被拒时暂改的成员仍会保存，不会卡住下次提交", async () => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(rooms, "runBlindRound").mockReturnValueOnce(first.task);
  const patch = watchMemberPatch("延迟保存");
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = send(); });
  await act(async () => current.applyMemberUpdate(changed("延迟保存")));
  expect(patch).not.toHaveBeenCalled();
  await act(async () => { first.reject(Error("后台未接受")); await pending; });
  expect(patch).toHaveBeenCalledTimes(1);
  expect(current.hasPendingDraft).toBe(false);
  expect(current.activeMembers[0].label).toBe("延迟保存");
});

it("切走后漏掉结束事件，机器重连仍能保存留在原组的成员修改", async () => {
  const patch = watchMemberPatch("重连后保存");
  vi.spyOn(rooms, "listRooms").mockResolvedValue([]);
  applyRoomDetail("n", busy());
  await open("one");
  await act(async () => current.applyMemberUpdate(changed("重连后保存")));
  await open("two");
  await act(async () => onNodeReconnected("n"));
  expect(patch).toHaveBeenCalledTimes(1);
  await open("one");
  expect(current.activeMembers[0].label).toBe("重连后保存");
});

it("切组后综合失败、重新读取也断线，不保留假的综合中，不删除原回答", async () => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(rooms, "runJudgeSynthesis").mockReturnValue(first.task);
  vi.mocked(rooms.getRoom).mockRejectedValue(Error("断线"));
  applyRoomDetail("n", { ...room("one"), messages: [message, answer] });
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = current.runJudge("real", "m2"); });
  await open("two");
  await act(async () => { first.reject(Error("综合请求失败")); await pending; });
  await open("one");
  expect(current.room?.messages).toEqual([message, answer]);
  expect(current.activeStreams).toEqual([]);
});

it("先收到真实综合失败，再收到请求已启动，不能复活旧转圈", async () => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request: vi.fn().mockReturnValue(first.task) } as never);
  const base = { ...room("one"), messages: [message, answer] };
  applyRoomDetail("n", base);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = current.runJudge("real", "m2"); });
  const event = { type: "room-stream" as const, roomId: "one", roundId: "real", attemptId: "j2", memberId: "m2", kind: "judge_summary" as const };
  const failed: RoomMessage = { ...answer, memberId: "m2", messageId: "j2", content: "", error: "超时", kind: "judge_summary", status: "error" };
  await act(async () => {
    applyWsEvent("n", { ...event, phase: "started", seq: 1 });
    applyWsEvent("n", { ...event, phase: "error", seq: 2, message: failed });
    applyWsEvent("n", { type: "room-updated", action: "round-settled", roomId: "one", roundId: "real" });
  });
  await act(async () => { first.resolve({ room: base, roundId: "real", streaming: true, newMessages: [], activeMemberIds: ["m2"] }); await pending; });
  expect(current.room?.messages).toEqual([message, answer, failed]);
  expect(current.activeStreams).toEqual([]);
});

it("讨论组实际输入框在忙时仍能打字、不能发送，结束后只送一次", async () => {
  const post = vi.spyOn(rooms, "runBlindRound").mockResolvedValue({ room: room("ui"), roundId: "r-next", newMessages: [] });
  applyRoomDetail("n", { ...busy(), roomId: "ui" });
  await act(async () => root.render(<DiscussionRoomView nodeId="n" roomId="ui" />));
  const box = document.querySelector<HTMLTextAreaElement>('[data-testid="discussion-room-view"] textarea')!;
  const button = document.querySelector<HTMLButtonElement>('[data-testid="room-send-btn"]')!;
  expect(box.disabled).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "还没发");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button.disabled).toBe(true);
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(post).not.toHaveBeenCalled();
  expect(box.value).toBe("还没发");
  await act(async () => applyRoomDetail("n", room("ui")));
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][2]).toMatchObject({ prompt: "还没发", memberIds: ["m1", "m2"] });
});

it("切组后原组才收到流式启动，暂改成员仍需等到本轮结束", async () => {
  const first = gate<RoomRoundResponse>();
  const patch = watchMemberPatch("稍后生效");
  vi.spyOn(rooms, "runBlindRound").mockReturnValueOnce(first.task);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = send(); });
  await act(async () => current.applyMemberUpdate(changed("稍后生效")));
  await open("two");
  await act(async () => {
    first.resolve({ room: { ...room("one"), messages: [message] }, roundId: "real", newMessages: [message],
      streaming: true, activeMemberIds: ["m1", "m2"] });
    await pending;
  });
  expect(patch).not.toHaveBeenCalled();
  expect(current.canStartRound).toBe(true);
  await open("one");
  expect(current.activeStreams.map(s => s.memberId)).toEqual(["m1", "m2"]);
  expect(current.hasPendingDraft).toBe(true);
  await act(async () => applyWsEvent("n", { type: "room-updated", roomId: "one", roundId: "real", action: "round-settled" }));
  expect(patch).toHaveBeenCalledExactlyOnceWith("n", "one", { members: changed("稍后生效") });
});

it("裁判同步答复晚于切组，到原组查看已结束", async () => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(rooms, "runJudgeSynthesis").mockReturnValueOnce(first.task);
  const base = { ...room("one"), messages: [message, answer] };
  applyRoomDetail("n", base);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = current.runJudge("real", "m2"); });
  await open("two");
  const result: RoomMessage = { ...answer, memberId: "m2", kind: "judge_summary", messageId: "judge" };
  await act(async () => { first.resolve({ room: { ...base, messages: [message, answer, result] }, roundId: "real", newMessages: [result] }); await pending; });
  expect(current.room?.messages).toEqual([]);
  await open("one");
  expect(current.room?.messages.at(-1)).toEqual(result);
  expect(current.activeStreams).toEqual([]);
  expect(current.canStartRound).toBe(true);
});

it.each(["cancel", "retry"] as const)("旧组%s回包不会解开当前组的发送限制", async action => {
  const control = gate<void>(), second = gate<RoomRoundResponse>();
  vi.spyOn(rooms, "changeRoomRound").mockReturnValueOnce(control.task);
  const post = vi.spyOn(rooms, "runBlindRound").mockReturnValueOnce(second.task);
  applyRoomDetail("n", action === "cancel" ? busy() : { ...room("one"), messages: [message, { ...answer, status: "error" }] });
  await open("one");
  let old!: Promise<void>, pending!: Promise<void>;
  await act(async () => { old = current.controlRound("real", action); });
  expect(current.submitting).toBe(true);
  await open("two");
  await act(async () => { pending = send(); });
  await act(async () => { control.resolve(); await old; });
  expect(current.submitting).toBe(true);
  await act(async () => { await send(); });
  expect(post).toHaveBeenCalledOnce();
  await act(async () => { second.resolve({ room: room("two"), roundId: "new", newMessages: [] }); await pending; });
  expect(current.submitting).toBe(false);
});

it("切组期间先收到成员的正文，启动确认不能把原组的已写内容变回空白", async () => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(rooms, "runBlindRound").mockReturnValueOnce(first.task);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = send(); });
  await open("two");
  const event = { type: "room-stream" as const, roomId: "one", roundId: "real", attemptId: "m-1", memberId: "m1", kind: "blind_answer" as const };
  await act(async () => {
    applyWsEvent("n", { ...event, phase: "started", seq: 1 });
    applyWsEvent("n", { ...event, phase: "delta", seq: 2, delta: "已经写完一半" });
    first.resolve({ room: { ...room("one"), messages: [message] }, roundId: "real", streaming: true, newMessages: [message], activeMemberIds: ["m1", "m2"] });
    await pending;
  });
  await open("one");
  expect(current.activeStreams.find(s => s.memberId === "m1")).toMatchObject({ content: "已经写完一半", attemptId: "m-1", seq: 2 });
  expect(current.activeStreams.map(s => s.memberId)).toContain("m2");
});

it.each(["delta", "error"] as const)("裁判回包晚于切组和推送 %s，保留已经收到的结果", async phase => {
  const first = gate<RoomRoundResponse>();
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request: vi.fn().mockReturnValue(first.task) } as never);
  const base = { ...room("one"), messages: [message, answer] };
  applyRoomDetail("n", base);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = current.runJudge("real", "m2"); });
  await open("two");
  const event = { type: "room-stream" as const, roomId: "one", roundId: "real", attemptId: "j3", memberId: "m2", kind: "judge_summary" as const };
  const failed: RoomMessage = { ...answer, memberId: "m2", messageId: "j3", content: "", error: "超时", kind: "judge_summary", status: "error" };
  await act(async () => {
    applyWsEvent("n", { ...event, phase: "started", seq: 1 });
    if (phase === "delta") {
      applyWsEvent("n", { ...event, phase, seq: 2, delta: "综合进度" });
    } else {
      applyWsEvent("n", { ...event, phase, seq: 2, message: failed });
      applyWsEvent("n", { type: "room-updated", action: "round-settled", roomId: "one", roundId: "real" });
    }
    first.resolve({ room: base, roundId: "real", streaming: true, newMessages: [], activeMemberIds: ["m2"] });
    await pending;
  });
  await open("one");
  expect(toast.error).not.toHaveBeenCalled();
  if (phase === "delta") expect(current.activeStreams).toMatchObject([{ content: "综合进度", seq: 2, attemptId: "j3" }]);
  else {
    expect(current.room?.messages.at(-1)).toEqual(failed);
    expect(current.activeStreams).toEqual([]);
  }
});

it("裁判失败后再综合，旧失败不会让新的启动确认提前结束或放行改成员", async () => {
  const first = gate<RoomRoundResponse>();
  const patch = vi.spyOn(rooms, "updateRoom").mockResolvedValue(room("one"));
  vi.spyOn(api, "getNodeApiClient").mockReturnValue({ request: vi.fn().mockReturnValue(first.task) } as never);
  const previous: RoomMessage = { ...answer, memberId: "m2", messageId: "old", kind: "judge_summary", status: "error", error: "上次失败" };
  const base = { ...room("one"), messages: [message, answer, previous] };
  applyRoomDetail("n", base);
  await open("one");
  let pending!: Promise<void>;
  await act(async () => { pending = current.runJudge("real", "m2"); });
  await act(async () => current.applyMemberUpdate(changed("等到这次完成")));
  await open("two");
  await act(async () => { first.resolve({ room: base, roundId: "real", streaming: true, newMessages: [], activeMemberIds: ["m2"] }); await pending; });
  await open("one");
  expect(patch).not.toHaveBeenCalled();
  expect(current.activeStreams).toMatchObject([{ kind: "judge_summary", memberId: "m2" }]);
  expect(current.canStartRound).toBe(false);
  const event = { type: "room-stream" as const, roomId: "one", roundId: "real", attemptId: "next", memberId: "m2", kind: "judge_summary" as const };
  await act(async () => {
    applyWsEvent("n", { ...event, phase: "started", seq: 1 });
    applyWsEvent("n", { ...event, phase: "error", seq: 2, message: { ...previous, messageId: "next" } });
    applyWsEvent("n", { type: "room-updated", action: "round-settled", roomId: "one", roundId: "real" });
  });
  expect(patch).toHaveBeenCalledOnce();
});

it("讨论组切换归档后，成功提示避开顶部的恢复按钮，出错仍留在原组", async () => {
  const ok = vi.spyOn(toast, "success");
  const patch = vi.spyOn(rooms, "updateRoom")
    .mockResolvedValueOnce({ ...room("one"), archived: true })
    .mockRejectedValueOnce(new Error("未能恢复"))
    .mockResolvedValueOnce(room("one"));
  await open("one");
  await act(async () => current.toggleArchive());
  expect(ok).toHaveBeenLastCalledWith("已归档讨论组「one」", expect.objectContaining({ position: "bottom-left" }));
  await act(async () => current.toggleArchive());
  expect(toast.error).toHaveBeenCalled();
  expect(ok).toHaveBeenCalledTimes(1);
  await act(async () => current.toggleArchive());
  expect(patch.mock.calls.map(([, , body]) => body.archived)).toEqual([true, false, false]);
  expect(ok).toHaveBeenLastCalledWith("已恢复讨论组「one」", expect.objectContaining({ position: "bottom-left" }));
});
