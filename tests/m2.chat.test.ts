import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import * as store from "../src/renderer/store/workbenchStore";
import * as ui from "../src/renderer/ui";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { submitChatMessage } from "../src/renderer/features/chat/ChatView";
import { KernelSnapshot } from "../src/shared/protocol";

afterEach(() => vi.restoreAllMocks());

it.each([false,true])("sends the three model choices distinctly (running=%s)", async running => {
  const submit = vi.spyOn(store,running ? "steerMessage" : "sendMessage").mockResolvedValue();
  for (const choice of [undefined,"","custom"]) await submitChatMessage(running,"thread","message","entry",choice);
  expect(submit.mock.calls.map(call => call[3])).toEqual([undefined,null,"custom"]);
});

it("shows the approval action in the bot panel and opens its active thread", async () => {
  const time = new Date().toISOString();
  const snapshot = KernelSnapshot.parse({epoch:"epoch",seq:1,machine:{machineId:"m",displayName:"M",hostname:"m",osKind:"linux"},
    entries:[],projects:[],pendingApprovals:[],touchedFilesByThread:{},
    bots:[{botId:"bot",name:"assistant",entryId:"agent",mode:"persistent",recipeFile:"recipe",allowedCommands:[],
      maxNativeCompacts:2,nativeCompactCount:0,compactTriggerRatio:0.6,postCompactRolloverRatio:0.58,fallbackRolloverRatio:0.65,
      activeThreadId:"thread",status:"running",createdAt:time,updatedAt:time}],
    threads:[{threadId:"thread",entryId:"agent",projectId:"p",title:"assistant",status:"waiting_approval",archived:false,
      createdAt:time,updatedAt:time,lastActivityAt:time}]});
  const state = {...store.useWorkbench.getState(), nodes:{n:{snapshot,status:"online" as const,
    config:{nodeId:"n",label:"node",baseUrl:"http://localhost",isLocal:true,token:"fixture"}}}};
  vi.spyOn(store,"useWorkbench").mockImplementation(selector => selector(state));
  const buttons = vi.spyOn(ui,"Btn");
  const open = vi.spyOn(store,"openBotThreadInMain").mockResolvedValue();
  const render = () => renderToStaticMarkup(createElement(BotShortcut,{open:true,setOpen:vi.fn(),openFull:vi.fn()}));
  expect(render()).toContain("需要你确认 · 去处理");
  buttons.mock.calls.find(([props]) => props.children === "需要你确认 · 去处理")![0].onClick!();
  expect(open).toHaveBeenCalledWith("n","thread");
  snapshot.threads[0].status = "idle";
  expect(render()).not.toContain("需要你确认 · 去处理");
});
